import { describe, expect, it } from 'vitest';
import { MAPS } from '../modes/ModeRegistry';
import { decodeCounts, encodeCounts, hashMapInputs } from './BakedExposure';

describe('the table of exposure worked out ahead of time', () => {
  it('reads back exactly what was written, whatever the length', () => {
    for (const length of [0, 1, 2, 3, 4, 5, 7, 100, 7200]) {
      const counts = Uint16Array.from({ length }, (_, i) => (i * 2654435761) & 0xffff);
      expect(Array.from(decodeCounts(encodeCounts(counts))), `length ${length}`).toEqual(Array.from(counts));
    }
  });

  it('keeps the extremes of a count', () => {
    const counts = Uint16Array.of(0, 1, 255, 256, 65535);
    expect(Array.from(decodeCounts(encodeCounts(counts)))).toEqual(Array.from(counts));
  });

  it('fingerprints a map the same way twice, and differently for different maps', () => {
    const hashes = MAPS.map((m) => hashMapInputs(m.def));
    expect(MAPS.map((m) => hashMapInputs(m.def))).toEqual(hashes);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('moves when a wall moves, and not when a lamp does', () => {
    const def = MAPS[0]!.def;
    const base = hashMapInputs(def);
    const wall = { ...def, brushes: def.brushes.map((b, i) => (i === 0 ? { ...b, position: { ...b.position, x: b.position.x + 1 } } : b)) };
    expect(hashMapInputs(wall)).not.toBe(base);
    expect(hashMapInputs({ ...def, lights: [] })).toBe(base);
  });
});
