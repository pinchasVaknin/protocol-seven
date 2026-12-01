import { describe, expect, it } from 'vitest';
import {
  cloneTable,
  EPSILON,
  GAP_FLOOR,
  hitRateByTier,
  improves,
  makeRng,
  nudge,
  parseDefaults,
  parseTunables,
  perturb,
  readGame,
  scoreRows,
  tableToSource,
  targetsFromRows,
  tierGaps,
} from './tune-tiers-core.mjs';

/**
 * The offline tuner's pure parts (bot AI plan, S10) — pinned.
 *
 * Everything here is a function of its arguments: the perturbation, the score, the table it
 * prints and the rule that decides whether a candidate is kept. The search itself is not tested
 * here, because testing it would mean running the bench, and the suite stays fast.
 *
 * The one thing these tests are really guarding is that a tuner cannot quietly produce a value
 * no human could have typed into the slider it came from, and cannot quietly buy a tier gap
 * with a metric the plan spent two weeks measuring.
 */

/** A bench row with just the fields the score reads. */
function row(id, over = {}) {
  return {
    id,
    inCov: 11,
    hurtCov: 76,
    cross: 48,
    close: 8,
    min: 8.5,
    uninf: 1,
    stuckLive: 150,
    hitRate: { RECRUIT: 10, REGULAR: 15, HARDENED: 20, VETERAN: 25 },
    ...over,
  };
}

describe('the tunable values a candidate may hold', () => {
  it('never leaves the range the slider has, however many steps it is asked for', () => {
    const meta = { min: 0.1, max: 10, step: 0.05 };
    expect(nudge(meta, 5, 4)).toBeCloseTo(5.2, 10);
    expect(nudge(meta, 5, -4)).toBeCloseTo(4.8, 10);
    expect(nudge(meta, 9.95, 40)).toBe(10);
    expect(nudge(meta, 0.15, -40)).toBe(0.1);
  });

  it('lands on the step grid, so a tuned value is one a human could type', () => {
    const meta = { min: 0, max: 1, step: 0.01 };
    for (let steps = -7; steps <= 7; steps++) {
      const value = nudge(meta, 0.37, steps);
      expect(Math.round(value * 100) / 100, `${steps}`).toBe(value);
    }
    // And an integer tunable stays an integer.
    expect(nudge({ min: 1, max: 30, step: 1 }, 5, 3)).toBe(8);
  });

  it('moves the tier it was asked about and nothing else, value for value', () => {
    const { tunables, defaults } = readGame();
    const rng = makeRng(99);
    const { table, moved } = perturb(defaults, 'REGULAR', tunables, Object.keys(tunables), rng, 4);
    expect(moved.length).toBeGreaterThan(0);
    for (const tier of ['RECRUIT', 'HARDENED', 'VETERAN']) {
      expect(table[tier], tier).toEqual(defaults[tier]);
    }
    const touched = new Set(moved.map((m) => m.key));
    for (const [key, was] of Object.entries(defaults.REGULAR)) {
      if (touched.has(key)) continue;
      expect(table.REGULAR[key], key).toBe(was);
    }
    // And the incumbent it was built from is untouched.
    expect(defaults.REGULAR).toEqual(readGame().defaults.REGULAR);
  });

  it('never moves the same value twice in one candidate', () => {
    const { tunables, defaults } = readGame();
    const keys = Object.keys(tunables);
    for (let seed = 1; seed <= 200; seed++) {
      const rng = makeRng(seed);
      const { moved } = perturb(defaults, 'HARDENED', tunables, keys, rng, 8);
      const names = moved.map((m) => m.key);
      expect(new Set(names).size, `seed ${seed}`).toBe(names.length);
    }
  });

  it('reports every value it moved, with where it moved from and to', () => {
    const { tunables, defaults } = readGame();
    const rng = makeRng(5);
    const { table, moved } = perturb(defaults, 'RECRUIT', tunables, Object.keys(tunables), rng, 6);
    for (const m of moved) {
      expect(m.was, m.key).toBe(defaults.RECRUIT[m.key]);
      expect(m.now, m.key).toBe(table.RECRUIT[m.key]);
      expect(m.now, m.key).not.toBe(m.was);
    }
  });

  it('gives one tuner seed one sequence of candidates', () => {
    const { tunables, defaults } = readGame();
    const keys = Object.keys(tunables);
    const sequence = (seed) => {
      const rng = makeRng(seed);
      const out = [];
      for (let i = 0; i < 6; i++) out.push(perturb(defaults, 'VETERAN', tunables, keys, rng, 8).moved);
      return out;
    };
    expect(sequence(4242)).toEqual(sequence(4242));
    expect(sequence(4242)).not.toEqual(sequence(4243));
  });

  it('copies a table deeply, so a candidate can never write into the incumbent', () => {
    const table = { RECRUIT: { a: 1 }, REGULAR: { a: 2 }, HARDENED: { a: 3 }, VETERAN: { a: 4 } };
    const copy = cloneTable(table);
    copy.RECRUIT.a = 99;
    expect(table.RECRUIT.a).toBe(1);
  });
});

describe('the score', () => {
  it('is zero when every gap is at its floor and nothing else has moved', () => {
    const hit = { RECRUIT: 10, REGULAR: 10 + GAP_FLOOR, HARDENED: 10 + 2 * GAP_FLOOR, VETERAN: 10 + 3 * GAP_FLOOR };
    const rows = [row('foundry TDM', { hitRate: hit })];
    expect(scoreRows(rows, targetsFromRows(rows)).score).toBe(0);
  });

  it('counts a gap over its floor the same as one on it: this is a floor, not a race', () => {
    const atFloor = [row('a', { hitRate: { RECRUIT: 10, REGULAR: 12.5, HARDENED: 15, VETERAN: 17.5 } })];
    const wider = [row('a', { hitRate: { RECRUIT: 10, REGULAR: 20, HARDENED: 30, VETERAN: 40 } })];
    const targets = targetsFromRows(atFloor);
    expect(scoreRows(wider, targets).score).toBe(scoreRows(atFloor, targets).score);
  });

  it('rises with the square of the distance from a target', () => {
    const base = [row('a')];
    const targets = targetsFromRows(base);
    const near = scoreRows([row('a', { cross: 48 + 4 })], targets).score;
    const far = scoreRows([row('a', { cross: 48 + 8 })], targets).score;
    expect(far - near).toBeCloseTo(3 * (near - scoreRows(base, targets).score + 1) - 3, 1);
    expect(far / Math.max(near, 1e-9)).toBeCloseTo(4, 1);
  });

  it('says nothing about timing at any weight', () => {
    const base = [row('a')];
    const targets = targetsFromRows(base);
    const slow = [row('a', { aiP99: 9.9, aiMean: 4 })];
    expect(scoreRows(slow, targets).score).toBe(scoreRows(base, targets).score);
    expect(scoreRows(slow, targets).terms.some((t) => t.what.includes('p99'))).toBe(false);
  });

  it('punishes a tier gap bought with cover or with stuck bots', () => {
    const base = [row('a')];
    const targets = targetsFromRows(base);
    const bought = [
      row('a', {
        hitRate: { RECRUIT: 10, REGULAR: 14, HARDENED: 18, VETERAN: 22 },
        inCov: 7,
        stuckLive: 260,
      }),
    ];
    expect(scoreRows(bought, targets).score).toBeGreaterThan(scoreRows(base, targets).score);
  });

  it('skips a metric no row carries, rather than scoring it as zero', () => {
    const rows = [row('a', { cross: undefined })];
    const named = scoreRows(rows, targetsFromRows([row('a')])).terms.map((t) => t.what);
    expect(named).not.toContain('a cross');
    expect(named).toContain('a inCov');
  });
});

describe('the gaps the score is about', () => {
  it('averages hit rate over the cells a tier appeared in, and skips the cells it did not', () => {
    const rows = [
      row('a', { hitRate: { RECRUIT: 10, REGULAR: 20 } }),
      row('b', { hitRate: { REGULAR: 30, VETERAN: 40 } }),
    ];
    const hit = hitRateByTier(rows);
    expect(hit.RECRUIT).toBe(10);
    expect(hit.REGULAR).toBe(25);
    expect(hit.HARDENED).toBeNull();
    expect(hit.VETERAN).toBe(40);
  });

  it('reports a gap as missing rather than as zero when a tier never played', () => {
    const gaps = tierGaps([row('a', { hitRate: { RECRUIT: 10, VETERAN: 40 } })]);
    expect(gaps.map((g) => g.gap)).toEqual([null, null, null]);
  });
});

describe('what the tuner hands a human', () => {
  it('prints a table that parses back to the table it scored', () => {
    const { defaults } = readGame();
    expect(parseDefaults(tableToSource(defaults))).toEqual(defaults);
  });

  it('reads the two tables out of the game rather than restating them', () => {
    const { tunables, defaults } = readGame();
    // Every tunable has a range and a step, and every tier carries every tunable.
    for (const [key, meta] of Object.entries(tunables)) {
      expect(Number.isFinite(meta.min), key).toBe(true);
      expect(Number.isFinite(meta.max), key).toBe(true);
      expect(meta.step, key).toBeGreaterThan(0);
      expect(meta.max, key).toBeGreaterThan(meta.min);
    }
    for (const tier of ['RECRUIT', 'REGULAR', 'HARDENED', 'VETERAN']) {
      for (const key of Object.keys(tunables)) {
        expect(typeof defaults[tier][key], `${tier}.${key}`).toBe('number');
      }
    }
  });

  it('refuses a source it cannot read instead of guessing', () => {
    expect(() => parseTunables('export const SOMETHING_ELSE = {};')).toThrow();
    expect(() => parseDefaults('export const DEFAULT_TIERS: TierTable = {\n};')).toThrow();
  });
});

describe('the rule that keeps a candidate', () => {
  it('needs a real improvement, not a flicker', () => {
    expect(improves(1.0, 1.5)).toBe(true);
    expect(improves(1.5, 1.5)).toBe(false);
    expect(improves(1.5 - EPSILON / 2, 1.5)).toBe(false);
    expect(improves(1.6, 1.5)).toBe(false);
  });
});
