/**
 * The offline tuner's arithmetic (bot AI plan, S10; brief in `Claude outputs/bot-ai/S10-BRIEF.md`).
 *
 * Everything here is a function of its arguments: reading the two tables out of the game, moving
 * one value within its own slider's range, the score, and the table a human pastes. The search,
 * the measuring and the files live in `tune-tiers.mjs`, which is a program rather than a module —
 * and a program with a shebang cannot be imported by a test, which is the other reason this split
 * exists.
 */
import fs from 'node:fs';

export const TIERS = ['RECRUIT', 'REGULAR', 'HARDENED', 'VETERAN'];

/** Cells the search measures. Four of the bench's seven: the three TDM maps and Domination. */
export const TRAINING_CELLS = ['foundry TDM', 'dunes TDM', 'depot TDM', 'foundry DOM'];

/** The block the search is allowed to see, and the two it is judged on. */
export const TRAINING_SEED = 1000;
export const HELD_OUT_SEEDS = [2000, 3000];

/**
 * How many steps a perturbation moves at the start, and how it shrinks.
 *
 * Eight steps of a tunable's own `step` is a real change rather than a nudge — `aimConeDeg`
 * moves 0.4 degrees, `reactionMin` 80 ms. It halves after `PATIENCE` candidates that fail to
 * improve, down to one step, which is the smallest change the sliders can express.
 */
export const START_SCALE = 8;
export const PATIENCE = 12;
export const STOP_AFTER = 24;
/** A score has to improve by more than this to count; below it we are reading noise. */
export const EPSILON = 0.01;

/** Whether a candidate is worth keeping. Its own function so the rule can be tested. */
export function improves(candidateScore, incumbentScore) {
  return candidateScore < incumbentScore - EPSILON;
}

/** Where the two tables live. Parsed, for the reason below. */
export const TIERS_SOURCE = 'src/shared/ai/DifficultyTiers.ts';

/**
 * Read `TIER_TUNABLES` and `DEFAULT_TIERS` by parsing the source they are written in.
 *
 * Not by importing the server bundle: `dist-server/main.js` is an entry point, so importing it
 * **starts a match** — which I found out by doing it. And not by importing the TypeScript
 * module either, since this script runs on plain node with no loader.
 *
 * Parsing is safe here for one specific reason: both tables are written in the shape
 * `tierTableToSource` prints, one `key: value,` per line, because that is how a tuned table gets
 * back into the file. Anything it cannot read makes it throw rather than guess.
 */
export function readGame(source = TIERS_SOURCE) {
  const text = fs.readFileSync(source, 'utf8');
  return { tunables: parseTunables(text), defaults: parseDefaults(text) };
}

function blockAfter(text, header) {
  const at = text.indexOf(header);
  if (at < 0) throw new Error(`${TIERS_SOURCE}: no ${header}`);
  const end = text.indexOf(String.fromCharCode(10) + '};', at);
  if (end < 0) throw new Error(`${TIERS_SOURCE}: ${header} is not closed`);
  return text.slice(at + header.length, end);
}

/** `key: { label: …, group: …, min: N, max: N, step: N, unit: … },` */
export function parseTunables(text) {
  const out = {};
  const block = blockAfter(text, 'export const TIER_TUNABLES: Readonly<Record<keyof TierConfig, TunableMeta>> = {');
  const line = /^\s*(\w+):\s*\{[^}]*\bmin:\s*(-?[\d.]+),\s*max:\s*(-?[\d.]+),\s*step:\s*(-?[\d.]+)/gm;
  for (let m = line.exec(block); m !== null; m = line.exec(block)) {
    out[m[1]] = { min: Number(m[2]), max: Number(m[3]), step: Number(m[4]) };
  }
  if (Object.keys(out).length === 0) throw new Error(`${TIERS_SOURCE}: no tunables parsed`);
  return out;
}

/** `TIER: { key: value, … },` for each of the four tiers. */
export function parseDefaults(text) {
  const block = blockAfter(text, 'export const DEFAULT_TIERS: TierTable = {');
  const out = {};
  for (const tier of TIERS) {
    const at = block.indexOf(`  ${tier}: {`);
    if (at < 0) throw new Error(`${TIERS_SOURCE}: no ${tier} in DEFAULT_TIERS`);
    const end = block.indexOf(String.fromCharCode(10) + '  },', at);
    const rows = block.slice(at, end < 0 ? undefined : end);
    const row = {};
    const line = /^\s{4}(\w+):\s*(-?[\d.]+),/gm;
    for (let m = line.exec(rows); m !== null; m = line.exec(rows)) row[m[1]] = Number(m[2]);
    if (Object.keys(row).length === 0) throw new Error(`${TIERS_SOURCE}: no values parsed for ${tier}`);
    out[tier] = row;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The candidate table
// ---------------------------------------------------------------------------------------------

/** A deep copy, because a candidate must never share a row with the incumbent. */
export function cloneTable(table) {
  const out = {};
  for (const tier of TIERS) out[tier] = { ...table[tier] };
  return out;
}

/**
 * One value, moved by `steps` of its own step and clamped to its own range.
 *
 * Snapped to the step grid so a tuned value is one a human could have typed into the slider,
 * and rounded to six places because `0.1 * 3` is not `0.3` and a table full of `0.30000000000000004`
 * is a table nobody will paste.
 */
export function nudge(meta, value, steps) {
  const moved = value + steps * meta.step;
  const snapped = Math.round(moved / meta.step) * meta.step;
  const clamped = Math.min(meta.max, Math.max(meta.min, snapped));
  return Math.round(clamped * 1e6) / 1e6;
}

/** The 32-bit mix the game's own `Rng` uses, so a tuner seed is reproducible the same way. */
export function makeRng(seed) {
  let x = seed >>> 0;
  return () => {
    x = (x + 0x9e3779b9) >>> 0;
    let z = x;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
    return ((z ^ (z >>> 15)) >>> 0) / 4294967296;
  };
}

/**
 * A candidate: the incumbent with one tier's values moved, and the list of what moved.
 *
 * One to three values at a time. More than that and an improvement cannot be attributed to
 * anything; one at a time and a run of 290 candidates never gets anywhere near 31 numbers.
 */
export function perturb(table, tier, tunables, keys, rng, scale) {
  const next = cloneTable(table);
  const count = 1 + Math.floor(rng() * 3);
  const moved = [];
  // Distinct keys. Drawing the same one twice let a candidate undo itself and be measured as a
  // no-op — a hundred seconds spent re-proving that the incumbent scores what it scores.
  const taken = new Set();
  for (let i = 0; i < count; i++) {
    const key = keys[Math.floor(rng() * keys.length)];
    if (taken.has(key)) continue;
    taken.add(key);
    const meta = tunables[key];
    if (meta === undefined) continue;
    const steps = (rng() < 0.5 ? -1 : 1) * Math.max(1, Math.round(scale));
    const was = next[tier][key];
    const now = nudge(meta, was, steps);
    if (now === was) continue;
    next[tier][key] = now;
    moved.push({ tier, key, was, now, steps });
  }
  return { table: next, moved };
}

// ---------------------------------------------------------------------------------------------
// The score
// ---------------------------------------------------------------------------------------------

/**
 * What the score is made of, and why each term is there.
 *
 * `gaps` is the objective: the four tiers are not four difficulties today — REGULAR and HARDENED
 * measure the same hit rate to within the noise — and a gap at or above its floor scores zero
 * rather than negative, because this is a floor and not a maximisation.
 *
 * `hold` is everything the plan has spent two weeks measuring, each with the tolerance this log
 * has measured for it. Those terms exist to stop the tuner buying tier separation with
 * everything else; without them the cheapest gap is more aggression and a worse game.
 *
 * Timing is deliberately absent at any weight: `aiP99` on this machine has been unstable in
 * three different shapes, and a tuner that optimises a noisy number optimises the noise.
 */
export const GAP_FLOOR = 2.5;
export const HOLD_TERMS = [
  { key: 'inCov', tolerance: 1.0 },
  { key: 'hurtCov', tolerance: 2.0 },
  { key: 'cross', tolerance: 4.0 },
  { key: 'close', tolerance: 3.0 },
  { key: 'min', tolerance: 1.0 },
  { key: 'uninf', tolerance: 1.0 },
];
/** Stuck events are a count rather than a share, and they swing by a third between blocks. */
export const STUCK_TOLERANCE = 0.35;

/** Mean hit rate per tier over the measured cells; a tier absent from a cell is skipped. */
export function hitRateByTier(rows) {
  const sums = {};
  for (const row of rows) {
    for (const tier of TIERS) {
      const value = row.hitRate?.[tier];
      if (typeof value !== 'number') continue;
      const into = (sums[tier] ??= { total: 0, n: 0 });
      into.total += value;
      into.n++;
    }
  }
  const out = {};
  for (const tier of TIERS) out[tier] = sums[tier] === undefined ? null : sums[tier].total / sums[tier].n;
  return out;
}

/** The three gaps between neighbouring tiers, or null where a tier never appeared. */
export function tierGaps(rows) {
  const hit = hitRateByTier(rows);
  const out = [];
  for (let i = 1; i < TIERS.length; i++) {
    const low = hit[TIERS[i - 1]];
    const high = hit[TIERS[i]];
    out.push({ from: TIERS[i - 1], to: TIERS[i], gap: low === null || high === null ? null : high - low });
  }
  return out;
}

/**
 * Lower is better. Zero means every gap is at its floor and nothing else moved.
 *
 * `targets` is the incumbent's own measurement, which is what "hold the line" means: the tuner
 * is asked to separate the tiers *without* moving the aggregate numbers, because nobody has
 * given it human figures to aim at. Hand it absolute hit-rate and time-to-kill targets and this
 * is where they go.
 */
export function scoreRows(rows, targets) {
  const terms = [];
  for (const { from, to, gap } of tierGaps(rows)) {
    const short = gap === null ? GAP_FLOOR : Math.max(0, GAP_FLOOR - gap);
    terms.push({ what: `gap ${from}->${to}`, weight: 3, distance: short / GAP_FLOOR, value: gap });
  }
  for (const { key, tolerance } of HOLD_TERMS) {
    for (const row of rows) {
      const target = targets.hold[row.id]?.[key];
      if (typeof target !== 'number' || typeof row[key] !== 'number') continue;
      terms.push({
        what: `${row.id} ${key}`,
        weight: 1,
        distance: (row[key] - target) / tolerance,
        value: row[key],
      });
    }
  }
  for (const row of rows) {
    const target = targets.hold[row.id]?.stuckLive;
    if (typeof target !== 'number' || target === 0) continue;
    terms.push({
      what: `${row.id} stuckLive`,
      weight: 1,
      distance: (row.stuckLive - target) / (target * STUCK_TOLERANCE),
      value: row.stuckLive,
    });
  }
  let score = 0;
  for (const term of terms) score += term.weight * term.distance * term.distance;
  return { score: Math.round(score * 1e4) / 1e4, terms };
}

/** The incumbent's own numbers, which every "hold the line" term is measured against. */
export function targetsFromRows(rows) {
  const hold = {};
  for (const row of rows) {
    hold[row.id] = { stuckLive: row.stuckLive };
    for (const { key } of HOLD_TERMS) hold[row.id][key] = row[key];
  }
  return { hold };
}

/** The winning table in the shape `tierTableToSource` produces, ready to paste. */
export function tableToSource(table) {
  const lines = ['export const DEFAULT_TIERS: TierTable = {'];
  for (const tier of TIERS) {
    lines.push(`  ${tier}: {`);
    for (const [key, value] of Object.entries(table[tier])) lines.push(`    ${key}: ${value},`);
    lines.push('  },');
  }
  lines.push('};');
  return lines.join(String.fromCharCode(10)) + String.fromCharCode(10);
}
