// ========================================== IMPORTS =========================================== \\
//#region Imports
import { ColliderSet } from './ColliderSet';
import { capsuleBoxPenetration, makeContact, type Contact, type RayHit } from './Geometry';
import { Raycaster } from './Raycaster';
import { SpatialHash } from './SpatialHash';
import type { Box } from './maps/types';
import { simCos } from '../core/SimMath';
//#endregion
/**
 * The one collision scheme (brief S4.3): swept capsule against static oriented boxes,
 * de-penetrated along the contact normal, at most 4 resolution iterations per tick,
 * broadphased through the same 4 m spatial hash that serves gameplay raycasts.
 *
 * "Swept" is implemented by substepping: a move is split so the capsule never advances
 * more than 40% of its radius before being resolved, which makes tunnelling impossible
 * at any speed the game can produce, without needing a closed-form capsule-vs-OBB
 * time-of-impact.
 *
 * Every entry point here is allocation free.
 */

// =========================================== TYPES ============================================ \\
//#region Types
export interface MoveOutput {
  x: number;
  y: number;
  z: number;
  contactCount: number;
  /** 3 floats per contact. */
  readonly normals: Float32Array;
  /** 3 floats per contact: the point on the box surface. */
  readonly points: Float32Array;
  grounded: boolean;
  groundNx: number;
  groundNy: number;
  groundNz: number;
  groundIndex: number;
  hitCeiling: boolean;
  hitWall: boolean;
  /** Deepest penetration resolved during the move. Diagnostics. */
  maxDepth: number;
  /** Total resolution iterations spent. Diagnostics. */
  iterations: number;
}

export interface GroundProbe {
  /** How far the capsule must drop to rest on the surface, metres. */
  distance: number;
  nx: number;
  ny: number;
  nz: number;
  index: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const MAX_CONTACTS = 8;
const MAX_SUBSTEPS = 16;
const RESOLUTION_ITERATIONS = 4;
const CANDIDATE_CAP = 512;
const SUBSTEP_FRACTION = 0.4;
//#endregion

// ==================================== CLASS CollisionWorld ==================================== \\
//#region Class CollisionWorld
export class CollisionWorld {
  // ========================================== STATIC ========================================== \\
  //#region Static
  /**
   * A second view over collider geometry that has **already been built** (M11, S4.19).
   *
   * S4.19 requires the static spatial hash to be baked once at server boot and shared
   * read-only across instances, because baking on demand would put bake time straight into
   * the transition the players are supposed to experience as seamless.
   *
   * Only two things in this class are written after construction, and both are per-caller
   * scratch rather than world state: the `candidates`/`contact`/`best` buffers, which live
   * entirely inside a single query, and `broadphaseTests`/`narrowphaseTests`, which the debug
   * overlay resets each tick. So the *geometry* — the collider set, the hash and the
   * raycaster over them — is genuinely immutable and shareable, and the scratch is not.
   *
   * This factory is what draws that line: two instances get two `CollisionWorld`s with two
   * sets of scratch over **one** set of geometry. Handing the same object to both would work
   * today only because the master loop steps instances sequentially, and would become an
   * unreproducible desync the moment anything about that changed.
   */
  static sharing(colliders: ColliderSet, hash: SpatialHash): CollisionWorld {
    return new CollisionWorld(colliders, hash);
  }
  //#endregion

  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly colliders: ColliderSet;
  readonly hash: SpatialHash;

  /** cos of the steepest walkable slope. Set from MovementConfig at load. */
  private minGroundY = simCos((46 * Math.PI) / 180);
  private skin = 0.005;

  private readonly candidates = new Int32Array(CANDIDATE_CAP);
  /** True only inside `moveProjectile`: see-through boxes are skipped. */
  private projectileMode = false;
  private readonly contact = makeContact();
  private readonly best = makeContact();

  /** Shares this world's collider set and hash — one structure, one scheme (S4.3). */
  readonly raycaster: Raycaster;

  /** Diagnostics for the debug overlay; reset by the caller each tick. */
  broadphaseTests = 0;
  narrowphaseTests = 0;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  /**
   * Build the hash from `bounds`, or adopt one that has already been built.
   *
   * The second form is what `CollisionWorld.sharing` uses; prefer that named factory at call
   * sites, because "a `SpatialHash` where a `Box` normally goes" reads as a mistake.
   */
  constructor(colliders: ColliderSet, bounds: Box | SpatialHash, cellSize = 4) {
    this.colliders = colliders;
    if (bounds instanceof SpatialHash) {
      this.hash = bounds;
    } else {
      this.hash = new SpatialHash(cellSize);
      this.hash.build(colliders, bounds);
    }
    this.raycaster = new Raycaster(colliders, this.hash);
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  configure(maxSlopeDeg: number, skin: number): void {
    this.minGroundY = simCos((maxSlopeDeg * Math.PI) / 180);
    this.skin = skin;
  }

  get groundNormalMin(): number {
    return this.minGroundY;
  }

  // -- capsule movement ---------------------------------------------------

  /**
   * Move a capsule standing on `y` (feet) by (dx,dy,dz), resolving collisions.
   * The result position is written into `out.x/y/z`.
   */
  moveCapsule(
    x: number,
    y: number,
    z: number,
    dx: number,
    dy: number,
    dz: number,
    radius: number,
    height: number,
    out: MoveOutput,
  ): void {
    out.x = x;
    out.y = y;
    out.z = z;
    out.contactCount = 0;
    out.grounded = false;
    out.groundIndex = -1;
    out.groundNx = 0;
    out.groundNy = 0;
    out.groundNz = 0;
    out.hitCeiling = false;
    out.hitWall = false;
    out.maxDepth = 0;
    out.iterations = 0;

    const len = Math.hypot(dx, dy, dz);
    let steps = 1;
    if (len > 0) {
      steps = Math.ceil(len / Math.max(radius * SUBSTEP_FRACTION, 1e-4));
      if (steps < 1) steps = 1;
      if (steps > MAX_SUBSTEPS) steps = MAX_SUBSTEPS;
    }
    const inv = 1 / steps;
    const sx = dx * inv;
    const sy = dy * inv;
    const sz = dz * inv;

    for (let s = 0; s < steps; s++) {
      out.x += sx;
      out.y += sy;
      out.z += sz;
      this.resolve(out, radius, height);
    }
  }

  /**
   * `moveCapsule` for a thrown object: the same sweep, except that boxes only a walker feels
   * (windows) are not in the way. A grenade lobbed through a window is the point.
   */
  moveProjectile(
    x: number,
    y: number,
    z: number,
    dx: number,
    dy: number,
    dz: number,
    radius: number,
    height: number,
    out: MoveOutput,
  ): void {
    this.projectileMode = true;
    try {
      this.moveCapsule(x, y, z, dx, dy, dz, radius, height, out);
    } finally {
      this.projectileMode = false;
    }
  }

  /** De-penetrate in place, e.g. after a stance change grew the capsule. */
  resolveAt(x: number, y: number, z: number, radius: number, height: number, out: MoveOutput): void {
    out.x = x;
    out.y = y;
    out.z = z;
    out.contactCount = 0;
    out.grounded = false;
    out.groundIndex = -1;
    out.hitCeiling = false;
    out.hitWall = false;
    out.maxDepth = 0;
    out.iterations = 0;
    this.resolve(out, radius, height);
  }

  /** True when the capsule at this position intersects anything. */
  overlapCapsule(x: number, y: number, z: number, radius: number, height: number): boolean {
    const ax = x;
    const ay = y + radius;
    const az = z;
    const bx = x;
    const by = y + height - radius;
    const bz = z;

    const n = this.gatherCandidates(x, y, z, radius, height);
    for (let k = 0; k < n; k++) {
      const idx = this.candidates[k] ?? -1;
      if (idx < 0) continue;
      this.narrowphaseTests++;
      if (capsuleBoxPenetration(this.colliders, idx, ax, ay, az, bx, by, bz, radius, this.contact)) {
        if (this.contact.depth > this.skin) return true;
      }
    }
    return false;
  }

  /**
   * Look for walkable ground beneath the capsule, up to `maxDrop` metres.
   * Steps the capsule down in fixed increments and refines with the contact depth,
   * so it respects the capsule's shape rather than approximating with rays.
   */
  probeGround(
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
    maxDrop: number,
    out: GroundProbe,
  ): boolean {
    const step = 0.04;
    for (let d = step; d <= maxDrop + 1e-4; d += step) {
      const testY = y - d;
      if (!this.deepestWalkableContact(x, testY, z, radius, height)) continue;
      const ny = this.best.ny;
      // Lift the capsule back out along the vertical so it just kisses the surface.
      const lift = this.best.depth / Math.max(ny, 0.25);
      out.distance = Math.max(0, d - lift);
      out.nx = this.best.nx;
      out.ny = ny;
      out.nz = this.best.nz;
      out.index = this.best.index;
      return true;
    }
    return false;
  }

  // -- raycast ------------------------------------------------------------

  /**
   * Gameplay raycast against the spatial hash. `dx,dy,dz` must be normalised.
   * Delegates to Raycaster, which walks the same grid this class broadphases against.
   */
  raycast(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxDist: number,
    out: RayHit,
  ): boolean {
    return this.raycaster.cast(ox, oy, oz, dx, dy, dz, maxDist, out);
  }

  /** Convenience: is there clear line of sight between two points? */
  segmentClear(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    out: RayHit,
  ): boolean {
    return this.raycaster.segmentClear(ax, ay, az, bx, by, bz, out);
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  // -- internals ----------------------------------------------------------

  /**
   * The colliders worth a narrowphase test at this pose, by cell and then by box (2026-12-20).
   *
   * `SpatialHash.queryAabb` answers in **cells**: it returns every collider registered in any
   * cell the query box touches, and a wall long enough to be registered in forty of them is a
   * candidate whenever the capsule stands in any one. Nothing between that and
   * `capsuleBoxPenetration`, which transforms the capsule into the box's frame -- eighteen
   * multiplies and twelve adds for a turned box -- and only then asks whether the two are
   * anywhere near each other.
   *
   * Measured over 18,000 ticks of a ten-bot TDM on Crownstone: **8.6 candidates a call, of
   * which 0.7 were really in reach**. Of 886,423 narrowphase tests, 94.8% ended at that
   * function's own cheap reject, having paid for the transform to get there.
   *
   * So the box test moved out in front of the transform, where it costs six comparisons against
   * the world AABB the collider set already keeps. It drops **91.7%** of what the hash hands
   * back, and a ten-bot match spends 11% less time in the simulation.
   *
   * **It can only drop what the narrowphase would reject anyway.** The query box is the capsule
   * grown by `skin + 0.01` on every side, and `aabb` bounds the oriented box from outside, so
   * anything this rejects has a world AABB disjoint from a box that contains the capsule --
   * which is strictly weaker than the local-frame test it saves. `hashRun` reports fingerprint
   * b6ff1948 with and without it.
   *
   * The `seeThrough` pass for thrown objects folded into the same loop rather than keeping its
   * own; a thrown object goes through a window, which a walker does not.
   */
  private gatherCandidates(
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
  ): number {
    const pad = radius + this.skin + 0.01;
    this.hash.beginQuery();
    this.broadphaseTests++;
    const n = this.queryCandidates(x, y, z, pad, height);

    const minX = x - pad;
    const maxX = x + pad;
    const minY = y - this.skin - 0.01;
    const maxY = y + height + this.skin + 0.01;
    const minZ = z - pad;
    const maxZ = z + pad;
    const set = this.colliders;
    const projectiles = this.projectileMode;

    let kept = 0;
    for (let k = 0; k < n; k++) {
      const idx = this.candidates[k] ?? -1;
      if (idx < 0) continue;
      if (projectiles && set.seeThrough[idx] === 1) continue;
      // Read straight out of `aabb` rather than through `aabbAt`: this is the one loop in the
      // collision path that runs over every candidate of every pose, and the six reads are the
      // whole of it.
      const a6 = idx * 6;
      if ((set.aabb[a6] ?? 0) > maxX || (set.aabb[a6 + 3] ?? 0) < minX) continue;
      if ((set.aabb[a6 + 1] ?? 0) > maxY || (set.aabb[a6 + 4] ?? 0) < minY) continue;
      if ((set.aabb[a6 + 2] ?? 0) > maxZ || (set.aabb[a6 + 5] ?? 0) < minZ) continue;
      this.candidates[kept++] = idx;
    }
    return kept;
  }

  private queryCandidates(x: number, y: number, z: number, pad: number, height: number): number {
    return this.hash.queryAabb(
      x - pad,
      y - this.skin - 0.01,
      z - pad,
      x + pad,
      y + height + this.skin + 0.01,
      z + pad,
      this.candidates,
    );
  }

  /** Deepest contact of any kind at this pose. Result lands in `this.best`. */
  private deepestContact(
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
  ): boolean {
    const ax = x;
    const ay = y + radius;
    const bx = x;
    const by = y + height - radius;

    const n = this.gatherCandidates(x, y, z, radius, height);
    let bestDepth = 0;
    let any = false;
    for (let k = 0; k < n; k++) {
      const idx = this.candidates[k] ?? -1;
      if (idx < 0) continue;
      this.narrowphaseTests++;
      if (!capsuleBoxPenetration(this.colliders, idx, ax, ay, z, bx, by, z, radius, this.contact)) {
        continue;
      }
      if (this.contact.depth > bestDepth) {
        bestDepth = this.contact.depth;
        copyContact(this.contact, this.best);
        any = true;
      }
    }
    return any;
  }

  /** Deepest contact whose normal is walkable. Result lands in `this.best`. */
  private deepestWalkableContact(
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
  ): boolean {
    const ax = x;
    const ay = y + radius;
    const bx = x;
    const by = y + height - radius;

    const n = this.gatherCandidates(x, y, z, radius, height);
    let bestDepth = 0;
    let any = false;
    for (let k = 0; k < n; k++) {
      const idx = this.candidates[k] ?? -1;
      if (idx < 0) continue;
      this.narrowphaseTests++;
      if (!capsuleBoxPenetration(this.colliders, idx, ax, ay, z, bx, by, z, radius, this.contact)) {
        continue;
      }
      if (this.contact.ny < this.minGroundY) continue;
      if (this.contact.depth > bestDepth) {
        bestDepth = this.contact.depth;
        copyContact(this.contact, this.best);
        any = true;
      }
    }
    return any;
  }

  /**
   * De-penetrate along contact normals. At most RESOLUTION_ITERATIONS passes; each
   * pass fully resolves the single deepest contact, which converges on corners in two
   * or three passes and cannot fight itself the way a simultaneous push can.
   */
  private resolve(out: MoveOutput, radius: number, height: number): void {
    for (let iter = 0; iter < RESOLUTION_ITERATIONS; iter++) {
      out.iterations++;
      if (!this.deepestContact(out.x, out.y, out.z, radius, height)) break;
      const c = this.best;
      if (c.depth > out.maxDepth) out.maxDepth = c.depth;

      const push = c.depth + this.skin;
      out.x += c.nx * push;
      out.y += c.ny * push;
      out.z += c.nz * push;

      this.recordContact(out, c);

      if (c.ny >= this.minGroundY) {
        if (!out.grounded || c.ny > out.groundNy) {
          out.grounded = true;
          out.groundNx = c.nx;
          out.groundNy = c.ny;
          out.groundNz = c.nz;
          out.groundIndex = c.index;
        }
      } else if (c.ny < -0.5) {
        out.hitCeiling = true;
      } else {
        out.hitWall = true;
      }
    }
  }

  private recordContact(out: MoveOutput, c: Contact): void {
    // Fold near-parallel normals together so a flat floor built from four brushes
    // does not fill the contact list with copies of (0,1,0).
    for (let i = 0; i < out.contactCount; i++) {
      const i3 = i * 3;
      const dot =
        (out.normals[i3] ?? 0) * c.nx + (out.normals[i3 + 1] ?? 0) * c.ny + (out.normals[i3 + 2] ?? 0) * c.nz;
      if (dot > 0.995) return;
    }
    if (out.contactCount >= MAX_CONTACTS) return;
    const i3 = out.contactCount * 3;
    out.normals[i3] = c.nx;
    out.normals[i3 + 1] = c.ny;
    out.normals[i3 + 2] = c.nz;
    out.points[i3] = c.px;
    out.points[i3 + 1] = c.py;
    out.points[i3 + 2] = c.pz;
    out.contactCount++;
  }
  //#endregion
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
export function makeMoveOutput(): MoveOutput {
  return {
    x: 0,
    y: 0,
    z: 0,
    contactCount: 0,
    normals: new Float32Array(MAX_CONTACTS * 3),
    points: new Float32Array(MAX_CONTACTS * 3),
    grounded: false,
    groundNx: 0,
    groundNy: 0,
    groundNz: 0,
    groundIndex: -1,
    hitCeiling: false,
    hitWall: false,
    maxDepth: 0,
    iterations: 0,
  };
}

/**
 * The floor's height under `(x, z)`, or 0 where there is none.
 *
 * Cast straight down from `fromY` for `reach` metres, through the same spatial-hash raycaster
 * gameplay uses (S4.3) — never `THREE.Raycaster`. A miss means the point is over a hole in the
 * map, and sitting on y = 0 is the least surprising answer available.
 *
 * **The start height and the reach are the caller's, not this function's** (BACKLOG #26). Two
 * streaks asked this question with their own copy of these two lines and different numbers: a
 * care package probes from above its own drop height, because that is where the crate comes
 * from, and a mortar burst probes from a flat 40 m, because that is above anything a shell is
 * fired over. Those are two facts rather than one badly agreed fact, so they stay at the call
 * sites and what is shared is the cast and the arithmetic on its result.
 *
 * `hit` is the caller's too, for the reason every raycast in this file takes one: the mortar
 * asks once per shell on the sim path and reads a module scratch, the package asks once at
 * activation and can afford a fresh one.
 */
export function groundUnder(
  world: CollisionWorld,
  x: number,
  z: number,
  fromY: number,
  reach: number,
  hit: RayHit,
): number {
  if (!world.raycast(x, fromY, z, 0, -1, 0, reach, hit)) return 0;
  return fromY - hit.t;
}

export function makeGroundProbe(): GroundProbe {
  return { distance: 0, nx: 0, ny: 1, nz: 0, index: -1 };
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function copyContact(src: Contact, dst: Contact): void {
  dst.depth = src.depth;
  dst.nx = src.nx;
  dst.ny = src.ny;
  dst.nz = src.nz;
  dst.px = src.px;
  dst.py = src.py;
  dst.pz = src.pz;
  dst.index = src.index;
}
//#endregion
