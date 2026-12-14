import { describe, expect, it } from 'vitest';
import { coverNerve, pushNerve, standingOf } from './ScoreNerve';

/**
 * The scoreboard as a side's nerve: the side behind closes and holds its ground longer, the side
 * ahead waits and looks after itself sooner.
 */
describe('where a side stands', () => {
  it('is nothing while level, and full a fifth of the limit apart', () => {
    expect(standingOf(30, 30, 75)).toBe(0);
    expect(standingOf(45, 30, 75)).toBe(1);
    expect(standingOf(30, 45, 75)).toBe(-1);
  });

  it('grows in between and stops at full', () => {
    expect(standingOf(30, 36, 75)).toBeCloseTo(-0.4, 9);
    expect(standingOf(0, 70, 75)).toBe(-1);
  });

  it('is nothing in a match with no limit', () => {
    expect(standingOf(40, 0, 0)).toBe(0);
  });
});

describe('what standing does to nerve', () => {
  it('leaves a level side as its tier made it', () => {
    expect(pushNerve(0)).toBe(1);
    expect(coverNerve(0)).toBe(1);
  });

  it('makes the side behind bolder and the side ahead more careful', () => {
    expect(pushNerve(-1)).toBeCloseTo(1.3, 9);
    expect(coverNerve(-1)).toBeCloseTo(0.75, 9);
    expect(pushNerve(1)).toBeCloseTo(0.7, 9);
    expect(coverNerve(1)).toBeCloseTo(1.25, 9);
  });
});
