/**
 * Scored tactical choices for a bot with a target in sight (bot AI plan, S4).
 *
 * Replaces the dice `decideVisibleTarget` used to roll four times a second: every option gets a
 * score from the situation — range against the weapon's comfort band, the wound, the odds, being
 * shot at — and the brain tries them best first. A little per-bot noise keeps two bots in the same
 * spot from moving as one, and a bonus for the action already under way keeps a bot from
 * flip-flopping between two options that score nearly the same.
 *
 * Pure: no bot, no world, no `Rng`. The brain fills a `TacticalInput` and reads the scores back.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { clamp01 } from '../core/MathUtil';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export type TacticalAction = (typeof TACTICAL_ACTIONS)[number];

/** What the scores are computed from. The brain owns one and refills it each decision. */
export interface TacticalInput {
  /** Distance to the target at the last sighting, metres. */
  range: number;
  /** Where the weapon wants to fight from, metres. */
  preferredRange: number;
  /** Closer than this and the weapon is uncomfortable, metres. */
  minComfortRange: number;
  /** Willingness to close, 0..1: tier, weapon and match scale multiplied. */
  push: number;
  /** The tier's flanking appetite, 0..1. */
  flankChance: number;
  /** 1 - health fraction. */
  wound: number;
  /** Two or more enemies in view. */
  outnumbered: boolean;
  /** Hit in the last moment. */
  underFire: boolean;
  /** A cover slot is ready to take. Always false until S5. */
  coverReady: boolean;
  /** The bot is told to hold a position. Always false until S7. */
  holdsBase: boolean;
  /** The pistol is in the bot's hands (S5b): no charging, and cover is worth more. */
  onSidearm: boolean;
  /** The action the bot is already carrying out; it earns `HYSTERESIS`. */
  current: TacticalAction;
  /** Per-bot noise, one value per action in `TACTICAL_ACTIONS` order. */
  noise: Float64Array;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** The five options, in score order. Index `i` of every scores or noise array is this entry. */
export const TACTICAL_ACTIONS = ['HOLD', 'PUSH', 'FALL_BACK', 'FLANK', 'COVER'] as const;

/** Index of each action in `TACTICAL_ACTIONS`, and so in every scores array. */
export const ACTION_HOLD = 0;
export const ACTION_PUSH = 1;
export const ACTION_FALL_BACK = 2;
export const ACTION_FLANK = 3;
export const ACTION_COVER = 4;

/** The score of an action that cannot be taken. Every available score is at least 0. */
export const UNAVAILABLE = -1;

/** Added to the action already under way, so a near tie does not flip it. */
const HYSTERESIS = 0.12;
/** Excess range is measured over this many metres past the preferred range. */
const EXCESS_SPAN = 10;
/** Cover this close to the target is worth less: the bot is already in the fight. */
const COVER_TOO_CLOSE = 7;

/**
 * What cover is worth extra with the pistol out (S5b).
 *
 * The sidearm's own profile would read as a weapon that wants to be close, so a bot down to its
 * pistol would charge. It stops closing and stops flanking, and would rather be behind something.
 */
const SIDEARM_COVER = 0.2;
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** Index of `action` in `TACTICAL_ACTIONS`. */
export function actionIndex(action: TacticalAction): number {
  switch (action) {
    case 'HOLD':
      return ACTION_HOLD;
    case 'PUSH':
      return ACTION_PUSH;
    case 'FALL_BACK':
      return ACTION_FALL_BACK;
    case 'FLANK':
      return ACTION_FLANK;
    case 'COVER':
      return ACTION_COVER;
  }
}

/**
 * Score every action into `out` (length 5): `UNAVAILABLE` for one that cannot be taken, else the
 * formula of the plan, plus `noise[i] * noiseScale`, plus `HYSTERESIS` for `current`.
 */
export function scoreActions(input: TacticalInput, out: Float64Array, noiseScale: number): void {
  const outnumbered = input.outnumbered ? 1 : 0;
  const wound = input.wound;
  const excess = clamp01((input.range - input.preferredRange) / EXCESS_SPAN);

  out[ACTION_HOLD] = 0.5;
  out[ACTION_PUSH] =
    input.push > 0 && input.range > input.preferredRange && !input.holdsBase && !input.onSidearm
      ? 0.35 + 0.5 * input.push * (0.5 + 0.5 * excess) - 0.25 * outnumbered - 0.3 * wound
      : UNAVAILABLE;
  out[ACTION_FALL_BACK] = input.range < input.minComfortRange ? 0.9 : UNAVAILABLE;
  out[ACTION_FLANK] =
    input.flankChance > 0 && !input.holdsBase && !input.onSidearm
      ? 0.28 + 0.6 * input.flankChance - 0.2 * outnumbered - 0.2 * wound
      : UNAVAILABLE;
  out[ACTION_COVER] = input.coverReady ? coverScore(input, outnumbered) : UNAVAILABLE;

  const current = actionIndex(input.current);
  for (let i = 0; i < TACTICAL_ACTIONS.length; i++) {
    if ((out[i] ?? UNAVAILABLE) === UNAVAILABLE) continue;
    let score = (out[i] ?? 0) + (input.noise[i] ?? 0) * noiseScale;
    if (i === current) score += HYSTERESIS;
    out[i] = score;
  }
}

/**
 * The highest-scoring action not yet tried, ties to the lower index; -1 when none is left.
 * HOLD is always available, so -1 only happens once HOLD itself has been tried.
 */
export function bestAction(scores: Float64Array, tried: Uint8Array): number {
  let best = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < TACTICAL_ACTIONS.length; i++) {
    const score = scores[i] ?? UNAVAILABLE;
    if (score < 0 || tried[i] === 1) continue;
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function coverScore(input: TacticalInput, outnumbered: number): number {
  const closePenalty = input.range < COVER_TOO_CLOSE ? 0.3 : 0;
  const base = (input.holdsBase ? 0.1 : 0) + (input.onSidearm ? SIDEARM_COVER : 0);
  return (
    0.28 + 0.35 * (input.underFire ? 1 : 0) + 0.25 * input.wound + 0.15 * outnumbered - closePenalty + base
  );
}
//#endregion
