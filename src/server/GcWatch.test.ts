import { constants } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { describeGcPause } from './GcWatch';

describe('describing a garbage-collection pause', () => {
  it('gives the length to a tenth of a millisecond and names the kind', () => {
    expect(describeGcPause(143.24, constants.NODE_PERFORMANCE_GC_MAJOR)).toBe('gc pause 143.2 ms (major)');
    expect(describeGcPause(21, constants.NODE_PERFORMANCE_GC_MINOR)).toBe('gc pause 21.0 ms (minor)');
  });

  it('shows a kind it does not know as its number rather than hiding it', () => {
    expect(describeGcPause(30, 999)).toBe('gc pause 30.0 ms (kind 999)');
  });
});
