import { describe, expect, it } from 'vitest';
import {
  ACTION_COVER,
  ACTION_FALL_BACK,
  ACTION_FLANK,
  ACTION_HOLD,
  ACTION_PUSH,
  bestAction,
  scoreActions,
  TACTICAL_ACTIONS,
  UNAVAILABLE,
  type TacticalInput,
} from './Tactics';

/**
 * The scores, at points worked out by hand from the plan's table (bot AI plan, S4).
 *
 * Every case runs with zero noise unless it is about the noise, so a number here is the formula
 * and nothing else. `HOLD` is the current action by default, which adds the 0.12 of hysteresis to
 * it; the formula cases set `current` to an action whose score they do not read.
 */

function input(over: Partial<TacticalInput> = {}): TacticalInput {
  return {
    range: 15,
    preferredRange: 21,
    minComfortRange: 4,
    push: 0,
    flankChance: 0,
    wound: 0,
    outnumbered: false,
    underFire: false,
    coverReady: false,
    holdsBase: false,
    onSidearm: false,
    current: 'HOLD',
    noise: new Float64Array(5),
    ...over,
  };
}

function scored(over: Partial<TacticalInput> = {}, noiseScale = 0): Float64Array {
  const out = new Float64Array(5);
  scoreActions(input(over), out, noiseScale);
  return out;
}

describe('the five formulas', () => {
  it('HOLD is always available at 0.50', () => {
    expect(scored({ current: 'COVER' })[ACTION_HOLD]).toBeCloseTo(0.5, 12);
  });

  it('PUSH: 0.35 + 0.5*push*(0.5 + 0.5*excess) - 0.25*outnumbered - 0.30*wound', () => {
    // range 26 against 21: excess 0.5. push 0.8: 0.35 + 0.4 * 0.75 = 0.65; outnumbered and
    // wound 0.5 take 0.25 + 0.15 off: 0.25.
    expect(scored({ range: 26, push: 0.8, current: 'COVER' })[ACTION_PUSH]).toBeCloseTo(0.65, 12);
    const hurt = scored({ range: 26, push: 0.8, outnumbered: true, wound: 0.5, current: 'COVER' });
    expect(hurt[ACTION_PUSH]).toBeCloseTo(0.25, 12);
    // Excess saturates at 10 m past the preferred range.
    expect(scored({ range: 60, push: 1, current: 'COVER' })[ACTION_PUSH]).toBeCloseTo(0.85, 12);
  });

  it('PUSH needs a push, a target past the preferred range, and no base to hold', () => {
    expect(scored({ range: 26, push: 0 })[ACTION_PUSH]).toBe(UNAVAILABLE);
    expect(scored({ range: 21, push: 1 })[ACTION_PUSH]).toBe(UNAVAILABLE);
    expect(scored({ range: 26, push: 1, holdsBase: true })[ACTION_PUSH]).toBe(UNAVAILABLE);
  });

  it('FALL_BACK is 0.90 inside the comfort floor and unavailable outside it', () => {
    expect(scored({ range: 3.9, current: 'COVER' })[ACTION_FALL_BACK]).toBeCloseTo(0.9, 12);
    expect(scored({ range: 4 })[ACTION_FALL_BACK]).toBe(UNAVAILABLE);
  });

  it('FLANK: 0.28 + 0.6*flankChance - 0.20*outnumbered - 0.20*wound', () => {
    expect(scored({ flankChance: 0.5, current: 'COVER' })[ACTION_FLANK]).toBeCloseTo(0.58, 12);
    const hurt = scored({ flankChance: 0.5, outnumbered: true, wound: 0.25, current: 'COVER' });
    expect(hurt[ACTION_FLANK]).toBeCloseTo(0.33, 12);
    expect(scored({ flankChance: 0 })[ACTION_FLANK]).toBe(UNAVAILABLE);
    expect(scored({ flankChance: 1, holdsBase: true })[ACTION_FLANK]).toBe(UNAVAILABLE);
  });

  it('COVER: 0.28 + 0.35*underFire + 0.25*wound + 0.15*outnumbered - 0.30 when close, + 0.10 holding a base', () => {
    const base = { coverReady: true, current: 'HOLD' as const };
    expect(scored({ ...base, range: 10 })[ACTION_COVER]).toBeCloseTo(0.28, 12);
    expect(scored({ ...base, range: 10, underFire: true, wound: 0.4, outnumbered: true })[ACTION_COVER]).toBeCloseTo(
      0.88,
      12,
    );
    expect(scored({ ...base, range: 6.9, underFire: true })[ACTION_COVER]).toBeCloseTo(0.33, 12);
    expect(scored({ ...base, range: 10, holdsBase: true })[ACTION_COVER]).toBeCloseTo(0.38, 12);
    expect(scored({ range: 10, underFire: true })[ACTION_COVER]).toBe(UNAVAILABLE);
  });
});

describe('the choice', () => {
  it('never picks an unavailable action, however good its formula would be', () => {
    const scores = new Float64Array([0.5, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]);
    expect(bestAction(scores, new Uint8Array(5))).toBe(ACTION_HOLD);
    // FALL_BACK out of range, flank at zero: only HOLD can be scored.
    const out = scored({ range: 30, push: 0, flankChance: 0 });
    expect(bestAction(out, new Uint8Array(5))).toBe(ACTION_HOLD);
  });

  it('skips what has been tried, ties go to the lower index, and -1 when nothing is left', () => {
    const scores = new Float64Array([0.5, 0.7, UNAVAILABLE, 0.7, UNAVAILABLE]);
    const tried = new Uint8Array(5);
    expect(bestAction(scores, tried)).toBe(ACTION_PUSH);
    tried[ACTION_PUSH] = 1;
    expect(bestAction(scores, tried)).toBe(ACTION_FLANK);
    tried[ACTION_FLANK] = 1;
    expect(bestAction(scores, tried)).toBe(ACTION_HOLD);
    tried[ACTION_HOLD] = 1;
    expect(bestAction(scores, tried)).toBe(-1);
  });

  it('keeps the current action against a rival 0.10 better and loses it to one 0.15 better', () => {
    // Every input a bot can really hold: `push` is `clamp01`-ed before it gets here, so the gap
    // is made with the range instead. FLANK as current, `flankChance` 0.3: 0.28 + 0.18 = 0.46,
    // and 0.58 with the hysteresis. PUSH ten metres past the preferred range (excess 1) is
    // 0.35 + 0.5*push, so push 0.42, 0.48 and 0.52 score 0.56, 0.59 and 0.61 — 0.10, 0.13 and
    // 0.15 above FLANK's own formula. HOLD sits at 0.50 throughout and never wins.
    const rival = (push: number): Float64Array => scored({ current: 'FLANK', flankChance: 0.3, range: 31, push });
    expect(bestAction(rival(0.42), new Uint8Array(5))).toBe(ACTION_FLANK);
    expect(bestAction(rival(0.52), new Uint8Array(5))).toBe(ACTION_PUSH);
    // The edge is 0.12: a rival 0.13 better already wins.
    expect(bestAction(rival(0.48), new Uint8Array(5))).toBe(ACTION_PUSH);
  });

  it('adds the noise, scaled, to every available action and to no unavailable one', () => {
    const noise = new Float64Array([0.1, 0.2, 0.3, 0.05, 0.25]);
    const out = scored({ noise, flankChance: 0.5, current: 'COVER' }, 2);
    expect(out[ACTION_HOLD]).toBeCloseTo(0.5 + 0.2, 12);
    expect(out[ACTION_FLANK]).toBeCloseTo(0.58 + 0.1, 12);
    expect(out[ACTION_PUSH]).toBe(UNAVAILABLE);
    expect(out[ACTION_FALL_BACK]).toBe(UNAVAILABLE);
    expect(out[ACTION_COVER]).toBe(UNAVAILABLE);
  });

  it('keeps a pistol out of a charge, and makes cover worth more (S5b)', () => {
    const pistol = { onSidearm: true, range: 26, push: 1, flankChance: 1, coverReady: true };
    const out = scored(pistol);
    expect(out[ACTION_PUSH]).toBe(UNAVAILABLE);
    expect(out[ACTION_FLANK]).toBe(UNAVAILABLE);
    expect(out[ACTION_COVER]).toBeCloseTo(0.48, 12);
    // The same situation with the rifle in hand leaves all three where they were.
    const rifle = scored({ ...pistol, onSidearm: false });
    expect(rifle[ACTION_PUSH]).toBeGreaterThan(0);
    expect(rifle[ACTION_FLANK]).toBeGreaterThan(0);
    expect(rifle[ACTION_COVER]).toBeCloseTo(0.28, 12);
  });

  it('lists the actions in the order every array is indexed by', () => {
    expect(TACTICAL_ACTIONS).toEqual(['HOLD', 'PUSH', 'FALL_BACK', 'FLANK', 'COVER']);
  });
});
