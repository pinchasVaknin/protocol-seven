import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ContactShadowField } from './ContactShadows';
import type { CollisionWorld } from '../../shared/world/CollisionWorld';
import type { RayHit } from '../../shared/world/Geometry';

/**
 * The blobs that stand in for the shadows a frozen map left out.
 *
 * Read out of the instance matrices, because that is the only thing the GPU is ever told:
 * `elements[12..14]` is where a blob went, `elements[0]` and `elements[10]` are how long and
 * how wide it is, and a slot nobody claimed is a zero scale. A test that asserted on the
 * field's own counters would pass with the matrices never written.
 *
 * The collision world is a flat floor at a height the test chooses, through the one method
 * this file calls on it. A real `CollisionWorld` would need a map.
 */

/** A floor at `y`, or no floor at all. */
function floorAt(y: number | null): CollisionWorld {
  return {
    raycast(_ox: number, oy: number, _oz: number, _dx: number, _dy: number, _dz: number, maxDist: number, out: RayHit): boolean {
      if (y === null) return false;
      const t = oy - y;
      if (t < 0 || t > maxDist) return false;
      out.t = t;
      out.nx = 0;
      out.ny = 1;
      out.nz = 0;
      out.index = 0;
      return true;
    },
  } as unknown as CollisionWorld;
}

interface Blob {
  x: number;
  y: number;
  z: number;
  /** The scale along the blob's own long axis, which is the sun's azimuth. */
  long: number;
  /** The scale across it. */
  across: number;
}

/**
 * A hidden slot is a zero scale, read off the matrix rather than out of `decompose`.
 *
 * three r185's `decompose` short-circuits a singular matrix to a scale of one and an
 * identity rotation, so a hidden slot asked that way comes back looking like a unit blob at
 * the origin. `DecalField.clearCylinder` reads `elements[0]` for the same reason.
 */
function isHidden(matrix: THREE.Matrix4): boolean {
  const e = matrix.elements;
  return e[0] === 0 && e[5] === 0 && e[10] === 0;
}

function blobsOf(field: ContactShadowField): Blob[] {
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  const out: Blob[] = [];
  for (let i = 0; i < field.capacity; i++) {
    field.mesh.getMatrixAt(i, matrix);
    if (isHidden(matrix)) continue;
    matrix.decompose(position, quaternion, scale);
    out.push({ x: position.x, y: position.y, z: position.z, long: scale.x, across: scale.z });
  }
  return out;
}

/** The world direction a blob's long axis points, which should be the sun's azimuth. */
function longAxisOf(field: ContactShadowField, index: number): THREE.Vector3 {
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  field.mesh.getMatrixAt(index, matrix);
  matrix.decompose(position, quaternion, scale);
  return new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion);
}

/** A sun straight overhead: no push, no stretch, so placement is easy to reason about. */
function noon(field: ContactShadowField): void {
  field.setSun(0, -1, 0);
}

describe('ContactShadowField', () => {
  it('puts a blob on the floor under the subject, not at the subject', () => {
    const field = new ContactShadowField();
    noon(field);
    field.begin(floorAt(2.5));
    field.add(10, 2.5, -4, 0.35, 1.8);
    field.commit();

    const blobs = blobsOf(field);
    expect(blobs).toHaveLength(1);
    expect(blobs[0]?.x).toBeCloseTo(10, 5);
    expect(blobs[0]?.z).toBeCloseTo(-4, 5);
    // Just above the floor, never below it and never at the feet's own y by accident.
    expect(blobs[0]?.y).toBeGreaterThan(2.5);
    expect(blobs[0]?.y).toBeLessThan(2.6);
    field.dispose();
  });

  it('follows the floor down a step rather than sitting at y = 0', () => {
    const field = new ContactShadowField();
    noon(field);
    field.begin(floorAt(-3));
    field.add(0, -3, 0, 0.35, 1.8);
    field.commit();

    expect(blobsOf(field)[0]?.y).toBeCloseTo(-3, 1);
    field.dispose();
  });

  it('gives nothing to a subject with no floor under it', () => {
    const field = new ContactShadowField();
    noon(field);
    field.begin(floorAt(null));
    field.add(0, 0, 0, 0.35, 1.8);
    field.commit();

    expect(blobsOf(field)).toHaveLength(0);
    expect(field.live).toBe(0);
    field.dispose();
  });

  it('fades a blob out as its subject climbs, and drops it entirely high up', () => {
    const field = new ContactShadowField();
    noon(field);

    field.begin(floorAt(0));
    field.add(0, 0, 0, 0.35, 1.8);
    field.commit();
    const grounded = blobsOf(field)[0];

    field.begin(floorAt(0));
    field.add(0, 1.5, 0, 0.35, 1.8);
    field.commit();
    const jumping = blobsOf(field)[0];

    field.begin(floorAt(0));
    field.add(0, 4, 0, 0.35, 1.8);
    field.commit();

    // Wider the higher it is, and gone once the gap passes the fade height.
    expect(jumping?.across).toBeGreaterThan(grounded?.across ?? 0);
    expect(blobsOf(field)).toHaveLength(0);
    field.dispose();
  });

  it('pushes the blob downsun and stretches it along the same line', () => {
    const field = new ContactShadowField();
    // 45 degrees up, travelling towards +x: a 1.8 m body's middle is 0.9 m up, so the blob
    // goes 0.9 m towards +x and nowhere in z.
    field.setSun(Math.SQRT1_2, -Math.SQRT1_2, 0);
    field.begin(floorAt(0));
    field.add(0, 0, 0, 0.35, 1.8);
    field.commit();

    const blob = blobsOf(field)[0];
    expect(blob?.x).toBeCloseTo(0.9, 2);
    expect(blob?.z).toBeCloseTo(0, 5);
    expect(blob?.long).toBeGreaterThan(blob?.across ?? 0);
    // The long axis lies along the sun's azimuth, which here is the x axis.
    const axis = longAxisOf(field, 0);
    expect(Math.abs(axis.x)).toBeCloseTo(1, 4);
    expect(Math.abs(axis.z)).toBeCloseTo(0, 4);
    field.dispose();
  });

  it('points every blob the same way whatever the subject does', () => {
    const field = new ContactShadowField();
    field.setSun(0.6, -0.8, 0.8);
    field.begin(floorAt(0));
    field.add(0, 0, 0, 0.35, 1.8);
    field.add(20, 0, -7, 0.5, 1);
    field.commit();

    const first = longAxisOf(field, 0);
    const second = longAxisOf(field, 1);
    expect(second.x).toBeCloseTo(first.x, 6);
    expect(second.z).toBeCloseTo(first.z, 6);
    field.dispose();
  });

  it('a sun overhead pushes nothing and stretches nothing', () => {
    const field = new ContactShadowField();
    noon(field);
    field.begin(floorAt(0));
    field.add(5, 0, 5, 0.35, 1.8);
    field.commit();

    const blob = blobsOf(field)[0];
    expect(blob?.x).toBeCloseTo(5, 6);
    expect(blob?.z).toBeCloseTo(5, 6);
    expect(blob?.long).toBeCloseTo(blob?.across ?? 0, 6);
    field.dispose();
  });

  it('hides the slots the frame did not claim', () => {
    const field = new ContactShadowField();
    noon(field);
    field.begin(floorAt(0));
    for (let i = 0; i < 5; i++) field.add(i, 0, 0, 0.35, 1.8);
    field.commit();
    expect(blobsOf(field)).toHaveLength(5);

    field.begin(floorAt(0));
    field.add(0, 0, 0, 0.35, 1.8);
    field.commit();

    expect(blobsOf(field)).toHaveLength(1);
    expect(field.live).toBe(1);
    field.dispose();
  });

  it('counts what it had no room for instead of growing or throwing', () => {
    const field = new ContactShadowField();
    noon(field);
    field.begin(floorAt(0));
    for (let i = 0; i < field.capacity + 4; i++) field.add(i, 0, 0, 0.35, 1.8);
    field.commit();

    expect(field.live).toBe(field.capacity);
    expect(field.overflowed).toBe(4);
    expect(blobsOf(field)).toHaveLength(field.capacity);
    field.dispose();
  });

  it('ignores a subject offered outside a frame', () => {
    const field = new ContactShadowField();
    noon(field);
    field.add(0, 0, 0, 0.35, 1.8);

    expect(blobsOf(field)).toHaveLength(0);
    field.dispose();
  });

  it('clear() puts every blob away', () => {
    const field = new ContactShadowField();
    noon(field);
    field.begin(floorAt(0));
    field.add(0, 0, 0, 0.35, 1.8);
    field.commit();
    expect(blobsOf(field)).toHaveLength(1);

    field.clear();

    expect(blobsOf(field)).toHaveLength(0);
    expect(field.live).toBe(0);
    field.dispose();
  });

  it('is one draw call however many blobs there are', () => {
    const field = new ContactShadowField();
    expect(field.mesh.isInstancedMesh).toBe(true);
    // Never a caster and never a receiver: it is the shadow, so `ShadowStage` must not see
    // it as something to bake and the bake must not darken it twice.
    expect(field.mesh.castShadow).toBe(false);
    expect(field.mesh.receiveShadow).toBe(false);
    // One bounding sphere would span the map, exactly as `DecalField` says of its own.
    expect(field.mesh.frustumCulled).toBe(false);
    field.dispose();
  });
});
