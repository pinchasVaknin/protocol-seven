// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { CoverPoint, PropDef, PropShapeId, Vec3Lit } from './types';
import { writeBasis } from '../ColliderSet';
import { simCos, simSin } from '../../core/SimMath';
//#endregion
/**
 * Deriving `coverPoints` from prop placements (brief S6.5).
 *
 * M3 built this inside `greybox.ts` and PLAN.md told M4 to copy the pattern rather than
 * hand-listing positions that rot the first time a crate moves. Copying it would have been
 * two divergent copies, so it lives here instead and both maps call it — the profile table
 * is a property of the *shape*, not of the map that places it.
 *
 * Each shape declares how deep it is and which of its local faces are worth standing
 * behind, and the generator emits a standing spot on each of those faces, facing back
 * through the object. A 1 m cube is cover from every side; a barrier is 2 m wide and 0.4 m
 * deep, so only its broad faces are; a container is a wall and only its long faces are.
 *
 * Whether a generated point is actually standable is not decided here — the navmesh bake
 * answers that, and `ai/Cover.ts` discards any point the grid says is unreachable and
 * counts it in `navStats.coverRejected`. A non-zero count on a new map is a data bug worth
 * looking at.
 */

// =========================================== TYPES ============================================ \\
//#region Types
interface CoverProfile {
  /** Half-depth along each offered face direction, metres. */
  readonly halfDepth: number;
  readonly height: CoverPoint['height'];
  /** Local face normals to place cover behind. */
  readonly faces: readonly Readonly<{ x: number; z: number }>[];
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const FOUR_SIDES = [
  { x: 0, z: -1 },
  { x: 0, z: 1 },
  { x: -1, z: 0 },
  { x: 1, z: 0 },
] as const;

const BROAD_FACES = [
  { x: 0, z: -1 },
  { x: 0, z: 1 },
] as const;

/** The pair across from BROAD_FACES, for a wall whose long side runs along Z. */
const SIDE_FACES = [
  { x: -1, z: 0 },
  { x: 1, z: 0 },
] as const;

/**
 * Profiles for the whole prop catalogue.
 *
 * `crate`, `crateTall`, `pillar` and `barrier` are M3's numbers unchanged, so the grey-box
 * room derives exactly the cover it derived before. `lightBox` is wall trim four metres up
 * and is deliberately absent.
 */
const COVER_PROFILES: Partial<Record<PropShapeId, CoverProfile>> = {
  crate: { halfDepth: 0.5, height: 'low', faces: FOUR_SIDES },
  crateTall: { halfDepth: 0.55, height: 'high', faces: FOUR_SIDES },
  pillar: { halfDepth: 0.35, height: 'high', faces: FOUR_SIDES },
  barrier: { halfDepth: 0.2, height: 'low', faces: BROAD_FACES },

  // M4. A container's short ends are a 2.5 m face at the end of a 6 m wall and nobody
  // fights from there, so it offers its broad sides only.
  container: { halfDepth: 1.25, height: 'high', faces: BROAD_FACES },
  machine: { halfDepth: 0.7, height: 'high', faces: FOUR_SIDES },
  /**
   * 0.75, not the 0.55 M4 shipped. **This was a real bug, found by the M8 rejection count.**
   *
   * The shape is a *pair* of drums at x = +/-0.42, each 0.62 wide, so its half-extent across
   * that axis is 0.73 m and not 0.31. At 0.55 the derived point sat 1.17 m from the centre,
   * which leaves 0.44 m of clearance against a 0.35 m capsule radius — and the navmesh, which
   * asks the collision world rather than the profile table, correctly refused it. Dunes threw
   * four such points and Foundry had been quietly throwing two since M4.
   */
  barrels: { halfDepth: 0.75, height: 'low', faces: FOUR_SIDES },
  girder: { halfDepth: 0.21, height: 'high', faces: FOUR_SIDES },
  ladle: { halfDepth: 1.3, height: 'high', faces: FOUR_SIDES },
  spool: { halfDepth: 0.65, height: 'low', faces: FOUR_SIDES },

  // M8. `palm` is deliberately absent: its trunk is 0.42 m against a 0.7 m capsule, so
  // "behind a palm" is not a place a body fits, and offering it as cover would have bots
  // standing in the open believing they were hidden. `lightMast` is absent for the same
  // reason. Concealment and cover are different things and only one of them is in here.
  containerBlue: { halfDepth: 1.25, height: 'high', faces: BROAD_FACES },
  stall: { halfDepth: 0.45, height: 'low', faces: BROAD_FACES },
  well: { halfDepth: 1.3, height: 'low', faces: FOUR_SIDES },
  sandbags: { halfDepth: 0.4, height: 'low', faces: BROAD_FACES },
  // 0.8 is the half-extent of the *long* axis (1.6 m), so all four faces clear the box.
  // Deriving four faces from one depth means the depth has to be the larger of the two.
  pallets: { halfDepth: 0.8, height: 'low', faces: FOUR_SIDES },
  forklift: { halfDepth: 1.2, height: 'high', faces: BROAD_FACES },
};

/** How far clear of the object's face a bot stands. Capsule radius plus breathing room. */
const COVER_STANDOFF = 0.62;
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * One cover point beside an object, facing back through it.
 *
 * Exported because a map's brush-built cover — an angled barricade, a catwalk railing — has
 * no prop placement to derive from and has to be emitted by hand. `y` is the height the
 * point sits at, which matters from M4: Foundry authors railing cover four metres above
 * floor cover in the same place in plan, and `ai/Cover.ts` resolves the two by height.
 */
export function emitCoverPoint(
  out: CoverPoint[],
  cx: number,
  cz: number,
  yaw: number,
  faceX: number,
  faceZ: number,
  depth: number,
  height: CoverPoint['height'],
  y = 0,
): void {
  const c = simCos(yaw);
  const s = simSin(yaw);
  // Local face normal into world space, same yaw convention the prop mesher uses.
  const wx = faceX * c + faceZ * s;
  const wz = -faceX * s + faceZ * c;
  const reach = depth + COVER_STANDOFF;
  out.push({
    position: { x: cx + wx * reach, y, z: cz + wz * reach },
    // The cover protects from the far side of the object, which is back through it.
    facingYaw: Math.atan2(-wx, -wz),
    height,
  });
}

/** Cover derived from every placement whose shape has a profile. */
export function deriveCoverPoints(placements: readonly PropDef[]): CoverPoint[] {
  const out: CoverPoint[] = [];
  for (const p of placements) {
    const profile = COVER_PROFILES[p.shape];
    if (profile === undefined) continue;
    for (const face of profile.faces) {
      emitCoverPoint(
        out,
        p.position.x,
        p.position.z,
        p.rotationY,
        face.x,
        face.z,
        profile.halfDepth,
        profile.height,
        p.position.y,
      );
    }
  }
  return out;
}
// -- cover from a studio map's hitboxes (2026-12-12) ------------------------

/**
 * The shortest rise worth crouching behind, metres.
 *
 * Crouch is 1.1 m and a crouched eye sits near 1.0, so this is not the crouch height: it is
 * the lowest box a body still gets something out of. Below it the eyes are over the edge and
 * the bot is standing in the open believing otherwise, which is the mistake `palm` above
 * records.
 */
const BOX_MIN_RISE = 0.8;

/** At or above this a standing body is covered, so the slot is worth more to a bot. */
const BOX_HIGH_RISE = 1.4;

/**
 * A face narrower than a body is concealment, not cover.
 *
 * `capsuleRadius` is 0.35, so a body is 0.70 m across. Same judgement the profile table makes
 * by leaving the palm and the light mast out.
 */
const BOX_MIN_WIDTH = 0.7;

/** cos 15deg. Past that lean a box's faces stop pointing at floor a body can stand on. */
const BOX_MAX_LEAN = 0.966;

/** How far two derived points keep apart, and the height window, both from `ai/Cover.ts`. */
const BOX_SPACING = 1.2;
const BOX_HEIGHT_WINDOW = 1.6;

/** One horizontal side this many times the other makes the box a wall, with two useful faces. */
const BOX_THIN_RATIO = 3;

/** A hitbox box in game space, which is the shape the map importer already builds. */
export interface CoverBoxLit {
  readonly position: Vec3Lit;
  readonly size: Vec3Lit;
  readonly rotationY: number;
  readonly rotationX?: number;
  readonly rotationZ?: number;
}

/** Whether `p` is far enough from everything already emitted to be its own slot. */
function clearOfEmitted(out: readonly CoverPoint[], p: CoverPoint): boolean {
  for (const q of out) {
    if (Math.abs(q.position.y - p.position.y) > BOX_HEIGHT_WINDOW) continue;
    if (Math.hypot(q.position.x - p.position.x, q.position.z - p.position.z) < BOX_SPACING) return false;
  }
  return true;
}

/**
 * Cover derived from the boxes a studio author tagged `cover` (S6.5, map 1).
 *
 * A map built in the studio has no prop placements to read a profile from -- its scenery is
 * model files with no collision, and its cover is hitbox boxes. So the box itself has to say
 * what it offers: how high it stands, how wide its faces are, and which way it is turned.
 *
 * Three rules throw a box out, and each one throws out real boxes on map 1: it is too low to
 * crouch behind, one of its faces is narrower than a body, or it leans so far that the face
 * no longer points at standable floor. `size.y` is deliberately not the height test -- 79 of
 * map 1's cover boxes are turned on their side, where `size.y` is a horizontal measurement --
 * so the rise is read off the rotation basis, exactly as `ColliderSet.climbTop` reads it.
 *
 * Spacing is this function's own job. `CoverIndex` keeps derived slots `AUTHORED_SKIRT` apart
 * but pushes authored ones straight in, and it snaps each to a navmesh cell, so two points
 * half a metre apart on one wall would become two slots on the same cell. Whether a surviving
 * point is standable is still the navmesh's answer, counted in `navStats`.
 */
export function deriveBoxCover(boxes: readonly CoverBoxLit[]): CoverPoint[] {
  const out: CoverPoint[] = [];
  const basis: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  const scratch: CoverPoint[] = [];
  for (const box of boxes) {
    writeBasis(box.rotationY, box.rotationX ?? 0, box.rotationZ ?? 0, basis);
    if (Math.abs(basis[4] ?? 0) < BOX_MAX_LEAN) continue;
    const hx = box.size.x / 2;
    const hz = box.size.z / 2;
    // Columns are the local axes in world space, so row 1 is how much each contributes upward.
    const halfRise =
      Math.abs(basis[1] ?? 0) * hx + Math.abs(basis[4] ?? 0) * (box.size.y / 2) + Math.abs(basis[7] ?? 0) * hz;
    const rise = halfRise * 2;
    if (rise < BOX_MIN_RISE) continue;
    const height: CoverPoint['height'] = rise >= BOX_HIGH_RISE ? 'high' : 'low';
    const long = Math.max(box.size.x, box.size.z);
    const short = Math.min(box.size.x, box.size.z);
    // A wall is fought from its long sides, so offer the faces whose normal is the short axis.
    const faces =
      short > 0 && long / short >= BOX_THIN_RATIO ? (box.size.x >= box.size.z ? BROAD_FACES : SIDE_FACES) : FOUR_SIDES;
    for (const face of faces) {
      const across = face.x !== 0 ? box.size.z : box.size.x;
      if (across < BOX_MIN_WIDTH) continue;
      scratch.length = 0;
      emitCoverPoint(
        scratch,
        box.position.x,
        box.position.z,
        box.rotationY,
        face.x,
        face.z,
        face.x !== 0 ? hx : hz,
        height,
        box.position.y - halfRise,
      );
      const p = scratch[0];
      if (p !== undefined && clearOfEmitted(out, p)) out.push(p);
    }
  }
  return out;
}
//#endregion
