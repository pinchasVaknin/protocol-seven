/**
 * What the scoreboard does to a side's nerve (map 1 playtest, plan 4.7).
 *
 * The side behind closes harder and holds its ground longer; the side ahead waits, and looks
 * after itself sooner. It is a property of the match and not of skill, so it multiplies the
 * tier's two values and leaves the tier table alone. Aim is not touched.
 *
 * The direction was measured before it was built: at Recruit and Regular a bold side beat a
 * careful one of the same tier in 36 matches of 48. At Veteran the two were even, so the pull
 * on a Veteran's score is small.
 */

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** A lead of this share of the score limit is the whole effect: forty points of two hundred. */
const FULL_AT = 0.2;

/** How far the two values move at full effect, as a share of the tier's own. */
const PUSH_SWING = 0.3;
const COVER_SWING = 0.25;
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** -1 for as far behind as matters, 0 for level, 1 for as far ahead; 0 with no score limit. */
export function standingOf(own: number, other: number, scoreLimit: number): number {
  if (scoreLimit <= 0) return 0;
  return Math.max(-1, Math.min(1, (own - other) / (scoreLimit * FULL_AT)));
}

/** The multiplier on a tier's `pushAggression`. */
export function pushNerve(standing: number): number {
  return 1 - PUSH_SWING * standing;
}

/** The multiplier on a tier's `coverHealthFraction`. */
export function coverNerve(standing: number): number {
  return 1 + COVER_SWING * standing;
}
//#endregion
