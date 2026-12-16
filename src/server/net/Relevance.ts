/**
 * Who each player is told about (anti-wallhack phase 1; design: docs/VISIBILITY.md).
 *
 * Every client used to be sent every body's position at 20 Hz, through any wall, and a modified
 * client drew them all. A body is now **relevant** to a viewer — sent as it is — only while the
 * viewer could plausibly see it; otherwise it goes out *dormant*, frozen where it was last
 * relevant, and the client hides it. These are the rules, as functions of two snapshot records
 * and the map's collision, so every one of them is a unit test rather than a playtest.
 *
 * Relevant when any holds:
 *
 * - **R1** the viewer itself, or a teammate (no teammates in free-for-all);
 * - **R2** within `NEAR_RADIUS_M`;
 * - **R3/R4** a clear line from the viewer's eye to one of five points on the body — head,
 *   chest, feet and both shoulders — tested from where both are now, from where either could be
 *   after `lookAheadSec` moving sideways at up to sprint speed, and from where their velocities
 *   take them; the head and the eye as if standing. So nobody rounds a corner, or stands up behind
 *   cover, faster than the data;
 *   A body the last look found hidden is asked round the corner only every other snapshot, and then
 *   one snapshot further out, so the warning is as early as it was (`snapshotSec`). The five direct
 *   lines and the velocity ones are cast every time;
 * - **R6** relevant at any time in the last `LINGER_MS`, which stops flicker at the edge of a
 *   doorway and covers a lost snapshot;
 * - **R9** it hurt the viewer within the last `LINGER_MS` (`RelevanceTracker.reveal`) — the
 *   hit-direction chevron needs the shooter's body, and gives away its bearing regardless.
 *
 * R8 (free cam sees everything) and `Unseen` (never relevant to anyone else) are decisions about
 * cheats and live with the caller, which knows who holds what; R7 (a dead spectator sees what its
 * team sees) is `RelevanceTracker.relevantToAny`.
 *
 * Bot perception's own primitive does the work — `CollisionWorld.segmentClear` against the static
 * map, measured at 0.47-0.63 µs a ray on the four maps.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { EFlag, type EntitySnapshot } from '../../shared/net/Snapshot';
import { DEFAULT_MOVEMENT_CONFIG } from '../../shared/player/MovementConfig';
import { makeRayHit, type RayHit } from '../../shared/world/Geometry';
import type { CollisionWorld } from '../../shared/world/CollisionWorld';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** What one evaluation needs to know about the world and the match. */
export interface RelevanceContext {
  readonly world: CollisionWorld;
  /** No teammates: every other body is an enemy. */
  readonly freeForAll: boolean;
  /** R4's horizon for this viewer, seconds: RTT/2 + interpolation delay + one snapshot. */
  readonly lookAheadSec: number;
  /**
   * One snapshot interval, seconds. Given, a hidden body's sideways rays are cast every other
   * snapshot and reach this much further; left out or zero, every ray is cast every time.
   */
  readonly snapshotSec?: number;
}

/**
 * Everything one pair's rays are cast from, derived once per `clearLine` call.
 *
 * A struct rather than the locals of a closure: `clearLine` used to build a `test` arrow per
 * call, and it runs per pair per snapshot — the one place in this file R7 actually bites. One
 * module-level instance is filled and read inside a single call, which is sound because nothing
 * reached from here calls back into relevance; `Relevance.test.ts` pins that two pairs tested one
 * after another, or interleaved, cannot see each other's values.
 */
interface RayProbe {
  /** Both bodies' velocity carried over the look-ahead, metres. */
  vdx: number;
  vdz: number;
  tdx: number;
  tdz: number;
  /** Whether the velocity look-ahead and the sideways reach are live at all. */
  moving: boolean;
  reaching: boolean;
  /** How far each end may reach across the line of sight, metres. */
  viewerReach: number;
  targetReach: number;
  /** The viewer's eye height, the target's own height, and its head point. */
  ey: number;
  h: number;
  headY: number;
  /** The unit perpendicular to the line of sight, on the ground plane. */
  px: number;
  pz: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** R2. No corner hides a body this close for long, and melee lives inside it. */
export const NEAR_RADIUS_M = 6;

/** R6. How long a body stays relevant after the last test that found it. */
export const LINGER_MS = 500;

/**
 * The longest look-ahead R4 uses, seconds. A link slow enough to ask for more is past the rewind
 * cap anyway, and an unbounded extrapolation would test a line from somewhere the player could
 * never have reached.
 */
export const MAX_LOOK_AHEAD_S = 0.4;

/** Below this much predicted travel, the look-ahead point is the same point: test it once. */
const STILL_M = 0.05;

/** The eye sits this far below the top of the capsule (1.80 standing → the sim's 1.65). */
const EYE_BELOW_TOP_M = 0.15;

/** Half the shoulders' width, metres, for the two side points. */
const SHOULDER_HALF_M = 0.25;

/**
 * How far a body may get in the look-ahead, per second, whatever its velocity says now — sprint
 * speed (part 3, measured). Extrapolating the current velocity misses the case that matters most:
 * a body standing still behind a corner that starts to move. The audit caught it as late wakes —
 * 0.65% of visible pairs, each a full draw delay short — so both ends are also tested displaced
 * sideways by this reach, which is what moving round a corner is, and a body faster than this
 * (tac-sprint, a slide) reaches as far as its own speed takes it.
 */
const REACH_SPEED = DEFAULT_MOVEMENT_CONFIG.sprintSpeed;

/**
 * The five points on a body: head, chest, feet and the two shoulders, as fractions of its height.
 * The head is measured on a **standing** body even when it crouches, and so is a viewer's eye — a
 * crouched player behind low cover can stand up faster than any snapshot can say so.
 */
const HEAD = 0;
const CHEST = 1;
const FEET = 2;
const POINT_HEIGHTS = [0.92, 0.6, 0.12, 0.72, 0.72] as const;
const POINT_SIDE = [0, 0, 0, 1, -1] as const;

/**
 * Every ray a pair may cost, in the order they are tried: `[eye side, body side, point, ahead]`.
 * Side is -1, 0 or +1 times the reach across the line of sight; `ahead` moves both ends along
 * their velocities instead. The five points now-to-now first, then the displaced ends on head,
 * chest and feet, then the velocity look-ahead. The feet are among the displaced points because
 * the audit found them first: 34 of 40 late wakes on FOUNDRY were a body that came into view
 * feet-first, under a catwalk or past the lip of a ledge, and with head and chest alone the reach
 * never saw them coming.
 */
const RAYS: ReadonlyArray<readonly [number, number, number, boolean]> = (() => {
  const out: Array<[number, number, number, boolean]> = [];
  for (let p = 0; p < POINT_HEIGHTS.length; p++) out.push([0, 0, p, false]);
  for (const eye of [0, 1, -1]) {
    for (const body of [0, 1, -1]) {
      if (eye === 0 && body === 0) continue;
      out.push([eye, body, HEAD, false], [eye, body, CHEST, false], [eye, body, FEET, false]);
    }
  }
  out.push([0, 0, HEAD, true], [0, 0, CHEST, true]);
  return out;
})();

/** Rays one pair can cost at most. */
export const MAX_RAYS_PER_PAIR = RAYS.length;

const ALWAYS = { relevant: true, ray: -1 } as const;
const NEVER = { relevant: false, ray: -1 } as const;

/** The one probe, filled per `clearLine` call. See `RayProbe`. */
const PROBE: RayProbe = {
  vdx: 0,
  vdz: 0,
  tdx: 0,
  tdz: 0,
  moving: false,
  reaching: false,
  viewerReach: 0,
  targetReach: 0,
  ey: 0,
  h: 0,
  headY: 0,
  px: 1,
  pz: 0,
};
//#endregion

// =================================== CLASS RelevanceTracker =================================== \\
//#region Class RelevanceTracker
/**
 * One viewer's memory of who it was told about: R6's linger, and the last clear ray per body.
 *
 * One per seat. Entity ids are reused across a match's life, so `forget` is called when a body
 * leaves; a stale linger on a reused id would show a new player for half a second for free.
 */
export class RelevanceTracker {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly until = new Map<number, number>();
  private readonly hints = new Map<number, number>();
  /** Bodies the last evaluation found no line to: the ones whose corner rays may wait a turn. */
  private readonly hidden = new Set<number>();
  /** Evaluations per body, counted from its id so that neighbours take turns on different snapshots. */
  private readonly turns = new Map<number, number>();
  private readonly hit = makeRayHit();
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /** Is `target` relevant to `viewer` at `nowMs`? Updates the linger and the ray hint. */
  relevant(nowMs: number, ctx: RelevanceContext, viewer: EntitySnapshot, target: EntitySnapshot): boolean {
    const id = target.entityId;
    const turn = (this.turns.get(id) ?? id) + 1;
    this.turns.set(id, turn);
    // A body that is new, or was seen last time, is always asked everything.
    const waits = (ctx.snapshotSec ?? 0) > 0 && this.hidden.has(id) && (turn & 1) === 1;
    const verdict = relevantNow(ctx, viewer, target, this.hints.get(id) ?? -1, this.hit, !waits);
    if (verdict.relevant) this.hidden.delete(id);
    else this.hidden.add(id);
    return this.settle(nowMs, id, verdict.relevant, verdict.ray);
  }

  /**
   * R7: relevant to any of `viewers` — the living teammates a dead spectator may be looking
   * through. The linger is the spectator's own; hints are not kept, because the line that was
   * clear belonged to whichever teammate found it.
   */
  relevantToAny(
    nowMs: number,
    ctx: RelevanceContext,
    viewers: readonly EntitySnapshot[],
    target: EntitySnapshot,
  ): boolean {
    let found = false;
    for (const viewer of viewers) {
      if (relevantNow(ctx, viewer, target, -1, this.hit).relevant) {
        found = true;
        break;
      }
    }
    return this.settle(nowMs, target.entityId, found, -1);
  }

  /**
   * R9: relevant from `nowMs` for the linger, whatever the rays say — `target` just hurt this
   * viewer, and the hit-direction chevron is about to point at it anyway.
   */
  reveal(entityId: number, nowMs: number): void {
    this.until.set(entityId, Math.max(this.until.get(entityId) ?? -Infinity, nowMs + LINGER_MS));
  }

  forget(entityId: number): void {
    this.until.delete(entityId);
    this.hints.delete(entityId);
    this.hidden.delete(entityId);
    this.turns.delete(entityId);
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private settle(nowMs: number, id: number, relevant: boolean, ray: number): boolean {
    if (relevant) {
      this.until.set(id, nowMs + LINGER_MS);
      if (ray >= 0) this.hints.set(id, ray);
      return true;
    }
    this.hints.delete(id);
    return nowMs < (this.until.get(id) ?? -Infinity);
  }
  //#endregion
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** Where a body's eye is, from its record — the same derivation for a player and a bot. */
export function eyeY(e: EntitySnapshot): number {
  return e.y + reachableHeight(e) - EYE_BELOW_TOP_M;
}

export function teamOf(e: EntitySnapshot): 'A' | 'B' {
  return (e.flags & EFlag.TeamB) !== 0 ? 'B' : 'A';
}

export function isAlive(e: EntitySnapshot): boolean {
  return (e.flags & EFlag.Alive) !== 0;
}

/**
 * The living bodies on `team` other than the viewer, **appended** to `out`.
 *
 * The seats a dead spectator sees through (R7, `SeatView`) and the ears it listens from
 * (`SeatEvents`) are the same set, and were the same loop written twice. Appends rather than
 * clears, because one of those two callers puts the viewer's own body in first; both clear `out`
 * themselves. Writes into the caller's array: this runs per seat per snapshot.
 */
/**
 * The entity with this id among the first `count` of a seat's snapshot, or null.
 *
 * A linear scan, which is what the array shape allows and what every caller wants: the lists
 * are a seat's relevant set, tens of entries at most, walked once per event rather than per
 * entity per tick. It lived in `SeatEvents` and in `VisibilityAudit` as the same eight lines
 * under two names (BACKLOG #45), beside the `teamOf`/`isAlive` pair both already import here.
 */
export function entityById(
  entities: readonly EntitySnapshot[],
  count: number,
  entityId: number,
): EntitySnapshot | null {
  for (let i = 0; i < count; i++) {
    const e = entities[i];
    if (e !== undefined && e.entityId === entityId) return e;
  }
  return null;
}

export function collectTeammates(
  out: EntitySnapshot[],
  entities: readonly EntitySnapshot[],
  count: number,
  viewerId: number,
  team: 'A' | 'B',
  freeForAll: boolean,
): void {
  for (let i = 0; i < count; i++) {
    const e = entities[i];
    if (e === undefined || e.entityId === viewerId || !isAlive(e)) continue;
    if (!freeForAll && teamOf(e) === team) out.push(e);
  }
}

/**
 * R3 and R4: the index of the first clear ray from `viewer`'s eye to a point on `target`, or -1.
 *
 * `hint` is the index that was clear last time for this pair, tried first — a body that was
 * visible a snapshot ago almost always still is along the same line, so a visible pair usually
 * costs one ray. The order otherwise runs from now-to-now outward, cheapest truth first.
 *
 * `reachSec` is how far ahead the sideways rays reach, and `withReach` false leaves them out
 * altogether (`RelevanceTracker` takes them in turns for a hidden body).
 */
export function clearLine(
  world: CollisionWorld,
  viewer: EntitySnapshot,
  target: EntitySnapshot,
  lookAheadSec: number,
  hint: number,
  hit: RayHit = makeRayHit(),
  reachSec: number = lookAheadSec,
  withReach = true,
): number {
  fillProbe(viewer, target, lookAheadSec, reachSec);

  if (hint >= 0 && hint < MAX_RAYS_PER_PAIR && rayClear(world, viewer, target, hint, hit)) return hint;
  for (let i = 0; i < MAX_RAYS_PER_PAIR; i++) {
    if (i === hint || (!withReach && isReachRay(i))) continue;
    if (rayClear(world, viewer, target, i, hit)) return i;
  }
  return -1;
}

/**
 * R1, R2, R3/R4 for one pair, with no memory. The tracker below adds R6.
 */
export function relevantNow(
  ctx: RelevanceContext,
  viewer: EntitySnapshot,
  target: EntitySnapshot,
  hint: number,
  hit: RayHit,
  withReach = true,
): { readonly relevant: boolean; readonly ray: number } {
  if (viewer.entityId === target.entityId) return ALWAYS;
  if (!ctx.freeForAll && teamOf(viewer) === teamOf(target)) return ALWAYS;
  const dx = target.x - viewer.x;
  const dy = target.y - viewer.y;
  const dz = target.z - viewer.z;
  if (dx * dx + dy * dy + dz * dz <= NEAR_RADIUS_M * NEAR_RADIUS_M) return ALWAYS;
  // Asked half as often, the corner rays reach one snapshot further: a body found on this turn
  // may not be asked about again until the one after next.
  const reachSec = ctx.lookAheadSec + (ctx.snapshotSec ?? 0);
  const ray = clearLine(ctx.world, viewer, target, ctx.lookAheadSec, hint, hit, reachSec, withReach);
  return ray >= 0 ? { relevant: true, ray } : NEVER;
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function bodyHeight(e: EntitySnapshot): number {
  return DEFAULT_MOVEMENT_CONFIG.standHeight * (e.heightScale > 0 ? e.heightScale : 1);
}

/** The height a body could have by the time the client draws it: its own, or standing. */
function reachableHeight(e: EntitySnapshot): number {
  return Math.max(bodyHeight(e), DEFAULT_MOVEMENT_CONFIG.standHeight);
}

/** Derive `PROBE` for one pair and one look-ahead. Called once per `clearLine`. */
function fillProbe(viewer: EntitySnapshot, target: EntitySnapshot, lookAheadSec: number, reachSec: number): void {
  const t = Math.min(Math.max(lookAheadSec, 0), MAX_LOOK_AHEAD_S);
  const r = Math.min(Math.max(reachSec, 0), MAX_LOOK_AHEAD_S);
  PROBE.vdx = viewer.vx * t;
  PROBE.vdz = viewer.vz * t;
  PROBE.tdx = target.vx * t;
  PROBE.tdz = target.vz * t;
  PROBE.moving = Math.hypot(PROBE.vdx, PROBE.vdz) > STILL_M || Math.hypot(PROBE.tdx, PROBE.tdz) > STILL_M;
  PROBE.viewerReach = Math.max(Math.hypot(viewer.vx, viewer.vz), REACH_SPEED) * r;
  PROBE.targetReach = Math.max(Math.hypot(target.vx, target.vz), REACH_SPEED) * r;
  PROBE.reaching = PROBE.viewerReach > STILL_M || PROBE.targetReach > STILL_M;

  PROBE.ey = eyeY(viewer);
  PROBE.h = bodyHeight(target);
  PROBE.headY = target.y + reachableHeight(target) * (POINT_HEIGHTS[HEAD] ?? 0.92);
  // Shoulders and reach both lie across the line of sight, along its perpendicular.
  let px = -(target.z - viewer.z);
  let pz = target.x - viewer.x;
  const plen = Math.hypot(px, pz);
  if (plen > 1e-6) {
    px /= plen;
    pz /= plen;
  } else {
    px = 1;
    pz = 0;
  }
  PROBE.px = px;
  PROBE.pz = pz;
}

/** A ray that moves an eye or a body sideways off where it is: the look round a corner. */
function isReachRay(index: number): boolean {
  const ray = RAYS[index];
  return ray !== undefined && (ray[0] !== 0 || ray[1] !== 0);
}

/** One ray of `RAYS` against the static map, from `PROBE`. False when it is not live at all. */
function rayClear(
  world: CollisionWorld,
  viewer: EntitySnapshot,
  target: EntitySnapshot,
  index: number,
  hit: RayHit,
): boolean {
  const ray = RAYS[index];
  if (ray === undefined) return false;
  const [eyeSide, bodySide, point, ahead] = ray;
  if (ahead && !PROBE.moving) return false;
  if ((eyeSide !== 0 || bodySide !== 0) && !PROBE.reaching) return false;
  const ex = viewer.x + (ahead ? PROBE.vdx : 0) + PROBE.px * eyeSide * PROBE.viewerReach;
  const ez = viewer.z + (ahead ? PROBE.vdz : 0) + PROBE.pz * eyeSide * PROBE.viewerReach;
  const side = (POINT_SIDE[point] ?? 0) * SHOULDER_HALF_M + bodySide * PROBE.targetReach;
  const bx = target.x + (ahead ? PROBE.tdx : 0) + PROBE.px * side;
  const bz = target.z + (ahead ? PROBE.tdz : 0) + PROBE.pz * side;
  const by = point === HEAD ? PROBE.headY : target.y + PROBE.h * (POINT_HEIGHTS[point] ?? 0.6);
  return world.segmentClear(ex, PROBE.ey, ez, bx, by, bz, hit);
}
//#endregion
