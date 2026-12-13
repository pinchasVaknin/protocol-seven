// ========================================== IMPORTS =========================================== \\
//#region Imports
import { materialIndex, type MaterialKey, type Vec3Lit } from './maps/types';
import { simCos, simSin } from '../core/SimMath';
//#endregion

// ===================================== CLASS ColliderSet ====================================== \\
//#region Class ColliderSet
/**
 * Static world geometry as oriented boxes, stored in flat typed arrays.
 *
 * One representation, used by both the collision broadphase and every gameplay
 * raycast (brief S4.3). Struct-of-arrays because M4's real maps will hold thousands
 * of brushes and the sweep loop touches centre/half/basis together.
 *
 * Basis layout, 9 floats per collider, columns are the box's local axes expressed in
 * world space:
 *   X axis = (b0, b1, b2)   Y axis = (b3, b4, b5)   Z axis = (b6, b7, b8)
 * so world->local is the transpose (a dot product per axis) and local->world is a
 * weighted sum of the columns.
 */
export class ColliderSet {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  count = 0;
  readonly capacity: number;

  readonly center: Float32Array;
  readonly half: Float32Array;
  readonly basis: Float32Array;
  readonly aabb: Float32Array;
  readonly axisAligned: Uint8Array;
  readonly material: Uint8Array;
  /** 1 for a box only a walker feels: rays and thrown objects go through (a window). */
  readonly seeThrough: Uint8Array;

  /**
   * Ladders: oriented boxes a player climbs and does not collide with (2026-12-10). Kept beside
   * the colliders so a shared set carries them to every instance without another argument.
   * Few and small, so a plain scan is the broadphase.
   */
  climbCount = 0;
  readonly climbCenter: Float32Array;
  readonly climbHalf: Float32Array;
  readonly climbBasis: Float32Array;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(capacity: number, climbCapacity = 0) {
    this.capacity = capacity;
    this.climbCenter = new Float32Array(climbCapacity * 3);
    this.climbHalf = new Float32Array(climbCapacity * 3);
    this.climbBasis = new Float32Array(climbCapacity * 9);
    this.center = new Float32Array(capacity * 3);
    this.half = new Float32Array(capacity * 3);
    this.basis = new Float32Array(capacity * 9);
    this.aabb = new Float32Array(capacity * 6);
    this.axisAligned = new Uint8Array(capacity);
    this.material = new Uint8Array(capacity);
    this.seeThrough = new Uint8Array(capacity);
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * Append a box. Rotations are applied in Y -> X -> Z order, matching how the mesher
   * builds the matching render mesh.
   */
  add(
    position: Vec3Lit,
    size: Vec3Lit,
    rotationY: number,
    rotationX: number,
    rotationZ: number,
    material: MaterialKey,
    seeThrough = false,
  ): number {
    if (this.count >= this.capacity) {
      throw new Error(`ColliderSet full at ${this.capacity}; raise the capacity in MapLoader.`);
    }
    const i = this.count++;
    const c3 = i * 3;
    const b9 = i * 9;

    this.center[c3] = position.x;
    this.center[c3 + 1] = position.y;
    this.center[c3 + 2] = position.z;
    const hx = size.x * 0.5;
    const hy = size.y * 0.5;
    const hz = size.z * 0.5;
    this.half[c3] = hx;
    this.half[c3 + 1] = hy;
    this.half[c3 + 2] = hz;

    const aligned = rotationY === 0 && rotationX === 0 && rotationZ === 0;
    this.axisAligned[i] = aligned ? 1 : 0;
    this.material[i] = materialIndex(material);
    this.seeThrough[i] = seeThrough ? 1 : 0;

    writeBasis(rotationY, rotationX, rotationZ, this.basis, b9);
    const x0 = this.basis[b9] ?? 0;
    const x1 = this.basis[b9 + 1] ?? 0;
    const x2 = this.basis[b9 + 2] ?? 0;
    const y0 = this.basis[b9 + 3] ?? 0;
    const y1 = this.basis[b9 + 4] ?? 0;
    const y2 = this.basis[b9 + 5] ?? 0;
    const z0 = this.basis[b9 + 6] ?? 0;
    const z1 = this.basis[b9 + 7] ?? 0;
    const z2 = this.basis[b9 + 8] ?? 0;

    // World AABB: project the half extents onto each world axis.
    const ex = Math.abs(x0) * hx + Math.abs(y0) * hy + Math.abs(z0) * hz;
    const ey = Math.abs(x1) * hx + Math.abs(y1) * hy + Math.abs(z1) * hz;
    const ez = Math.abs(x2) * hx + Math.abs(y2) * hy + Math.abs(z2) * hz;
    const a6 = i * 6;
    this.aabb[a6] = position.x - ex;
    this.aabb[a6 + 1] = position.y - ey;
    this.aabb[a6 + 2] = position.z - ez;
    this.aabb[a6 + 3] = position.x + ex;
    this.aabb[a6 + 4] = position.y + ey;
    this.aabb[a6 + 5] = position.z + ez;

    return i;
  }

  /** Append a ladder. Same rotation convention as `add`. */
  addClimbZone(
    position: Vec3Lit,
    size: Vec3Lit,
    rotationY: number,
    rotationX: number,
    rotationZ: number,
  ): number {
    const i = this.climbCount;
    if (i * 3 + 3 > this.climbCenter.length) throw new Error('ColliderSet has no room for another climb zone.');
    this.climbCount = i + 1;
    this.climbCenter[i * 3] = position.x;
    this.climbCenter[i * 3 + 1] = position.y;
    this.climbCenter[i * 3 + 2] = position.z;
    this.climbHalf[i * 3] = size.x * 0.5;
    this.climbHalf[i * 3 + 1] = size.y * 0.5;
    this.climbHalf[i * 3 + 2] = size.z * 0.5;
    writeBasis(rotationY, rotationX, rotationZ, this.climbBasis, i * 9);
    return i;
  }

  /**
   * The ladder a capsule is in, or -1. The capsule is three points down its axis (a hand's
   * reach above the feet, the middle, the head) tested against each ladder grown by `margin`
   * on its two horizontal axes, so touching the rungs counts and not only standing inside them.
   * `margin` is the capsule's radius plus a little: a ladder is thinner than a player.
   */
  climbZoneAt(x: number, y: number, z: number, height: number, margin: number): number {
    for (let i = 0; i < this.climbCount; i++) {
      for (let k = 0; k < 3; k++) {
        const py = y + 0.25 + (height - 0.35) * 0.5 * k;
        if (this.pointInClimbZone(i, x, py, z, margin)) return i;
      }
    }
    return -1;
  }

  /**
   * The ladder's own facing: the horizontal part of its thin axis, normalised.
   *
   * Which axis is the thin one is read from the extents rather than assumed. It used to be
   * taken as local z, which is true of a ladder the studio happens to have modelled across
   * x -- and false of one modelled across z. Crownstone has both: of its six climb zones,
   * the two named `HB_halftimbered_house_19` are 0.32 thick on **x** and 0.95 wide on z, and
   * for those two this answered the ladder's side. `facingLadder` then asked the player to
   * look along the rungs instead of into them, so those two could not be taken hold of from
   * any angle a player would stand at. Two of six, which is what was reported.
   *
   * A zone whose thinnest axis is vertical has no horizontal face to offer; the next
   * thinnest is used, because a normal of length zero would make `facingLadder` meaningless
   * rather than strict.
   */
  climbNormal(i: number, out: { x: number; z: number }): void {
    const b = i * 9;
    const h = i * 3;
    const order = [0, 1, 2].sort((p, q) => (this.climbHalf[h + p] ?? 0) - (this.climbHalf[h + q] ?? 0));
    for (const axis of order) {
      const nx = this.climbBasis[b + axis * 3] ?? 0;
      const nz = this.climbBasis[b + axis * 3 + 2] ?? 0;
      const len = Math.hypot(nx, nz);
      if (len < 1e-4) continue;
      out.x = nx / len;
      out.z = nz / len;
      return;
    }
    // Every axis points straight up or down, which no box does. Answer something unit-length.
    out.x = 0;
    out.z = 1;
  }

  /** The lowest world y the ladder reaches, the mirror of `climbTop`. */
  climbBottom(i: number): number {
    const b = i * 9;
    const h = i * 3;
    const ey =
      Math.abs(this.climbBasis[b + 1] ?? 0) * (this.climbHalf[h] ?? 0) +
      Math.abs(this.climbBasis[b + 4] ?? 0) * (this.climbHalf[h + 1] ?? 0) +
      Math.abs(this.climbBasis[b + 7] ?? 0) * (this.climbHalf[h + 2] ?? 0);
    return (this.climbCenter[i * 3 + 1] ?? 0) - ey;
  }

  /** Half the ladder's thickness, across the face `climbNormal` names: how far its skin is. */
  climbFaceReach(i: number): number {
    const b = i * 9;
    const h = i * 3;
    const order = [0, 1, 2].sort((p, q) => (this.climbHalf[h + p] ?? 0) - (this.climbHalf[h + q] ?? 0));
    for (const axis of order) {
      const nx = this.climbBasis[b + axis * 3] ?? 0;
      const nz = this.climbBasis[b + axis * 3 + 2] ?? 0;
      if (Math.hypot(nx, nz) >= 1e-4) return this.climbHalf[h + axis] ?? 0;
    }
    return 0;
  }

  /**
   * The one place a climb of this ladder starts from, written into `out`.
   *
   * `y` is the height the body is at and `fx`/`fz` the face it stands on, a unit vector; the
   * answer is that height carried onto the ladder's own line and held `standoff` out along
   * the face. The height is clamped to the ladder, so every press made from the floor gives
   * the identical point -- the player always begins a climb in the same spot, never behind
   * the ladder and never beside it (the human, 2026-12-14) -- while a press made from the
   * landing at the top gives the top of the rungs, to climb down from.
   */
  climbMount(
    i: number,
    y: number,
    fx: number,
    fz: number,
    standoff: number,
    out: { x: number; y: number; z: number },
  ): void {
    this.climbAxis(i, out);
    const ax = out.x;
    const ay = out.y;
    const az = out.z;
    const cx = this.climbCenter[i * 3] ?? 0;
    const cy = this.climbCenter[i * 3 + 1] ?? 0;
    const cz = this.climbCenter[i * 3 + 2] ?? 0;
    const low = (this.climbBottom(i) - cy) / ay;
    const high = (this.climbTop(i) - cy) / ay;
    const rise = Math.min(high, Math.max(low, (y - cy) / ay));
    out.x = cx + ax * rise + fx * standoff;
    out.y = cy + ay * rise;
    out.z = cz + az * rise + fz * standoff;
  }

  /**
   * The direction the rungs run, in world space, pointing up them.
   *
   * Every ladder on map 1 leans 18.7 degrees, so over a 3.3 m rise its top stands about
   * 1.15 m horizontally from its foot. A climb that only moved the body up left it that far
   * off the rungs by the top, in the air beside the building.
   *
   * It is the longest local axis, which is the one a ladder is built along, and it is handed
   * back pointing upwards whichever way the author's box was turned. A zone whose longest
   * axis lies flat has no up to offer, so world up is the answer and the climb is vertical,
   * which is what it always was.
   */
  climbAxis(i: number, out: { x: number; y: number; z: number }): void {
    const h = i * 3;
    let axis = 0;
    for (let a = 1; a < 3; a++) {
      if ((this.climbHalf[h + a] ?? 0) > (this.climbHalf[h + axis] ?? 0)) axis = a;
    }
    const b = i * 9 + axis * 3;
    const y = this.climbBasis[b + 1] ?? 0;
    if (Math.abs(y) < 0.2) {
      out.x = 0;
      out.y = 1;
      out.z = 0;
      return;
    }
    const sign = y < 0 ? -1 : 1;
    out.x = (this.climbBasis[b] ?? 0) * sign;
    out.y = y * sign;
    out.z = (this.climbBasis[b + 2] ?? 0) * sign;
  }

  /** The highest world y the ladder reaches. */
  climbTop(i: number): number {
    const b = i * 9;
    const h = i * 3;
    const ey =
      Math.abs(this.climbBasis[b + 1] ?? 0) * (this.climbHalf[h] ?? 0) +
      Math.abs(this.climbBasis[b + 4] ?? 0) * (this.climbHalf[h + 1] ?? 0) +
      Math.abs(this.climbBasis[b + 7] ?? 0) * (this.climbHalf[h + 2] ?? 0);
    return (this.climbCenter[i * 3 + 1] ?? 0) + ey;
  }

  private pointInClimbZone(i: number, x: number, y: number, z: number, margin: number): boolean {
    const c = i * 3;
    const b = i * 9;
    const dx = x - (this.climbCenter[c] ?? 0);
    const dy = y - (this.climbCenter[c + 1] ?? 0);
    const dz = z - (this.climbCenter[c + 2] ?? 0);
    const lx = dx * (this.climbBasis[b] ?? 0) + dy * (this.climbBasis[b + 1] ?? 0) + dz * (this.climbBasis[b + 2] ?? 0);
    const ly = dx * (this.climbBasis[b + 3] ?? 0) + dy * (this.climbBasis[b + 4] ?? 0) + dz * (this.climbBasis[b + 5] ?? 0);
    const lz = dx * (this.climbBasis[b + 6] ?? 0) + dy * (this.climbBasis[b + 7] ?? 0) + dz * (this.climbBasis[b + 8] ?? 0);
    return (
      Math.abs(lx) <= (this.climbHalf[c] ?? 0) + margin &&
      Math.abs(ly) <= (this.climbHalf[c + 1] ?? 0) &&
      Math.abs(lz) <= (this.climbHalf[c + 2] ?? 0) + margin
    );
  }

  // -- accessors (all read-only, all allocation free) ---------------------

  centerX(i: number): number {
    return this.center[i * 3] ?? 0;
  }
  centerY(i: number): number {
    return this.center[i * 3 + 1] ?? 0;
  }
  centerZ(i: number): number {
    return this.center[i * 3 + 2] ?? 0;
  }
  halfX(i: number): number {
    return this.half[i * 3] ?? 0;
  }
  halfY(i: number): number {
    return this.half[i * 3 + 1] ?? 0;
  }
  halfZ(i: number): number {
    return this.half[i * 3 + 2] ?? 0;
  }
  basisAt(i: number, k: number): number {
    return this.basis[i * 9 + k] ?? 0;
  }
  aabbAt(i: number, k: number): number {
    return this.aabb[i * 6 + k] ?? 0;
  }
  isAxisAligned(i: number): boolean {
    return this.axisAligned[i] === 1;
  }
  materialAt(i: number): number {
    return this.material[i] ?? 0;
  }
  //#endregion
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * Write a rotation basis (columns = local axes in world space) into `out` at `offset`.
 * Rotations compose as R = Rz * Rx * Ry, which is also the order the mesher uses, so
 * a brush's collider and its render mesh can never disagree.
 */
export function writeBasis(
  rotationY: number,
  rotationX: number,
  rotationZ: number,
  out: Float32Array | number[],
  offset = 0,
): void {
  const cy = simCos(rotationY);
  const sy = simSin(rotationY);
  const cx = simCos(rotationX);
  const sx = simSin(rotationX);
  const cz = simCos(rotationZ);
  const sz = simSin(rotationZ);

  out[offset] = cz * cy + sz * sx * sy;
  out[offset + 1] = sz * cx;
  out[offset + 2] = -cz * sy + sz * sx * cy;

  out[offset + 3] = -sz * cy + cz * sx * sy;
  out[offset + 4] = cz * cx;
  out[offset + 5] = sz * sy + cz * sx * cy;

  out[offset + 6] = cx * sy;
  out[offset + 7] = -sx;
  out[offset + 8] = cx * cy;
}
//#endregion
