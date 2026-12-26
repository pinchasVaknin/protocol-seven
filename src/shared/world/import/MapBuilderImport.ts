// ========================================== IMPORTS =========================================== \\
//#region Imports
import { simCos, simSin } from '../../core/SimMath';
import { addSupplyPoint } from '../maps/build';
import { deriveBoxCover, type CoverBoxLit } from '../maps/cover';
import {
  MATERIAL_KEYS,
  type Brush,
  type ClimbZone,
  type LightDef,
  type MapDef,
  type MaterialKey,
  type ModelDef,
  type ObjectiveDef,
  type PropDef,
  type SpawnZone,
  type SupplyPointDef,
  type Vec3Lit,
} from '../maps/types';
//#endregion
/**
 * Turns a map exported by the Map Studio (`protocol-seven-map-v2`) into a `MapDef`.
 *
 * Pure and total: it reads a parsed JSON value and returns either a map or the list of reasons
 * there is none. It never throws on bad input, so the admin panel can show every problem at
 * once instead of the first one, and it invents nothing — a thing the game needs that the file
 * does not carry (the environment, a spawn for each team) is an error, not a default.
 *
 * ## What becomes what
 *
 * - `brushes` are the studio's boxes and map one to one. An invisible wall (`playerOnly`) is a
 *   `hidden`, `seeThrough` brush: it stops a walker and is nothing to anything else.
 * - `hitboxes` carry the collision of every model. Each is already a set of oriented boxes
 *   (`boxes[]`, never a cylinder), and each box becomes a `hidden` brush: it stops a player and
 *   is not drawn. Boxes that are identical to one already taken are dropped.
 * - `objects` of type `custom_model` become `models`, drawn from their file with no collision.
 * - the game points become spawns, objectives and supply points, from `radius` and `label`.
 *   A Free-for-All spawn is imported as one: it belongs to no side and is drawn from in that
 *   mode alone. A spawn keeps the facing the author gave it. The studio used to draw a spawn as a disc with
 *   no front, so the import turned every one of them to look at the middle of the map; now the
 *   studio has a front and the author aims it, and overriding that threw away the one thing
 *   they had said about which way the fight is.
 * - `environment` becomes the lights and the ambient block, exactly.
 */

// =========================================== TYPES ============================================ \\
//#region Types
export interface ImportOptions {
  /** The id the game knows the map by. Not taken from the file: two studios can both write `map_1`. */
  readonly id: string;
  /**
   * Studio material key to game material. A key that is already a game material needs no entry;
   * the studio's own (`u_...`) need one unless they are the four in `STUDIO_MATERIAL_MAP`.
   */
  readonly materialMap?: Readonly<Record<string, MaterialKey>>;
}

export interface ImportStats {
  readonly brushes: number;
  readonly hiddenBrushes: number;
  readonly models: number;
  readonly climbZones: number;
  readonly coverPoints: number;
  readonly distinctModels: number;
  readonly spawnsA: number;
  readonly spawnsB: number;
  readonly flags: number;
  readonly bombsites: number;
  readonly supplyPoints: number;
}

export interface ImportReport {
  /** Things that were left out or changed. The map is usable; the author should know. */
  readonly warnings: readonly string[];
  readonly stats: ImportStats;
}

export type ImportResult =
  | { readonly ok: true; readonly def: MapDef; readonly report: ImportReport }
  | { readonly ok: false; readonly errors: readonly string[]; readonly report: ImportReport };

type Json = Record<string, unknown>;
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
export const BUILDER_SCHEMA = 'protocol-seven-map-v2';

/**
 * Where the studio's model files are served from in the game. The studio serves its own folder
 * at `/models/`, which the game already uses for weapons, props and bots; a map's models live
 * under their own prefix so the two can never collide.
 */
export const STUDIO_MODEL_ROOT = '/models/studio';

/** The studio author's own four materials and the game materials that carry their pictures. */
export const STUDIO_MATERIAL_MAP: Readonly<Record<string, MaterialKey>> = {
  u_qurk6l: 'grass',
  u_6i5x3h: 'dirt',
  u_qlf94n: 'pavers',
  u_a16px7: 'ashlar',
};

const GAME_MATERIALS: ReadonlySet<string> = new Set(MATERIAL_KEYS);

/** Hitbox tags whose boxes the player collides with. Anything else is not a wall. */
const COLLIDING_TAGS: ReadonlySet<string> = new Set(['wall', 'cover', 'ramp', 'door']);

/**
 * The tags whose boxes are ladders: climbed, not collided with. The studio exports `ladder`,
 * which says what it is; `climb` is the name it used before the rename, and is still read so
 * that a map exported earlier keeps its ladders instead of quietly losing them.
 */
const CLIMB_TAGS: ReadonlySet<string> = new Set(['ladder', 'climb']);

const EMPTY_STATS: ImportStats = {
  brushes: 0,
  hiddenBrushes: 0,
  models: 0,
  climbZones: 0,
  coverPoints: 0,
  distinctModels: 0,
  spawnsA: 0,
  spawnsB: 0,
  flags: 0,
  bombsites: 0,
  supplyPoints: 0,
};
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
export function importBuilderMap(raw: unknown, options: ImportOptions): ImportResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fail = (): ImportResult => ({ ok: false, errors, report: { warnings, stats: EMPTY_STATS } });

  if (!isObject(raw)) return failWith(errors, 'the file is not a JSON object.');
  if (raw['schema'] !== BUILDER_SCHEMA) {
    return failWith(errors, `schema is "${String(raw['schema'])}", expected "${BUILDER_SCHEMA}".`);
  }
  if (!/^[a-z0-9_]+$/.test(options.id)) return failWith(errors, `map id "${options.id}" must be a-z, 0-9 and _.`);

  // `mapName` is whatever language the author works in; `displayName` is the Latin name the
  // menus set in capitals. Prefer it when the studio sends one, so a map stops needing a
  // hand-written override here to be readable in the menu.
  const display = typeof raw['displayName'] === 'string' ? raw['displayName'].trim() : '';
  const authored = typeof raw['mapName'] === 'string' ? raw['mapName'].trim() : '';
  const name = display !== '' ? display : authored !== '' ? authored : options.id;
  const navBounds = readBox(raw['navBounds']);
  if (navBounds === null) errors.push('navBounds is missing or malformed.');

  const lookup = materialResolver({ ...STUDIO_MATERIAL_MAP, ...options.materialMap }, errors);
  const brushes = readBrushes(raw['brushes'], lookup, errors);
  const climbZones: ClimbZone[] = [];
  const coverBoxes: CoverBoxLit[] = [];
  const hidden = readHitboxes(raw['hitboxes'], lookup, warnings, errors, climbZones, coverBoxes);
  const objects = readObjects(raw['objects'], warnings, errors);
  const environment = readEnvironment(raw['environment'], navBounds, errors);
  lookup.report();

  if (objects.spawns.filter((s) => s.team === 'A').length === 0) errors.push('no Spawn Alpha in the map.');
  if (objects.spawns.filter((s) => s.team === 'B').length === 0) errors.push('no Spawn Bravo in the map.');
  if (navBounds === null || environment === null || errors.length > 0) return fail();

  const all = [...brushes, ...hidden];
  const def: MapDef = {
    id: options.id,
    name,
    brushes: all,
    props: objects.props,
    models: objects.models,
    climbZones,
    spawns: objects.spawns,
    lights: environment.lights,
    ambient: environment.ambient,
    // The author already said where cover is by tagging it. Throwing that away and leaving the
    // bots to rediscover it at runtime is how map 1 shipped with none (2026-12-12).
    coverPoints: deriveBoxCover(coverBoxes),
    // A map drawn as architecture has ledges, and a bot that cannot mantle one is a bot that
    // walks the ground floor. `navClimb` is opt-in because turning it on changed the graph the
    // hand-built maps were tuned against; an imported map has no such history, so it asks for
    // the links. On map 1 it takes the walkable cells above the ground floor from 539 to 1092
    // and the authored cover the navmesh accepts from 154 to 178 (2026-12-12). `navLayers` is
    // deliberately left alone: 2, 3 and 4 bake map 1 identically, so the cap is not what binds.
    navClimb: true,
    // And the cells are measured as the body that stands in them, which is what a map drawn
    // as architecture needs: a stepped staircase baked as nothing at all without it, and a
    // rotated house's diagonal ramp baked as cells with no links. On map 1 it takes the
    // reachable upper-floor cells across the seven buildings away from the edges from 495 to
    // 1,495, and the cottage at (-24, 13) from 0 to 204 (2026-12-13).
    navBody: true,
    // And the cover scan spreads, because an imported map is a whole world rather than an
    // arena: in raster order the slots that get into the index are all in the first strip
    // swept, which on map 1 was 42 metres of 120.
    coverSpread: true,
    objectives: objects.objectives,
    supply: objects.supply,
    navBounds,
  };
  const stats: ImportStats = {
    brushes: all.length,
    hiddenBrushes: hidden.length,
    models: objects.models.length,
    climbZones: climbZones.length,
    coverPoints: def.coverPoints.length,
    distinctModels: new Set(objects.models.map((m) => m.url)).size,
    spawnsA: objects.spawns.filter((s) => s.team === 'A').length,
    spawnsB: objects.spawns.filter((s) => s.team === 'B').length,
    flags: objects.objectives.filter((o) => o.kind === 'flag').length,
    bombsites: objects.objectives.filter((o) => o.kind === 'bombsite').length,
    supplyPoints: objects.supply.length,
  };
  return { ok: true, def, report: { warnings, stats } };
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function failWith(errors: string[], message: string): ImportResult {
  errors.push(message);
  return { ok: false, errors, report: { warnings: [], stats: EMPTY_STATS } };
}

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function readVec(v: unknown): Vec3Lit | null {
  if (!isObject(v)) return null;
  const x = num(v['x']);
  const y = num(v['y']);
  const z = num(v['z']);
  return x === null || y === null || z === null ? null : { x, y, z };
}

/** A studio triple, `[x, y, z]`. */
function readTriple(v: unknown): Vec3Lit | null {
  if (!Array.isArray(v) || v.length !== 3) return null;
  const x = num(v[0]);
  const y = num(v[1]);
  const z = num(v[2]);
  return x === null || y === null || z === null ? null : { x, y, z };
}

/** A `climb` hitbox's boxes as ladders. They are not colliders: the player walks into them. */
function readClimbZones(h: Record<string, unknown>, i: number, out: ClimbZone[], errors: string[]): void {
  const boxes = h['boxes'];
  if (!Array.isArray(boxes) || boxes.length === 0) {
    errors.push(`hitbox ${i} has no boxes.`);
    return;
  }
  for (const box of boxes) {
    if (!isObject(box)) continue;
    const center = readTriple(box['center']);
    const size = readTriple(box['size']);
    const rot = readTriple(box['rotationDeg']) ?? { x: 0, y: 0, z: 0 };
    if (center === null || size === null) {
      errors.push(`hitbox ${i} has a box with no centre or size.`);
      continue;
    }
    const r = toGameRotation(rot.x * DEG, rot.y * DEG, rot.z * DEG);
    const zone: ClimbZone = { position: center, size, rotationY: r.y };
    if (r.x !== 0) zone.rotationX = r.x;
    if (r.z !== 0) zone.rotationZ = r.z;
    out.push(zone);
  }
}

/**
 * The studio's rotation, as the three angles the game's colliders want (radians in, radians out).
 *
 * The studio composes a box's rotation as R = Rz·Rx·Ry (three.js order 'ZXY'). `writeBasis`, which
 * the game's colliders and its mesher both use, builds R = Ry·Rx·Rz — its comment says the other
 * order, and the two agree only when at most one angle is non-zero. A tilted stair is exactly the
 * case where they do not: handed over unchanged it collided in a different pose from the one
 * the author placed and saw. So the same rotation matrix is rebuilt in the studio's order and the
 * angles that produce it in the game's order are read back off it.
 */
export function toGameRotation(rx: number, ry: number, rz: number): { x: number; y: number; z: number } {
  if (rx === 0 && rz === 0) return { x: 0, y: ry, z: 0 };
  const cx = simCos(rx), sx = simSin(rx), cy = simCos(ry), sy = simSin(ry), cz = simCos(rz), sz = simSin(rz);
  // R = Rz * Rx * Ry, row-major.
  const m11 = cz * cy - sz * sx * sy;
  const m13 = cz * sy + sz * sx * cy;
  const m21 = sz * cy + cz * sx * sy;
  const m22 = cz * cx;
  const m23 = sz * sy - cz * sx * cy;
  const m31 = -cx * sy;
  const m33 = cx * cy;
  // Read R = Ry * Rx * Rz back off it (three.js 'YXZ').
  const x = Math.asin(-Math.max(-1, Math.min(1, m23)));
  if (Math.abs(m23) < 0.9999999) return { x, y: Math.atan2(m13, m33), z: Math.atan2(m21, m22) };
  return { x, y: Math.atan2(-m31, m11), z: 0 };
}

/** The yaw that looks from `from` at the middle of the bounds. Forward at yaw is (-sin, -cos). */
function readBox(v: unknown): MapDef['navBounds'] | null {
  if (!isObject(v)) return null;
  const min = readVec(v['min']);
  const max = readVec(v['max']);
  return min === null || max === null ? null : { min, max };
}

const DEG = Math.PI / 180;

/** `#rrggbb` to the number `MapDef` holds, or null. */
function readColor(v: unknown): number | null {
  if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) return null;
  return parseInt(v.slice(1), 16);
}

interface MaterialLookup {
  (key: unknown): MaterialKey | null;
  /** Writes one error per unmapped studio material, with how many things use it. */
  report(): void;
}

function materialResolver(map: Readonly<Record<string, MaterialKey>>, errors: string[]): MaterialLookup {
  const unmapped = new Map<string, number>();
  const lookup = ((key: unknown): MaterialKey | null => {
    if (typeof key !== 'string') return null;
    if (GAME_MATERIALS.has(key)) return key as MaterialKey;
    const mapped = map[key];
    if (mapped !== undefined && GAME_MATERIALS.has(mapped)) return mapped;
    unmapped.set(key, (unmapped.get(key) ?? 0) + 1);
    return null;
  }) as MaterialLookup;
  lookup.report = () => {
    for (const [key, uses] of unmapped) errors.push(`material "${key}" has no game material (${uses} uses).`);
  };
  return lookup;
}

function readBrushes(raw: unknown, material: MaterialLookup, errors: string[]): Brush[] {
  const out: Brush[] = [];
  if (!Array.isArray(raw)) return out;
  raw.forEach((b: unknown, i) => {
    if (!isObject(b)) return;
    const position = readVec(b['position']);
    const size = readVec(b['size']);
    const rotationY = num(b['rotationY']) ?? 0;
    const mat = material(b['material']);
    if (position === null || size === null) {
      errors.push(`brush ${i} has no position or size.`);
      return;
    }
    if (mat === null) return; // already counted by the resolver
    const rotation = toGameRotation(num(b['rotationX']) ?? 0, rotationY, num(b['rotationZ']) ?? 0);
    const brush: Brush = { position, size, rotationY: rotation.y, material: mat };
    if (rotation.x !== 0) brush.rotationX = rotation.x;
    if (rotation.z !== 0) brush.rotationZ = rotation.z;
    if (b['solid'] === false) brush.solid = false;
    if (b['shadows'] === false) brush.shadows = false;
    const layer = num(b['layer']);
    if (layer !== null && layer > 0) brush.layer = Math.min(8, Math.round(layer));
    const uv = num(b['uvScale']);
    if (uv !== null && uv > 0) brush.uvScale = uv;
    // The studio's invisible wall: not drawn, and only a walker feels it.
    if (b['playerOnly'] === true) {
      brush.hidden = true;
      brush.seeThrough = true;
      brush.shadows = false;
    }
    out.push(brush);
  });
  return out;
}

/**
 * Every colliding hitbox box as a `hidden` brush.
 *
 * Rotations arrive in degrees and leave in radians; the studio's order is the game's (Z X Y),
 * so there is no reordering. A hitbox that does not collide (`solid: false`, or a trigger) is
 * counted in a warning rather than dropped silently, and a repeated box is dropped because two
 * identical colliders are one wall.
 */
function readHitboxes(
  raw: unknown,
  material: MaterialLookup,
  warnings: string[],
  errors: string[],
  climb: ClimbZone[],
  cover: CoverBoxLit[],
): Brush[] {
  const out: Brush[] = [];
  if (!Array.isArray(raw)) return out;
  const seen = new Set<string>();
  let nonSolid = 0;
  let triggers = 0;
  let doors = 0;
  let duplicates = 0;
  raw.forEach((h: unknown, i) => {
    if (!isObject(h)) return;
    const tag = typeof h['tag'] === 'string' ? h['tag'] : 'wall';
    if (CLIMB_TAGS.has(tag) && h['solid'] !== false) {
      readClimbZones(h, i, climb, errors);
      return;
    }
    if (!COLLIDING_TAGS.has(tag)) {
      triggers++;
      return;
    }
    if (h['solid'] === false) {
      nonSolid++;
      return;
    }
    if (tag === 'door') doors++;
    // A hitbox the studio lets bullets and sight through is a window: it stops a walker only.
    const seeThrough = h['bulletBlock'] === false && h['sightBlock'] === false;
    const boxes = h['boxes'];
    if (!Array.isArray(boxes) || boxes.length === 0) {
      errors.push(`hitbox ${i} has no boxes.`);
      return;
    }
    for (const box of boxes) {
      if (!isObject(box)) continue;
      const center = readTriple(box['center']);
      const size = readTriple(box['size']);
      const rot = readTriple(box['rotationDeg']) ?? { x: 0, y: 0, z: 0 };
      const mat = material(box['material'] ?? h['material']);
      if (center === null || size === null) {
        errors.push(`hitbox ${i} has a box with no centre or size.`);
        continue;
      }
      if (mat === null) continue;
      const key = `${seeThrough ? 's' : 'w'}|` + [center.x, center.y, center.z, size.x, size.y, size.z, rot.x, rot.y, rot.z].map((n) => n.toFixed(3)).join('|');
      if (seen.has(key)) {
        duplicates++;
        continue;
      }
      seen.add(key);
      const rotation = toGameRotation(rot.x * DEG, rot.y * DEG, rot.z * DEG);
      const brush: Brush = { position: center, size, rotationY: rotation.y, material: mat, hidden: true, shadows: false };
      if (seeThrough) brush.seeThrough = true;
      if (rotation.x !== 0) brush.rotationX = rotation.x;
      if (rotation.z !== 0) brush.rotationZ = rotation.z;
      if (tag === 'cover') cover.push(brush);
      out.push(brush);
    }
  });
  if (nonSolid > 0) warnings.push(`${nonSolid} hitboxes marked not solid were left out.`);
  if (triggers > 0) warnings.push(`${triggers} trigger hitboxes were left out; the game does not read them.`);
  if (doors > 0) warnings.push(`${doors} door hitboxes are imported as fixed walls; the game cannot open them yet.`);
  if (duplicates > 0) warnings.push(`${duplicates} identical hitbox boxes were merged.`);
  return out;
}

interface ObjectsResult {
  models: ModelDef[];
  props: PropDef[];
  spawns: SpawnZone[];
  objectives: ObjectiveDef[];
  supply: SupplyPointDef[];
}

function readObjects(raw: unknown, warnings: string[], errors: string[]): ObjectsResult {
  const out: ObjectsResult = { models: [], props: [], spawns: [], objectives: [], supply: [] };
  if (!Array.isArray(raw)) return out;
  const skippedKinds = new Map<string, number>();
  let noFile = 0;
  const supply: SupplyPointDef[] = [];
  let bombSpawns = 0;
  let attackersBomb: Vec3Lit | null = null;

  raw.forEach((o: unknown, i) => {
    if (!isObject(o)) return;
    const type = typeof o['type'] === 'string' ? o['type'] : '';
    const position = readTriple(o['position']);
    if (position === null) {
      errors.push(`object ${i} ("${String(o['name'])}") has no position.`);
      return;
    }
    const rot = readTriple(o['rotationDeg']) ?? { x: 0, y: 0, z: 0 };
    const yaw = rot.y * DEG;
    const radius = num(o['radius']);
    const label = typeof o['label'] === 'string' ? o['label'] : '';

    switch (type) {
      case 'custom_model': {
        const url = typeof o['bakedUrl'] === 'string' && o['bakedUrl'] !== '' ? o['bakedUrl'] : o['modelUrl'];
        const scale = readTriple(o['scale']);
        if (typeof url !== 'string' || url === '' || scale === null) {
          noFile++;
          return;
        }
        out.models.push({ url: gameModelUrl(url), position, rotationDeg: rot, scale });
        return;
      }
      case 'spawn_alpha':
      case 'spawn_bravo':
        out.spawns.push({ team: type === 'spawn_alpha' ? 'A' : 'B', position, facingYaw: yaw, radius: radius ?? 6 });
        return;
      case 'spawn_ffa':
        // Free-for-All only, which is what the author drew it for: `SpawnSelector.eligible`
        // keeps an FFA zone out of a team mode, so these may sit anywhere, including the
        // middle and the far side, without becoming a place Alpha can be born in Domination.
        out.spawns.push({ team: 'FFA', position, facingYaw: yaw, radius: radius ?? 6 });
        return;
      case 'flag':
      case 'bomb_zone': {
        // The circle is on the ground (`groundY`, when the author set one); the marker stands where
        // the object was placed. The game captures on the circle and draws the flag above it.
        const groundY = num(o['groundY']);
        const ground = groundY ?? position.y;
        const def: ObjectiveDef = {
          id: `${type === 'flag' ? 'flag' : 'bombsite'}_${slug(label, out.objectives.length)}`,
          kind: type === 'flag' ? 'flag' : 'bombsite',
          position: { x: position.x, y: ground, z: position.z },
          radius: radius ?? (type === 'flag' ? 4 : 5),
          label: label.slice(0, 2),
        };
        if (position.y - ground > 0.05) def.markerHeight = round3(position.y - ground);
        out.objectives.push(def);
        return;
      }
      case 'bomb_spawn': {
        // Search & Destroy's attackers play from the Bravo end in every round: the sides swap
        // ends and the role together (`SearchAndDestroy.resetRound`). So one point is all the
        // game can use, and a spawn drawn for the other end is never reached.
        bombSpawns++;
        if (o['team'] === 'B') attackersBomb ??= { x: position.x, y: num(o['groundY']) ?? position.y, z: position.z };
        return;
      }
      case 'supply_point':
        addSupplyPoint(out.props, supply, `supply_${supply.length + 1}`, position.x, position.y, position.z, yaw, radius ?? 2.5);
        return;
      default:
        skippedKinds.set(type, (skippedKinds.get(type) ?? 0) + 1);
    }
  });

  out.supply = supply;
  if (attackersBomb !== null) {
    out.objectives.push({ id: 'snd_bomb', kind: 'bombspawn', position: attackersBomb, radius: 1, label: 'X' });
  } else if (bombSpawns > 0) {
    warnings.push('There is no Bravo bomb spawn, so Search & Destroy works out where the bomb starts.');
  }
  if (noFile > 0) warnings.push(`${noFile} models have no file (they were made in the studio, not loaded) and were left out.`);
  for (const [kind, n] of skippedKinds) warnings.push(`${n} objects of type "${kind}" are studio placeholders and were left out.`);
  const ids = out.objectives.map((o) => o.id);
  if (new Set(ids).size !== ids.length) errors.push(`two objectives share a label (${ids.join(', ')}); give each flag and bomb site its own.`);
  return out;
}

/** `/models/props/x.glb` in the studio is `/models/studio/props/x.glb` in the game. */
export function gameModelUrl(studioUrl: string): string {
  return studioUrl.startsWith('/models/') ? STUDIO_MODEL_ROOT + studioUrl.slice('/models'.length) : studioUrl;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function slug(label: string, fallback: number): string {
  const s = label.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  return s === '' ? String(fallback + 1) : s;
}

interface EnvironmentResult {
  lights: LightDef[];
  ambient: MapDef['ambient'];
}

function readEnvironment(raw: unknown, bounds: MapDef['navBounds'] | null, errors: string[]): EnvironmentResult | null {
  if (!isObject(raw)) {
    errors.push('the file has no environment block. Open the map in the studio, set the sky, light and fog, and save it again.');
    return null;
  }
  const fog = isObject(raw['fog']) ? raw['fog'] : {};
  const hemi = isObject(raw['hemisphere']) ? raw['hemisphere'] : {};
  const sky = isObject(raw['sky']) ? raw['sky'] : {};
  const disc = isObject(sky['disc']) ? sky['disc'] : {};
  const sun = isObject(raw['sun']) ? raw['sun'] : {};

  const need = <T>(value: T | null, what: string): T => {
    if (value === null) errors.push(`environment: ${what} is missing or invalid.`);
    return value as T;
  };
  const fogColor = need(readColor(fog['color']), 'fog.color');
  const fogNear = need(num(fog['near']), 'fog.near');
  const fogFar = need(num(fog['far']), 'fog.far');
  const skyColor = need(readColor(hemi['skyColor']), 'hemisphere.skyColor');
  const groundColor = need(readColor(hemi['groundColor']), 'hemisphere.groundColor');
  const hemiIntensity = need(num(hemi['intensity']), 'hemisphere.intensity');
  const zenith = need(readColor(sky['zenith']), 'sky.zenith');
  const falloff = need(num(sky['falloff']), 'sky.falloff');
  const discColor = need(readColor(disc['color']), 'sky.disc.color');
  const sizeDeg = need(num(disc['sizeDeg']), 'sky.disc.sizeDeg');
  const glowDeg = need(num(disc['glowDeg']), 'sky.disc.glowDeg');
  const discIntensity = need(num(disc['intensity']), 'sky.disc.intensity');
  const sunColor = need(readColor(sun['color']), 'sun.color');
  const sunIntensity = need(num(sun['intensity']), 'sun.intensity');
  const direction = need(readVec(sun['direction']), 'sun.direction');
  if (bounds === null || errors.length > 0) return null;
  if (fogFar <= fogNear) {
    errors.push('environment: fog.far must be beyond fog.near.');
    return null;
  }

  // The shadow frustum has to clear the half-diagonal of the playable box or a far corner drops
  // out of the shadow map; that is Dunes' own note on `shadowExtent`.
  const halfX = (bounds.max.x - bounds.min.x) / 2;
  const halfZ = (bounds.max.z - bounds.min.z) / 2;
  const shadowExtent = Math.ceil(Math.hypot(halfX, halfZ));
  return {
    lights: [
      { kind: 'hemisphere', skyColor, groundColor, intensity: hemiIntensity },
      { kind: 'directional', color: sunColor, intensity: sunIntensity, direction, castShadow: true, shadowExtent },
    ],
    ambient: {
      skyColor,
      groundColor,
      fogColor,
      fogNear,
      fogFar,
      sky: {
        zenith,
        falloff,
        disc: { color: discColor, sizeDeg, glowDeg, intensity: discIntensity },
        // The studio has no cloud control, so a studio map gets fair-weather ones. Coloured by its
        // own sky light, which is what lights a cloud: a night map's come out dark by themselves.
        clouds: { color: skyColor, coverage: 0.5, opacity: 0.9 },
      },
    },
  };
}
//#endregion
