/**
 * The match intro's camera path (M15, Phase C; rewritten 2026-12-13): a plan, not a player.
 *
 * ## What it is, and what it replaced
 *
 * One move: the map seen from above, then down and in to the eyes the player is about to
 * look through. Nothing goes on the wire -- this is client-only presentation over a world
 * that is already built, during a freeze the server already runs.
 *
 * It replaces three phases that between them ran sixteen to twenty-five seconds: an approach
 * walked from the spawn to the centre on the bots' own route, a pull-back to an overview, and
 * a tour of the objectives. The report on it was that the flight was too long and told the
 * player things they did not need told, and the decision was to cut it to a top-down zoom
 * that ends on the player. That is this.
 *
 * ## The freeze is still sized to the intro, and still derived twice
 *
 * `matchStartSeconds` is a pure function of the map and the mode, and the server
 * (`server/Match.ts`) and the client (`client/ClientMatch.ts`) each call it. Neither sends
 * the number; they agree because they compute the same one from the same two facts, which is
 * what lets a replicated client back the freeze's total out of the seconds left on the wire.
 * **That contract is the thing to not break here.** What changed is the formula: it no longer
 * counts objectives, so it is the same eleven seconds in every mode. What did not change is
 * that it is pure, that it takes exactly those two facts, and that it is zero in the range.
 *
 * ## The move
 *
 *  1. **The map from above** -- held for a second. The camera stands over the middle of
 *     `navBounds`, high enough that the map's half-diagonal fits the lens, pitched steeply
 *     down and set back along its own heading so the middle of the map is the middle of the
 *     frame. **Its yaw is the player's**, from the first frame to the last.
 *  2. **The dive** -- an eased fall along an arc to the player's eyes, the pitch levelling
 *     out of the look-down as it goes.
 *
 * The yaw never moves. That is deliberate and it is the standing complaint's fix: the old
 * pull-back turned while it climbed and the report was *"while climbing at 45 degrees, the
 * camera continues to rotate"*. A camera that holds one heading cannot do that, and holding
 * the player's own heading means the map above is oriented the way they will be facing when
 * they land in it.
 *
 * ## The spawns that stand under a roof
 *
 * Six of Depot's spawn zones sit under a slab at six metres, and a fall from above the map to
 * the eyes of a player standing under one cannot miss it: measured, the dive went through the
 * roof 4 to 10 cm deep on thirty of the harness's 349 plans. Raising the arc does not help --
 * the roof is between the sky and the player either way -- so the dive **comes down beside the
 * building and ducks in**: the plan looks up from the landing, and if the column over it is
 * blocked it steps outward until it finds one that is not and the way in from there is clear
 * at eye height. The result is four points rather than two -- across at height, straight down
 * outside, in under the lip -- and on the 343 plans whose spawn has open sky it is the two it
 * always was. Nothing is hand-placed per map: the cover is queried.
 *
 * ## Pure, so it can be proved
 *
 * Loose numbers, `shared/` maths, no `three`, no clock, and since the route is no longer
 * walked, no navmesh and no pathfinder. The same function runs in the client on the freeze's
 * first frame and in `npm run intro` on the server build, where every map x mode is planned,
 * sampled every 25 cm and tested against the map's own `CollisionWorld`.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { smoothstep } from '../core/MathUtil';
import { simCos, simSin, simTan } from '../core/SimMath';
import type { GameModeId } from '../modes/GameMode';
import type { CollisionWorld } from '../world/CollisionWorld';
import type { MapDef, Vec3Lit } from '../world/maps/types';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export interface IntroPose {
  x: number;
  y: number;
  z: number;
  /** three's yaw: 0 faces -Z, +X is -π/2. */
  yaw: number;
  pitch: number;
}

export type IntroSegmentKind = 'top' | 'dive';

export interface IntroSegment {
  readonly kind: IntroSegmentKind;
  readonly seconds: number;
  /** Metres the segment travels, for the harness's report. */
  readonly metres: number;
  /** The pose at `u` in [0, 1]. */
  at(u: number, out: IntroPose): void;
}

export interface IntroPlan {
  readonly segments: readonly IntroSegment[];
  /** The segments' total. The client blends back to the rig for `RETURN_SECONDS` after it. */
  readonly seconds: number;
  /** Where the camera starts: over the middle of the map, looking down at it. */
  readonly top: IntroPose;
  /** Where it ends: the player's own eyes, so the blend after it has nothing to do. */
  readonly landing: IntroPose;
  /** The dive's length through the air, for the harness's report. */
  readonly diveMetres: number;
  /** Metres the top was lowered to stay under a ceiling the map declares. */
  readonly loweredMetres: number;
  /** How far outside the landing the camera had to come down, 0 when it has open sky. */
  readonly entryMetres: number;
  poseAt(t: number, out: IntroPose): void;
}

export interface IntroInput {
  readonly def: MapDef;
  readonly collision: CollisionWorld;
  readonly modeId: GameModeId;
  /** Where the player stands: the spawn the freeze holds them at, at their feet. */
  readonly spawn: Vec3Lit;
  /** Which way they are facing. The camera holds this heading throughout; see the overview. */
  readonly spawnYaw: number;
  /** The intro camera's vertical field of view, degrees -- what the top is fitted to. */
  readonly fovDeg: number;
}

export interface IntroSample extends IntroPose {
  readonly t: number;
  readonly segment: IntroSegmentKind;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** The player's eye above the ground it stands on (`PlayerSnapshot.eyeHeight`). */
export const EYE_HEIGHT = 1.65;

/**
 * The sphere the harness sweeps along the path, metres.
 *
 * Not the player's capsule: nothing is being walked here. It is a margin around the eye, so
 * a path that grazes a roof on the way down is reported rather than shipped.
 */
export const EYE_RADIUS = 0.25;

/** The blend from the plan's last pose into the player's rig, after the plan. */
export const RETURN_SECONDS = 1.0;

/**
 * The countdown in the player's own eyes, after the camera is done.
 *
 * The human's number, and the reason the freeze is a function of the intro rather than the
 * other way about: *"the 5 seconds is strictly the countdown after the camera finishes"*.
 */
export const COUNTDOWN_SECONDS = 5;

/** The map held from above, before the fall. Long enough to read it, short enough to want out. */
export const TOP_HOLD_SECONDS = 1.0;

/** The fall itself. */
export const DIVE_SECONDS = 4.0;

/** How steeply the top looks down, degrees. Not 90: straight down has no horizon to read. */
const TOP_PITCH_DEG = -72;

/** The top is never nearer the floor than this, however small the map. */
const MIN_TOP_HEIGHT = 30;

/** Nor further, however large: past this the map is a postage stamp and the dive is a drop. */
const MAX_TOP_HEIGHT = 140;

/**
 * How high the dive's arc bows above the straight line from the top to the landing.
 *
 * A fraction of the fall. Zero is a ruler-straight descent, which reads as a lift rather than
 * a dive; this leans the first half out over the map and brings the second half down steeply.
 */
const DIVE_BOW = 0.18;

/**
 * The pitch has levelled by the time the camera is this far through the dive.
 *
 * Only this far. For the rest of it the camera looks at the landing, because a dive that
 * levels out early is a dive that spends its middle looking at the sky: measured in the
 * browser, a straight ease to level had the lens at -15.5 degrees while the camera was still
 * forty-one metres up, which frames the horizon and not the map it is falling into.
 */
const PITCH_LEVELS_BY = 0.82;

/** How quickly the dive takes the aim over from the top's framing of the map. */
const PITCH_HANDOVER = 0.15;

/** How far out the search for open sky steps each time, and how far it is willing to go. */
const ENTRY_STEP = 0.5;
const ENTRY_MAX = 14;

/** Directions tried at each distance. 16 is a step of 22.5°, finer than any roof edge needs. */
const ENTRY_DIRECTIONS = 16;
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * The intro's own length. The same on every map in every mode, now that nothing is toured.
 *
 * It still takes the map and the mode. They are what the freeze is derived from on both
 * sides of the wire, and a signature that stopped taking them would be a signature that
 * stopped saying so.
 */
export function introSeconds(_def: MapDef, _modeId: GameModeId): number {
  return TOP_HOLD_SECONDS + DIVE_SECONDS;
}

/**
 * The round-one freeze: the intro, the blend back to the player's eyes, the countdown. The
 * server's number and the client's, from the same two facts (see the file comment).
 *
 * **None in the Shooting Range** (2026-10-03). The range has never had an intro -- there is
 * no fight to introduce -- but the freeze was once sized for the flight it skipped, so the
 * testbed opened on sixteen seconds of GET READY with nobody to get ready for.
 */
export function matchStartSeconds(def: MapDef, modeId: GameModeId): number {
  if (modeId === 'RANGE') return 0;
  return introSeconds(def, modeId) + RETURN_SECONDS + COUNTDOWN_SECONDS;
}

export function planIntro(input: IntroInput): IntroPlan {
  const landing: IntroPose = {
    x: input.spawn.x,
    y: input.spawn.y + EYE_HEIGHT,
    z: input.spawn.z,
    yaw: input.spawnYaw,
    pitch: 0,
  };
  const { top, lowered } = topPose(input);
  const entry = clearEntry(input, landing, top.y);

  // Two points when the player has open sky over them, four when something is in the way: the
  // way across at height, the way down outside it, and the way in beneath it.
  const route: readonly Vec3Lit[] =
    entry === null
      ? [top, landing]
      : [top, { x: entry.x, y: top.y, z: entry.z }, entry, landing];
  const legs = legLengths(route);
  const routeMetres = legs[legs.length - 1]!;
  // The bow belongs to the clean fall. On a route that ducks under a roof, lifting the middle
  // is lifting the duck-in leg into the roof.
  const bow = entry === null ? routeMetres * DIVE_BOW : 0;

  const hold: IntroSegment = {
    kind: 'top',
    seconds: TOP_HOLD_SECONDS,
    metres: 0,
    at(_u, out): void {
      copyPose(top, out);
    },
  };

  const dive: IntroSegment = {
    kind: 'dive',
    seconds: DIVE_SECONDS,
    // Near enough for a report: the route's own length plus what the bow adds to it.
    metres: routeMetres + bow,
    at(u, out): void {
      const e = smoothstep(0, 1, u);
      alongRoute(route, legs, e, out);
      // The bow is a half-sine over the fall, so the camera leaves the top on a curve and
      // arrives at the landing on one, and is highest above the chord in the middle.
      out.y += bow * simSin(Math.PI * e);
      out.yaw = top.yaw;
      // The top frames the map; the dive looks at where it is going. The handover is quick,
      // and the two are near enough at the start that it is a settle rather than a swing.
      const flat = Math.max(Math.hypot(landing.x - out.x, landing.z - out.z), 1e-3);
      const aim = Math.atan2(landing.y - out.y, flat);
      const taken = top.pitch + (aim - top.pitch) * smoothstep(0, PITCH_HANDOVER, e);
      // Levelled before the end, so the last stretch is already the pose being landed on.
      out.pitch = taken + (landing.pitch - taken) * smoothstep(PITCH_LEVELS_BY, 1, e);
    },
  };

  const segments: readonly IntroSegment[] = [hold, dive];
  const seconds = TOP_HOLD_SECONDS + DIVE_SECONDS;

  return {
    segments,
    seconds,
    top,
    landing,
    diveMetres: dive.metres,
    loweredMetres: lowered,
    entryMetres: entry === null ? 0 : Math.hypot(entry.x - landing.x, entry.z - landing.z),
    poseAt(t, out): void {
      poseOfSegments(segments, t, out);
    },
  };
}

/** The path walked at roughly `stepMetres`, for the harness and its collision sweep. */
export function sampleIntro(plan: IntroPlan, stepMetres: number): IntroSample[] {
  const out: IntroSample[] = [];
  const pose: IntroPose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
  let t0 = 0;
  for (const segment of plan.segments) {
    const steps = Math.max(64, Math.ceil((segment.metres * 1.5) / Math.max(stepMetres, 0.01)));
    for (let i = 0; i <= steps; i++) {
      segment.at(i / steps, pose);
      out.push({ ...pose, t: t0 + (segment.seconds * i) / steps, segment: segment.kind });
    }
    t0 += segment.seconds;
  }
  return out;
}

/** Every sample whose eye is inside something. Empty is the answer the harness wants. */
export function collidingSamples(plan: IntroPlan, collision: CollisionWorld, stepMetres: number, radius: number): IntroSample[] {
  const bad: IntroSample[] = [];
  for (const s of sampleIntro(plan, stepMetres)) {
    // `overlapCapsule` takes the feet; a capsule of height 2r on feet y - r is a sphere at y.
    if (collision.overlapCapsule(s.x, s.y - radius, s.z, radius, radius * 2)) bad.push(s);
  }
  return bad;
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * Over the middle of the map, high enough to hold it, set back so it is centred in frame.
 *
 * The height is where the map's half-diagonal subtends the lens. The set-back is what a
 * pitched camera needs for the point it is pitched at to be the point in the middle of the
 * picture: at `TOP_PITCH_DEG` the ground point under the lens is `height / tan(pitch)` short
 * of where the camera is aimed, so the camera moves that far the other way.
 */
function topPose(input: IntroInput): { top: IntroPose; lowered: number } {
  const bounds = input.def.navBounds;
  const centreX = (bounds.min.x + bounds.max.x) / 2;
  const centreZ = (bounds.min.z + bounds.max.z) / 2;
  const halfDiagonal = Math.hypot(bounds.max.x - bounds.min.x, bounds.max.z - bounds.min.z) / 2;
  const fits = halfDiagonal / simTan(((input.fovDeg / 2) * Math.PI) / 180);
  const wanted = Math.max(MIN_TOP_HEIGHT, fits);
  const height = Math.min(MAX_TOP_HEIGHT, wanted);

  const pitch = (TOP_PITCH_DEG * Math.PI) / 180;
  const back = height / simTan(-pitch);
  // three's yaw: forward is (-sin yaw, 0, -cos yaw), so back is the other way.
  return {
    top: {
      x: centreX + simSin(input.spawnYaw) * back,
      y: bounds.min.y + height,
      z: centreZ + simCos(input.spawnYaw) * back,
      yaw: input.spawnYaw,
      pitch,
    },
    lowered: wanted - height,
  };
}

/**
 * Where the camera comes down, when it cannot come down on the player: `null` for open sky.
 *
 * Outward in rings until a spot is found whose column up to the top is clear **and** whose way
 * in to the player at eye height is clear too. Both halves matter: a spot in the open next to
 * a wall the camera would then have to pass through is not a way in. Nothing found inside
 * `ENTRY_MAX` means the dive goes straight at the player and the harness says what it clips --
 * a report beats a camera that quietly flies somewhere else.
 */
function clearEntry(input: IntroInput, landing: IntroPose, topY: number): Vec3Lit | null {
  const span = topY - landing.y;
  if (!columnBlocked(input.collision, landing.x, landing.z, landing.y, span)) return null;
  for (let out = ENTRY_STEP; out <= ENTRY_MAX + 1e-9; out += ENTRY_STEP) {
    for (let i = 0; i < ENTRY_DIRECTIONS; i++) {
      const a = (i / ENTRY_DIRECTIONS) * Math.PI * 2;
      const x = landing.x + simCos(a) * out;
      const z = landing.z + simSin(a) * out;
      if (columnBlocked(input.collision, x, z, landing.y, span)) continue;
      if (legBlocked(input.collision, x, z, landing.x, landing.z, landing.y)) continue;
      return { x, y: landing.y, z };
    }
  }
  return null;
}

/** Is the sky over this spot, from the eye up to the top, closed? */
function columnBlocked(collision: CollisionWorld, x: number, z: number, y: number, span: number): boolean {
  // `overlapCapsule` takes the feet: a capsule of height span + 2r on feet y - r is the sphere
  // at the eye swept straight up to the top.
  return collision.overlapCapsule(x, y - EYE_RADIUS, z, EYE_RADIUS, span + EYE_RADIUS * 2);
}

/** Is the walk in at eye height closed? Sampled at the margin's own width, so nothing is stepped over. */
function legBlocked(collision: CollisionWorld, fromX: number, fromZ: number, toX: number, toZ: number, y: number): boolean {
  const length = Math.hypot(toX - fromX, toZ - fromZ);
  const steps = Math.max(1, Math.ceil(length / EYE_RADIUS));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = fromX + (toX - fromX) * t;
    const z = fromZ + (toZ - fromZ) * t;
    if (collision.overlapCapsule(x, y - EYE_RADIUS, z, EYE_RADIUS, EYE_RADIUS * 2)) return true;
  }
  return false;
}

/** The route's cumulative lengths, the last of them its total. */
function legLengths(route: readonly Vec3Lit[]): number[] {
  const out: number[] = [];
  let total = 0;
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]!;
    const b = route[i]!;
    total += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    out.push(total);
  }
  return out;
}

/** The point `e` of the way along the route by length, written into `out`'s position. */
function alongRoute(route: readonly Vec3Lit[], legs: readonly number[], e: number, out: IntroPose): void {
  const total = legs[legs.length - 1]!;
  const want = clamp01(e) * total;
  let i = 0;
  while (i < legs.length - 1 && legs[i]! < want) i++;
  const from = route[i]!;
  const to = route[i + 1]!;
  const begun = i === 0 ? 0 : legs[i - 1]!;
  const span = legs[i]! - begun;
  const t = span <= 0 ? 1 : clamp01((want - begun) / span);
  out.x = from.x + (to.x - from.x) * t;
  out.y = from.y + (to.y - from.y) * t;
  out.z = from.z + (to.z - from.z) * t;
}

function poseOfSegments(segments: readonly IntroSegment[], t: number, out: IntroPose): void {
  let left = Math.max(0, t);
  for (const segment of segments) {
    if (left <= segment.seconds || segment === segments[segments.length - 1]) {
      segment.at(segment.seconds <= 0 ? 1 : clamp01(left / segment.seconds), out);
      return;
    }
    left -= segment.seconds;
  }
}

function copyPose(from: IntroPose, to: IntroPose): void {
  to.x = from.x;
  to.y = from.y;
  to.z = from.z;
  to.yaw = from.yaw;
  to.pitch = from.pitch;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
//#endregion
