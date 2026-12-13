/**
 * The pictures a map is shown by while it loads (2026-12-13).
 *
 * A match spends about five seconds fetching the map's model files -- measured, thirty-eight
 * of them on map 1 -- and the only thing that can be shown over that wait is a picture made
 * earlier. These are those pictures: saved JPEGs under `public/maps/<id>/<group>/NN.jpg`,
 * rendered by `scripts/map-thumbs.mjs` through the menu's own backdrop, committed like any
 * other asset.
 *
 * ## Three groups, because the player is about to play one mode
 *
 * `flags` for Domination, `bomb` for Search and Destroy, `regular` for everything else. The
 * group decides which objectives are in frame, and that is the whole of the difference: a
 * player waiting to attack a bomb site has already been shown the bomb sites.
 *
 * ## A wide view of the map the objective is inside, not a close-up of a flag
 *
 * The human's instruction, and the reason the objective shots stand *beyond* their objective
 * looking back through it toward the middle of the map: the objective is in the near frame
 * and the map spreads out behind it. A picture of a flag is a picture of a flag; a picture of
 * the ground around the flag is what a player is about to walk into.
 *
 * ## The derived camera is high and well back, on purpose
 *
 * Measured on two maps that disagree: map 1 is 120 m across with 20 m towers, foundry is 62 m
 * across and enclosed by a perimeter wall. A low camera frames foundry well -- its floor, its
 * crates, the catwalk, the wall a backdrop -- and puts map 1's lens flat against a tower. A
 * high one gives map 1 the whole village and foundry a diorama seen over its wall.
 *
 * There is no third set of numbers that serves both, so the one that is never *broken* wins
 * over the one that is sometimes prettier: a diorama is a picture of the map, and a wall in
 * the lens is not a picture of anything. Foundry, dunes and depot are the maps to hand-tune.
 *
 * ## Derived, until someone disagrees
 *
 * `shotsFor` works out a list from `navBounds` and the objectives the map already declares,
 * so a map imported tomorrow has a gallery without anyone writing one. `AUTHORED_SHOTS` is
 * where a hand-tuned record goes, and it wins. This is the half of the arrangement that makes
 * the tuner safe: **generating pictures never writes this file**, so a record tuned by hand is
 * not overwritten by the next run -- there is no run that could write it.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { GameModeId } from '../../modes/GameMode';
import { simCos, simSin } from '../../core/SimMath';
import type { Box, MapDef, ObjectiveDef, Vec3Lit } from './types';
//#endregion

// ========================================== TYPES ============================================= \\
//#region Types
/** Which pictures a mode is shown. See the overview. */
export type GalleryGroup = 'regular' | 'flags' | 'bomb';

/** One picture: where the camera stands, what it looks at, how wide. */
export interface ShotDef {
  readonly eye: Vec3Lit;
  readonly at: Vec3Lit;
  /** Vertical field of view in degrees. */
  readonly fov: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** The groups, in the order the generator walks them. */
export const GALLERY_GROUPS: readonly GalleryGroup[] = ['regular', 'flags', 'bomb'];

/** Pictures a group. Five is enough to loop over a five-second wait without repeating. */
export const SHOTS_PER_GROUP = 5;

/**
 * The spread shots' ring, as a fraction of the bounds' half-diagonal.
 *
 * Outside 1.0 the camera is off the map and shooting it from the skybox; much under 0.5 it is
 * standing in the middle and seeing one building. This frames the whole place from its edge.
 */
const RING = 0.62;

/**
 * Every camera's height, as a multiple of how tall the map is, over its floor.
 *
 * Measured rather than guessed: map 1's bounds are twenty-four metres tall and its first
 * derived shot at eleven metres had a watchtower filling the frame, because eleven metres on
 * that map is below the roofline. A camera has to be over the roofs to see past them, and
 * how tall the roofs are is the one thing `navBounds` already knows.
 */
const HEIGHT_OF_MAP = 1.1;

/** ...but never lower than this above the floor, for a map whose bounds are shallow. */
const MIN_HEIGHT = 16;

/** The first spread angle, degrees. Off-axis on purpose: a square map shot square looks flat. */
const RING_PHASE = 18;

/** The hero's angle: half a step off the spread shots, so the menu card is not one of them. */
const HERO_PHASE = RING_PHASE + 360 / SHOTS_PER_GROUP / 2;

/** And a little further out than they are, because the hero is the whole place at once. */
const HERO_PULL = 1.2;

/**
 * How far an objective shot stands beyond its objective, as a multiple of its own height.
 *
 * 1.4 is a look about thirty-five degrees down: shallow enough that the map behind the
 * objective is the picture, steep enough that the near buildings are not a wall across it.
 */
const OBJECTIVE_BACK = 1.4;

/** Metres above the ground an objective shot aims, so the horizon is not the bottom of frame. */
const AIM_LIFT = 2;

/** Vertical field of view for every derived shot. Wide, because the picture is the map. */
const FOV = 62;

/**
 * Hand-tuned shots, by map id and group, and the only thing in this file anyone edits.
 *
 * A `null` at an index keeps the derived default for that one picture, so tuning the third
 * flag shot does not mean writing the other four. An index past `SHOTS_PER_GROUP` is ignored
 * by the generator, which asks for exactly that many.
 */
export const AUTHORED_SHOTS: Readonly<
  Partial<Record<string, Partial<Record<GalleryGroup, readonly (ShotDef | null)[]>>>>
> = {};

/** Hand-tuned hero shots, by map id. Same bargain as `AUTHORED_SHOTS`. */
export const AUTHORED_HERO: Readonly<Partial<Record<string, ShotDef>>> = {};
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * The pictures for one map and group: the hand-tuned ones where they exist, derived elsewhere.
 *
 * Pure, and that matters: the generator renders with software WebGL so the bytes come out the
 * same on every machine, and a camera that moved between runs would undo that.
 */
/**
 * The group a mode's loading pictures come from: the objective it is played over.
 *
 * The same three-way split the cameras are derived for. A mode with no objectives of its own
 * gets the wide views, because the alternative is showing a Team Deathmatch player a flag.
 */
export function groupForMode(modeId: GameModeId): GalleryGroup {
  return modeId === 'DOM' ? 'flags' : modeId === 'SND' ? 'bomb' : 'regular';
}

/**
 * Where a loading picture is served from.
 *
 * Here rather than in the screen that shows them because `scripts/map-thumbs.mjs` writes to
 * this shape and the client reads it: one statement of the layout, not two that must agree.
 */
export function picturePath(mapId: string, group: GalleryGroup, index: number): string {
  return `/maps/${mapId}/${group}/${String(index).padStart(2, '0')}.jpg`;
}

/** The hero picture: the menu's, and the only one a map without a gallery has. */
export function heroPath(mapId: string): string {
  return `/maps/${mapId}.jpg`;
}

/**
 * Whether this map has a gallery at all.
 *
 * The generator shoots groups only for maps with objectives -- the others have nothing to
 * point a camera at -- so the Shooting Range has its hero and nothing else.
 */
export function hasGallery(def: MapDef): boolean {
  return def.objectives.length > 0;
}

export function shotsFor(def: MapDef, group: GalleryGroup): readonly ShotDef[] {
  const authored = AUTHORED_SHOTS[def.id]?.[group] ?? [];
  const derived = deriveShots(def, group);
  const out: ShotDef[] = [];
  for (let i = 0; i < SHOTS_PER_GROUP; i++) {
    out.push(authored[i] ?? derived[i] ?? derived[derived.length - 1] ?? spreadShot(def.navBounds, i));
  }
  return out;
}

/**
 * The menu's one picture of the map, which Play Solo shows large and crops into cards.
 *
 * It used to be `MenuBackdrop.vistaCamera` -- a point on the spine lane, looking through the
 * centre. That camera was placed over a map with no scenery in it, and once the probe started
 * loading the model files it put map 1's hero *inside a stone tower*: a black frame, twenty
 * kilobytes. A camera that stands where the map's buildings are is not a camera that can
 * photograph them, so the hero joins the gallery's arrangement and looks in from outside.
 */
export function heroShot(def: MapDef): ShotDef {
  return AUTHORED_HERO[def.id] ?? ringShot(def.navBounds, HERO_PHASE, HERO_PULL);
}

/** Which objectives a group puts in frame. `regular` puts none: it is the map itself. */
export function objectivesFor(def: MapDef, group: GalleryGroup): readonly ObjectiveDef[] {
  if (group === 'flags') return def.objectives.filter((o) => o.kind === 'flag');
  if (group === 'bomb') return def.objectives.filter((o) => o.kind === 'bombsite');
  return [];
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/** The objective shots first, then spread shots to fill out the group. */
function deriveShots(def: MapDef, group: GalleryGroup): readonly ShotDef[] {
  const centre = centreOf(def.navBounds);
  const out = objectivesFor(def, group).map((o) => objectiveShot(def.navBounds, centre, o));
  for (let i = 0; out.length < SHOTS_PER_GROUP; i++) out.push(spreadShot(def.navBounds, i));
  return out;
}

/**
 * Beyond the objective, looking back through it to the middle of the map.
 *
 * The aim is the midpoint rather than the objective, so the frame holds both: the objective
 * near, and the ground a player is about to cross behind it.
 */
function objectiveShot(bounds: Box, centre: Vec3Lit, objective: ObjectiveDef): ShotDef {
  const dx = objective.position.x - centre.x;
  const dz = objective.position.z - centre.z;
  const length = Math.hypot(dx, dz);
  // An objective *on* the centre has no line out from it; the ring's first angle will do.
  const [ux, uz] = length < 1 ? [simCos(rad(RING_PHASE)), simSin(rad(RING_PHASE))] : [dx / length, dz / length];
  const floor = bounds.min.y;
  const height = heightOver(bounds);
  const back = height * OBJECTIVE_BACK;
  return {
    eye: {
      x: objective.position.x + ux * back,
      y: floor + height,
      z: objective.position.z + uz * back,
    },
    at: {
      x: (objective.position.x + centre.x) / 2,
      y: floor + AIM_LIFT,
      z: (objective.position.z + centre.z) / 2,
    },
    fov: FOV,
  };
}

/** The `i`th point on the ring around the map, looking in at the middle. */
function spreadShot(bounds: Box, i: number): ShotDef {
  return ringShot(bounds, RING_PHASE + (360 / SHOTS_PER_GROUP) * i, 1);
}

/** A point on the ring at `degrees`, `pull` times as far out, looking in at the middle. */
function ringShot(bounds: Box, degrees: number, pull: number): ShotDef {
  const centre = centreOf(bounds);
  const half = Math.hypot(bounds.max.x - bounds.min.x, bounds.max.z - bounds.min.z) / 2;
  const angle = rad(degrees);
  const floor = bounds.min.y;
  const height = heightOver(bounds);
  return {
    eye: {
      x: centre.x + simCos(angle) * half * RING * pull,
      y: floor + height,
      z: centre.z + simSin(angle) * half * RING * pull,
    },
    at: { x: centre.x, y: floor + AIM_LIFT, z: centre.z },
    fov: FOV,
  };
}

/** How high above the floor a camera stands on this map. See `HEIGHT_OF_MAP`. */
function heightOver(bounds: Box): number {
  return Math.max(MIN_HEIGHT, (bounds.max.y - bounds.min.y) * HEIGHT_OF_MAP);
}

function centreOf(bounds: Box): Vec3Lit {
  return {
    x: (bounds.min.x + bounds.max.x) / 2,
    y: bounds.min.y,
    z: (bounds.min.z + bounds.max.z) / 2,
  };
}

function rad(degrees: number): number {
  return (degrees * Math.PI) / 180;
}
//#endregion
