import { describe, expect, it } from 'vitest';
import { deriveBoxCover, deriveCoverPoints, emitCoverPoint, type CoverBoxLit } from './cover';
import type { CoverPoint, PropDef } from './types';

/**
 * Cover derived from prop placements (M3 onward).
 *
 * The number worth a test is `barrels`, whose half-depth was 0.55 until M8 and is 0.75 now.
 * The shape is a *pair* of drums, so its half-extent across that axis is 0.73 m and not 0.31;
 * at 0.55 the derived point sat inside the object and the navmesh — which asks the collision
 * world rather than this table — correctly refused it. Dunes threw four such points and
 * Foundry had been quietly throwing two since M4. A profile number that is too small does not
 * fail loudly, it fails as bots standing in the open.
 *
 * The deliberate absences matter as much: `palm` and `lightMast` are concealment, not cover,
 * and a bot that treated a 0.42 m trunk as cover against a 0.7 m capsule would believe it was
 * hidden while standing in the open.
 */

function points(placements: readonly PropDef[]): CoverPoint[] {
  return deriveCoverPoints(placements);
}

function placement(shape: PropDef['shape'], x = 0, z = 0, rotationY = 0, y = 0): PropDef {
  return { shape, position: { x, y, z }, rotationY };
}

describe('emitCoverPoint', () => {
  it('stands the point off the face by the depth plus the capsule standoff', () => {
    const out: CoverPoint[] = [];
    emitCoverPoint(out, 0, 0, 0, 0, 1, 0.5, 'low');

    expect(out).toHaveLength(1);
    // Face normal (0, 1) at yaw 0, depth 0.5, standoff 0.62.
    expect(out[0]?.position.x).toBeCloseTo(0, 12);
    expect(out[0]?.position.z).toBeCloseTo(1.12, 12);
  });

  it('faces back through the object it is taken behind', () => {
    const out: CoverPoint[] = [];
    emitCoverPoint(out, 0, 0, 0, 0, 1, 0.5, 'low');

    // Standing north of the object, looking south back through it: a half turn. The sign is
    // negative because the yaw is `atan2(-wx, -wz)` and `-wx` here is a negative zero, so it
    // comes out as -pi rather than +pi. The same bearing, and pinned as it is.
    expect(out[0]?.facingYaw).toBe(-Math.PI);
  });

  it('rotates the face normal into world space by the prop yaw', () => {
    const out: CoverPoint[] = [];
    emitCoverPoint(out, 0, 0, Math.PI / 2, 0, 1, 0.5, 'low');

    expect(out[0]?.position.x).toBeCloseTo(1.12, 10);
    expect(out[0]?.position.z).toBeCloseTo(0, 10);
  });

  it('carries the height band and the y it was given', () => {
    const out: CoverPoint[] = [];
    emitCoverPoint(out, 1, 2, 0, 1, 0, 0.2, 'high', 4);

    expect(out[0]?.height).toBe('high');
    expect(out[0]?.position.y).toBe(4);
  });

  it('offsets from the object centre it is given, not from the origin', () => {
    const out: CoverPoint[] = [];
    emitCoverPoint(out, 10, -5, 0, 0, 1, 0.5, 'low');

    expect(out[0]?.position.x).toBeCloseTo(10, 12);
    expect(out[0]?.position.z).toBeCloseTo(-3.88, 12);
  });
});

describe('deriveCoverPoints', () => {
  it('gives a four-sided shape four points and a broad-faced one two', () => {
    expect(points([placement('crate')])).toHaveLength(4);
    expect(points([placement('barrier')])).toHaveLength(2);
    expect(points([placement('container')])).toHaveLength(2);
  });

  it('skips a shape with no profile rather than throwing', () => {
    expect(points([placement('lightBox')])).toEqual([]);
    expect(points([placement('palm')])).toEqual([]);
    expect(points([placement('lightMast')])).toEqual([]);
  });

  it('keeps going past a shape it has no profile for', () => {
    expect(points([placement('palm'), placement('crate'), placement('lightMast')])).toHaveLength(4);
  });

  it('is empty for no placements', () => {
    expect(points([])).toEqual([]);
  });

  it('puts barrels at 0.75 half-depth, not the 0.55 the navmesh refused', () => {
    const [first] = points([placement('barrels', 0, 0, 0)]);

    // First face is (0, -1): the point sits at -(0.75 + 0.62).
    expect(first?.position.z).toBeCloseTo(-1.37, 12);
    expect(first?.height).toBe('low');
  });

  it('derives from the placement position and yaw', () => {
    const [first] = points([placement('crate', 3, 4, 0)]);

    expect(first?.position.x).toBeCloseTo(3, 12);
    expect(first?.position.z).toBeCloseTo(4 - 1.12, 12);
  });

  it('reads the placement y, so railing cover sits above floor cover in the same plan spot', () => {
    const floor = points([placement('crate', 0, 0, 0, 0)]);
    const railing = points([placement('crate', 0, 0, 0, 4)]);

    expect(floor[0]?.position.y).toBe(0);
    expect(railing[0]?.position.y).toBe(4);
    expect(railing[0]?.position.x).toBe(floor[0]?.position.x);
  });

  it('gives every point a finite position and a known height band', () => {
    const all = points([
      placement('crate'),
      placement('crateTall', 5),
      placement('pillar', -5),
      placement('barrels', 0, 5),
      placement('well', 0, -5),
      placement('forklift', 8, 8),
    ]);

    expect(all.length).toBeGreaterThan(0);
    for (const point of all) {
      expect(Number.isFinite(point.position.x)).toBe(true);
      expect(Number.isFinite(point.position.z)).toBe(true);
      expect(Number.isFinite(point.facingYaw)).toBe(true);
      expect(['low', 'high']).toContain(point.height);
    }
  });
});

/**
 * Cover derived from a studio map's tagged boxes (map 1).
 *
 * Each rule here throws out boxes that are really on map 1, so each one has a test: 280 of its
 * 729 cover boxes are too low to crouch behind, 64 have a face narrower than a body, and 66
 * lean too far for the face to point at floor. The rise is read off the rotation and not off
 * `size.y`, because 79 of them are turned on their side.
 */
describe('deriveBoxCover', () => {
  function box(extra: Partial<CoverBoxLit> = {}): CoverBoxLit {
    return { position: { x: 0, y: 0.5, z: 0 }, size: { x: 1, y: 1, z: 1 }, rotationY: 0, ...extra };
  }

  it('offers all four faces of a box a body fits behind', () => {
    const points = deriveBoxCover([box()]);
    expect(points).toHaveLength(4);
    // Each one stands clear of the face it belongs to and looks back through the box.
    for (const p of points) {
      expect(Math.hypot(p.position.x, p.position.z)).toBeGreaterThan(0.5);
      expect(p.height).toBe('low');
    }
  });

  it('offers a wall its long sides only', () => {
    const along = deriveBoxCover([box({ size: { x: 6, y: 1, z: 0.4 } })]);
    expect(along).toHaveLength(2);
    // The faces are the ones across the thin axis, so the points sit off it in Z.
    for (const p of along) expect(Math.abs(p.position.z)).toBeGreaterThan(Math.abs(p.position.x));
    const across = deriveBoxCover([box({ size: { x: 0.4, y: 1, z: 6 } })]);
    expect(across).toHaveLength(2);
    for (const p of across) expect(Math.abs(p.position.x)).toBeGreaterThan(Math.abs(p.position.z));
  });

  it('leaves out a box too low to crouch behind', () => {
    expect(deriveBoxCover([box({ position: { x: 0, y: 0.25, z: 0 }, size: { x: 1, y: 0.5, z: 1 } })])).toEqual([]);
  });

  it('leaves out a face narrower than a body, which is concealment and not cover', () => {
    // 0.4 m across both ways: a post. Nothing to stand behind, whatever its height.
    expect(deriveBoxCover([box({ size: { x: 0.4, y: 1.8, z: 0.4 } })])).toEqual([]);
  });

  it('leaves out a box leaning too far for its face to point at floor', () => {
    expect(deriveBoxCover([box({ rotationX: 0.6 })])).toEqual([]);
    // A small lean is still cover: the navmesh has the last word on where a body fits.
    expect(deriveBoxCover([box({ rotationX: 0.1 })])).toHaveLength(4);
  });

  it('reads the rise off the rotation, so a box on its side is measured upright', () => {
    // 2.4 m along local Y, turned a quarter turn: 0.6 m tall in the world, and no cover.
    const onSide = box({ position: { x: 0, y: 0.3, z: 0 }, size: { x: 1, y: 2.4, z: 0.6 }, rotationZ: Math.PI / 2 });
    expect(deriveBoxCover([onSide])).toEqual([]);
    // The same box standing up is high cover.
    const upright = box({ position: { x: 0, y: 1.2, z: 0 }, size: { x: 1, y: 2.4, z: 0.6 } });
    expect(deriveBoxCover([upright].map((b) => b))[0]?.height).toBe('high');
  });

  it('keeps two points on one wall from landing on the same spot', () => {
    // Four segments of the same fence, every half metre. Spacing thins them out.
    const run: CoverBoxLit[] = [0, 0.5, 1, 1.5].map((x) => box({ position: { x, y: 0.5, z: 0 }, size: { x: 2, y: 1, z: 0.3 } }));
    const points = deriveBoxCover(run);
    expect(points.length).toBeLessThan(run.length * 2);
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const a = points[i]!.position;
        const b = points[j]!.position;
        if (Math.abs(a.y - b.y) > 1.6) continue;
        expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeGreaterThanOrEqual(1.2);
      }
    }
  });
});
