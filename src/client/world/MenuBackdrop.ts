// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { logger } from '../../shared/core/Log';
import type { ShadowQuality } from '../../shared/meta/SaveData';
import { findMap } from '../../shared/modes/ModeRegistry';
import { DEFAULT_MOVEMENT_CONFIG } from '../../shared/player/MovementConfig';
import type { LaneDef, MapDef, Vec3Lit } from '../../shared/world/maps/types';
import { loadMapCollision } from '../../shared/world/MapLoader';
import type { ProceduralTextures } from '../engine/ProceduralTextures';
import { gpuWarmup } from '../engine/GpuWarmup';
import { shadowStage } from '../engine/ShadowStage';
import type { CharacterAssetService } from '../characters/CharacterAssetService';
import { MapBuildQueue } from './MapBuildQueue';
import { navCache } from './NavCache';
import { MapDressing } from './MapDressing';
import { applyAmbient, type LoadedMap } from './MapRender';
import { MenuSkirmish } from './MenuSkirmish';
import { Particulate } from './Particulate';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export interface MenuBackdropDeps {
  readonly scene: THREE.Scene;
  readonly textures: ProceduralTextures;
  readonly shadowQuality: () => ShadowQuality;
  /** The skins, for the skirmish's bodies (E). The same service the match draws from. */
  readonly characterAssets: CharacterAssetService;
  readonly anisotropy: () => number;
}

interface Dolly {
  readonly kind: 'dolly';
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  /** Unit direction from `a` toward the lane centre, on the ground. */
  readonly dx: number;
  readonly dz: number;
  /** The collision-free length the camera may travel from `a`; 0 is the hold. */
  readonly run: number;
  /** The lane's own heading, so the camera looks where a player walking it would. */
  readonly yaw: number;
  /** The lane's name, for the log. */
  readonly lane: string;
}

/** The fallback: a circle above the lane's centre, looking at it. */
interface Orbit {
  readonly kind: 'orbit';
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly height: number;
  readonly radius: number;
  readonly lane: string;
}

type CameraPath = Dolly | Orbit;

/** Where the picture is taken from, and what it looks at. */
interface Vista {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly tx: number;
  readonly ty: number;
  readonly tz: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const log = logger('backdrop');

/** The player's eye above the ground it stands on (`PlayerSnapshot.eyeHeight`). */
const EYE_HEIGHT = 1.65;
/** A cinematic lens, wider than the rig's default is not; narrower than the ADS is. */
const FOV_DEG = 62;
/** Metres per second along the lane. A walk is 2.5; this is a push. */
const DOLLY_SPEED = 0.55;
/** The slow look left and right, degrees either side of the lane and seconds per cycle. */
const SWAY_DEG = 2.5;
const SWAY_PERIOD_S = 14;
/** A slight downward pitch reads as a person; level reads as a survey. Radians. */
const PITCH = -0.035;
/** The collision probe: a standing capsule, sampled along the lane. */
const PROBE_STEP = 0.25;
const PROBE_RADIUS = 0.3;
const PROBE_HEIGHT = 1.8;
/** Below this many free metres a lane is not a dolly, and the orbit is tried. */
const MIN_RUN = 4;
/** The orbit's seconds per revolution. */
const ORBIT_PERIOD_S = 90;
/** Heights above the lane centre and radii around it, tried in order for a free circle. */
const ORBIT_RINGS: readonly Readonly<{ height: number; radius: number }>[] = [
  { height: 5, radius: 7 },
  { height: 7, radius: 10 },
  { height: 9, radius: 13 },
  { height: 12, radius: 16 },
];
/** Samples around the circle the probe checks. */
const ORBIT_SAMPLES = 24;

/** The picture's stand-off from the lane's centre, metres, and its lift over eye height. */
/** Of one menu frame, how long may go on uploading the backdrop's textures. */
const UPLOAD_BUDGET_MS = 8;

/**
 * Frames between a map being asked for and its navmesh being baked.
 *
 * The bake is ~190 ms on Crownstone and cannot be chunked. It used to run inside `prepare`,
 * on the frame the caller asked on — which is the splash's, under the logo, and then the one
 * the menu is first painted on. Neither may carry it (the human, 2026-12-15: *"the logo and
 * the sound have to run perfectly smooth"*). It goes a few frames later instead: the build
 * queue is already chunking by then, the menu is up and composited, and the fight that needs
 * the grid does not start until the map is adopted, hundreds of frames after that.
 */
const NAV_BAKE_DELAY_FRAMES = 8;

/**
 * A map at least this wide is looked at from the air, going round its middle: a walk down one
 * street of Crownstone (120 m) showed a fountain and little else (the human, 2026-12-15). The
 * arenas, 80 m and under, keep the walk.
 */
const AERIAL_MIN_WIDTH = 100;
/** The aerial circle, as shares of the map's width: how far out, and how high. */
const AERIAL_RADIUS = 0.41;
const AERIAL_HEIGHT = 0.19;
/**
 * The menu's buttons stand down the right side, so the middle of the free screen is left of
 * the middle of the frame. The lens is shifted by this share of the width, which moves the map
 * over without turning the camera.
 */
const AERIAL_SHIFT = 0.12;
const AERIAL_LANE = 'THE WHOLE MAP';

const VISTA_BACK = 14;
const VISTA_LIFT = 0.6;
//#endregion

// ===================================== CLASS MenuBackdrop ===================================== \\
//#region Class MenuBackdrop
/**
 * The menu's backdrop: a world that is not a match (M15, A3).
 *
 * The main menu's left half is the game's own renderer drawing a real map — one of the real
 * maps, rolled by `Game` on the way into the menu (M17, C2; it was the solo picker's map
 * until then) — with the camera on a slow dolly along one of the map's authored lanes at eye
 * height. It is the brief's "cinematic
 * background video" answered without a video (decision 1: no video asset exists and none is
 * wanted at 5–20 MB against a 391 kB client), and it is the whole of the backdrop for Phase
 * A; the bodies and the shooting are Phase E — `MenuSkirmish`, below — on E's numbers.
 *
 * ## What this is, and is not
 *
 * The world is a `LoadedMap` (mesh, lights, sky — the map's own root) plus `applyAmbient` and
 * the map's particulate, and a camera this class moves. That is the same three things
 * `MatchWorld` puts in the scene before it builds a player into them — which is why the
 * map's half of `dispose` is one `scene.remove` and one `LoadedMap.dispose`, the same two
 * lines `MatchWorld.dispose` ends with.
 *
 * On that map, when `combat` is on (Phase E), a `MenuSkirmish`: a bots-only deathmatch on the
 * shared simulation, stepped from the loop's fixed step through `simulate` and drawn through
 * the dolly's camera. It is still **no `Match`** in `ClientMatch`'s sense — no player, no HUD,
 * no audio, no netcode — and it is on a bus of its own, so nothing that listens to the game's
 * bus hears a shot fired behind the menu. `combat` off is Phase A's backdrop exactly, which is
 * the fallback E's numbers were measured against.
 *
 * ## Built the way §6.5 builds
 *
 * Through its own `MapBuildQueue` — the chunked builder at its 5 ms budget, pumped from the
 * render pass — so a map that costs seconds of mesh construction arrives over a couple of
 * hundred frames while the menu is already up, rather than as a stall on the first one. Its
 * own instance rather than `Game`'s: that queue's `onComplete` reports readiness to a server
 * for a match being prepared, and the arena is `MATCH`, where this class has already been
 * disposed. Two queues never pump on the same frame; if they ever did, the cost would be
 * 10 ms rather than 5, and both budgets are checked after the chunk.
 *
 * ## One map in the scene, ever
 *
 * `MatchWorld` adds its map to the same `THREE.Scene`. So `Game.buildWorld` disposes this
 * before it constructs one, and `MENU`'s `enter` prepares it again on the way back — a fresh
 * roll, since there is nothing here to keep. A world outside the state the state machine
 * builds worlds for is a new thing, and this
 * is the whole of the rule that keeps it from being two: the backdrop exists only while
 * `Game.world` is null, and `buildWorld` is the one place that makes it non-null.
 *
 * ## The dolly, and the wall it does not go through
 *
 * A lane's end to its centre at eye height is a straight line the bots walk, and on the three
 * shipped maps it is a street or a hall. It is still checked: at adoption the segment is
 * sampled every 25 cm with a standing capsule against the map's own `CollisionWorld`, and the
 * dolly runs over the collision-free prefix only. **Every lane, from either end** (M17, C2):
 * the middle lane alone was the rule until Dunes' middle lane turned out to begin inside a
 * wall at eye height — run 0.0 m, a camera that held and swayed for as long as the menu was
 * up, which was the report "the DUNES camera is static". The spine's longer end wins while it
 * runs at all, else the longest run on any lane. A map on
 * which no lane runs `MIN_RUN` gets an **orbit** instead — a slow circle above the lane's
 * centre, looking down at it, at the first of a few heights and radii whose whole circle the
 * probe finds free — so no map can hold a still camera again; only a map with no free lane
 * *and* no free circle falls back to the hold and the sway.
 */
export class MenuBackdrop {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly deps: MenuBackdropDeps;
  private readonly queue: MapBuildQueue;
  private readonly camera = new THREE.PerspectiveCamera(FOV_DEG, 1, 0.1, 400);

  private map: LoadedMap | null = null;
  /** Built, and waiting for its model files and their textures before it is shown. */
  private pending: MapDressing | null = null;
  /** The scenery of the map on screen. */
  private dressing: MapDressing | null = null;
  private particulate: Particulate | null = null;
  private cameraPath: CameraPath | null = null;
  /**
   * The fight on the map (E), or null with `combat` off or no map yet. Rebuilt with the next
   * seed when its match is over.
   */
  private skirmish: MenuSkirmish | null = null;
  /** The map whose navmesh the fight still needs, and the frames left before it is baked. */
  private navWanted: MapDef | null = null;
  private navDueIn = 0;
  /** Consecutive skirmishes deal different decks and fight different fights. */
  private skirmishesBuilt = 0;
  /**
   * Whether the map behind the menu carries the fight (E). On by default; a console can turn
   * it off (`__p7.game.backdrop.combat = false`) for the isolation half of a measurement,
   * and the flag is the switch the phase ships behind: off is Phase A's dolly alone.
   */
  combat = true;
  /** Seconds since the map was adopted; the dolly and the sway run on it. */
  private elapsed = 0;
  /** The map asked for, whether built, building or waiting. */
  private wantedMapId = '';
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(deps: MenuBackdropDeps) {
    this.deps = deps;
    this.queue = new MapBuildQueue({
      textures: deps.textures,
      shadowQuality: deps.shadowQuality,
      onComplete: (mapId) => {
        const built = this.queue.take(mapId);
        if (built === null) return;
        this.dress(built);
      },
    });
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /** The map on screen, building, or waiting; empty when there is none. */
  get mapId(): string {
    return this.wantedMapId;
  }

  /** Whether a map is in the scene right now. */
  get ready(): boolean {
    return this.map !== null;
  }

  /**
   * The built world, or null while there is none.
   *
   * Here for the picture probe, which adds the map's model files to this root. The menu
   * itself does not load them -- behind a menu they would be megabytes for a backdrop -- but
   * a picture of a map without its scenery is a picture of a different map, and on map 1,
   * which is almost entirely models, it is a picture of an empty field.
   */
  get world(): LoadedMap | null {
    return this.map;
  }

  /**
   * Ask for `mapId` behind the menu.
   *
   * Idempotent for the map already shown or already building; a different id disposes what
   * is there and starts the new build. An id the registry does not know is logged and
   * ignored — the menu is fine with a bare canvas, and a throw here would take the menu
   * with it.
   */
  prepare(mapId: string): void {
    if (mapId === this.wantedMapId) return;
    let entry;
    try {
      entry = findMap(mapId);
    } catch {
      log.warn(`no map "${mapId}" to draw behind the menu.`);
      return;
    }
    this.release();
    this.wantedMapId = mapId;
    // Asked for, not done: see `NAV_BAKE_DELAY_FRAMES`. Nothing is owed for a map the page has
    // already baked, which is every map after the first menu it was shown on -- and, since the
    // cache is shared with the match (2026-12-20), every map that has been played.
    if (this.combat && navCache.lookup(entry.def, DEFAULT_MOVEMENT_CONFIG) === null) {
      this.navWanted = entry.def;
      this.navDueIn = NAV_BAKE_DELAY_FRAMES;
    }
    this.queue.start(mapId);
  }

  /**
   * One fixed simulation step, from the loop's `sim` while there is no world (E): the fight
   * advances on the same clock a match does. Nothing to do without a map or with `combat` off;
   * a finished fight is replaced here, on the step that found it over.
   */
  simulate(): void {
    const map = this.map;
    if (map === null) return;
    if (!this.combat) {
      this.dropSkirmish();
      return;
    }
    if (this.skirmish?.isOver === true) this.dropSkirmish();
    const fight = this.skirmish ?? this.buildSkirmish(map);
    fight.step();
  }

  /**
   * One render frame's worth: pump the build, move the camera, drift the motes — and, with a
   * fight on, pose its bodies between sim steps and advance its effects.
   *
   * Returns the camera to render the scene through, or null while nothing is built yet —
   * the caller clears the canvas in that case, exactly as it did before this class existed.
   */
  frame(dt: number, aspect: number, alpha = 1): THREE.PerspectiveCamera | null {
    this.queue.pump();
    this.serviceNav();
    this.serviceDressing();
    const map = this.map;
    if (map === null) return null;

    this.elapsed += dt;
    const path = this.cameraPath;
    const shifted = path !== null && path.lane === AERIAL_LANE;
    const cam = this.reprojected(aspect, shifted ? AERIAL_SHIFT : 0);

    if (path !== null && path.kind === 'dolly') placeDollyCamera(cam, path, this.elapsed);
    else if (path !== null) placeOrbitCamera(cam, path, this.elapsed);

    // The same call the match makes, on the same clock: decoration rides the render dt.
    this.particulate?.update(cam.position.x, cam.position.y, cam.position.z, dt);
    this.skirmish?.render(alpha, dt, cam);
    return cam;
  }

  /**
   * A still camera for the map's picture (M17, C3; the human's note on Dunes): on the spine
   * lane, a little before the centre, looking through it — *"where you see the centre and the
   * houses hiding behind it"* — rather than the dolly's view up a side street. Null until the
   * map is in the scene. `scripts/map-thumbs.mjs`'s page renders through this.
   */
  vistaCamera(aspect: number): THREE.PerspectiveCamera | null {
    const map = this.map;
    if (map === null) return null;
    const cam = this.reprojected(aspect);
    const v = planVista(map);
    cam.position.set(v.x, v.y, v.z);
    cam.lookAt(v.tx, v.ty, v.tz);
    return cam;
  }

  /** Take the map out of the scene and off the GPU. Safe to call with nothing built. */
  dispose(): void {
    this.release();
    this.wantedMapId = '';
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * The skirmish's navmesh, baked here rather than on the frame the map lands (E).
   *
   * A bake is ~230 ms on Foundry and ~190 ms on Crownstone, and cannot be chunked, so it goes
   * where a stall is not seen: `NAV_BAKE_DELAY_FRAMES` after the map is asked for, which is
   * still long before the map's first frame, and once per map per page. It is *not* on the
   * frame it is asked on any more — that frame is the splash's or the menu's first, and both
   * are frames the player is waiting on. Against a `loadMapCollision` of the same def rather
   * than the built map's collision —
   * the same geometry, so the same grid, and exactly how the server's `MapBakery` bakes at
   * boot before any match wraps it. Measured before this: a 475 ms frame as the map appeared.
   */
  /** One frame of the wait before the bake, and the bake on the frame it runs out. */
  private serviceNav(): void {
    const def = this.navWanted;
    if (def === null) return;
    if (this.navDueIn > 0) {
      this.navDueIn -= 1;
      return;
    }
    this.navWanted = null;
    this.bakeNav(def);
  }

  /**
   * The bake, into the page's cache rather than one of this object's own (2026-12-20).
   *
   * The collision world is built here only on a miss, and `NavCache.take` reads it only on a
   * miss too -- so a map the page has already baked costs nothing at all, not even the load.
   */
  private bakeNav(def: MapDef): void {
    if (navCache.lookup(def, DEFAULT_MOVEMENT_CONFIG) !== null) return;
    navCache.take(def, loadMapCollision(def).collision, DEFAULT_MOVEMENT_CONFIG);
  }

  /** The one camera, re-projected only when the aspect it is asked for has changed. */
  private reprojected(aspect: number, shift = 0): THREE.PerspectiveCamera {
    const cam = this.camera;
    const offset = shift * cam.filmGauge * Math.min(aspect, 1);
    if (cam.aspect !== aspect || cam.filmOffset !== offset) {
      cam.filmOffset = offset;
      cam.aspect = aspect;
      cam.updateProjectionMatrix();
    }
    return cam;
  }

  /**
   * Read the map's models into it before anybody sees it. A map shown as it was built, with
   * its buildings and trees never arriving, looks broken (the human, 2026-12-15).
   */
  private dress(built: LoadedMap): void {
    if ((built.def.models?.length ?? 0) === 0) {
      this.adopt(built);
      return;
    }
    this.pending = new MapDressing(built);
  }

  /** A few textures a frame, so the menu does not freeze, then the map is shown. */
  private serviceDressing(): void {
    const pending = this.pending;
    if (pending === null) return;
    pending.pump(UPLOAD_BUDGET_MS);
    if (!pending.done) return;
    this.pending = null;
    this.dressing = pending;
    this.adopt(pending.map);
  }

  private adopt(built: LoadedMap): void {
    const scene = this.deps.scene;
    this.map = built;
    scene.add(built.root);
    // The rolled map behind the menu is as static as a match's is.
    shadowStage.register(built.root, 'static');
    applyAmbient(scene, built.def);
    // A new light setup for everything in the scene: prepared before it is first drawn.
    gpuWarmup.requestScene();
    const particulateDef = built.def.particulate;
    this.particulate = particulateDef === undefined ? null : new Particulate(particulateDef);
    if (this.particulate !== null) built.root.add(this.particulate.points);

    this.cameraPath = planCameraPath(built);
    this.elapsed = 0;
    log.info(`${built.def.name} behind the menu: ${describeCameraPath(this.cameraPath)}`);
  }

  private buildSkirmish(map: LoadedMap): MenuSkirmish {
    // A fight never starts on a grid that was never baked: if the wait has not run out by
    // the time the map lands, it runs out here, where the alternative is `MenuSkirmish`
    // baking its own on this same frame for the same cost.
    this.navDueIn = 0;
    this.serviceNav();
    const mapEntry = findMap(map.def.id);
    const built = new MenuSkirmish({
      scene: this.deps.scene,
      map,
      mapEntry,
      characterAssets: this.deps.characterAssets,
      anisotropy: this.deps.anisotropy,
      seed: 0x4e5a_1000 + this.skirmishesBuilt++,
      nav: navCache.lookup(map.def, DEFAULT_MOVEMENT_CONFIG) ?? undefined,
    });
    // It baked its own only if the line above handed it nothing; either way the page keeps it.
    navCache.remember(map.def, DEFAULT_MOVEMENT_CONFIG, built.nav);
    this.skirmish = built;
    return built;
  }

  private dropSkirmish(): void {
    this.skirmish?.dispose();
    this.skirmish = null;
  }

  private release(): void {
    this.queue.cancel();
    // A map nobody is waiting for owes nobody a navmesh.
    this.navWanted = null;
    this.dropSkirmish();
    this.dressing?.dispose();
    this.dressing = null;
    this.pending?.dispose();
    this.pending?.map.dispose();
    this.pending = null;
    const map = this.map;
    if (map !== null) {
      this.deps.scene.remove(map.root);
      shadowStage.forget(map.root);
      this.particulate?.dispose();
      this.particulate = null;
      map.dispose();
      this.map = null;
    }
    this.cameraPath = null;
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * The camera's path: the longest free dolly on any lane from either end, else an orbit,
 * else the hold.
 *
 * Every lane by both ends — `a → center` and `b → center` — because a lane end can sit inside
 * geometry at eye height (Dunes' middle lane's `a` does), and the lane that is a street from
 * one end may be a wall from the other. The middle lane is preferred while either of its ends
 * runs: it is the one down the spine. A map with no lanes (the greybox) gets `spawns[0] →
 * navBounds' centre`, which is `ModePanel.measureLanes`' fallback for the same absence.
 */
function planCameraPath(map: LoadedMap): CameraPath {
  const aerial = aerialOrbit(map);
  if (aerial !== null) return aerial;

  const lanes = candidateLanes(map.def, map);
  const middle = middleLane(lanes);
  const { best, spine } = probeLanes(map, lanes, middle);

  if (spine !== null && spine.run >= MIN_RUN) return spine;
  if (best !== null && best.run >= MIN_RUN) return best;

  // No lane runs: a circle above the middle lane's centre, at the first ring the probe finds
  // free all the way round.
  if (middle !== undefined) {
    const orbit = probeOrbit(map, middle);
    if (orbit !== null) return orbit;
  }

  // The hold: the best lane's end, run 0, swaying.
  return best ?? probeDolly(map, 'MAP', { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
}

/** The wide circle over a large map's middle, or null for a map small enough to walk. */
function aerialOrbit(map: LoadedMap): Orbit | null {
  const b = map.navBounds;
  const width = Math.max(b.max.x - b.min.x, b.max.z - b.min.z);
  if (width < AERIAL_MIN_WIDTH) return null;
  return {
    kind: 'orbit',
    cx: (b.min.x + b.max.x) / 2,
    cy: 0,
    cz: (b.min.z + b.max.z) / 2,
    radius: width * AERIAL_RADIUS,
    height: width * AERIAL_HEIGHT,
    lane: AERIAL_LANE,
  };
}

/**
 * Every lane from both ends: the longest run anywhere, and the longest on the spine.
 *
 * The middle lane first — the one down the spine, the most of the map in one look — from
 * whichever end runs further; any lane only when the spine is blocked from both.
 */
function probeLanes(
  map: LoadedMap,
  lanes: readonly LaneDef[],
  middle: LaneDef | undefined,
): { best: Dolly | null; spine: Dolly | null } {
  let best: Dolly | null = null;
  let spine: Dolly | null = null;
  for (const lane of lanes) {
    for (const from of [lane.a, lane.b]) {
      const dolly = probeDolly(map, lane.name, from, lane.center);
      if (best === null || dolly.run > best.run) best = dolly;
      if (lane === middle && (spine === null || dolly.run > spine.run)) spine = dolly;
    }
  }
  return { best, spine };
}

/** Walk `from → toward` with a standing capsule; the run is the free prefix, 0 below `MIN_RUN`. */
function probeDolly(map: LoadedMap, lane: string, from: Vec3Lit, toward: Vec3Lit): Dolly {
  const dx0 = toward.x - from.x;
  const dz0 = toward.z - from.z;
  const length = Math.hypot(dx0, dz0);
  const dx = length > 0 ? dx0 / length : 0;
  const dz = length > 0 ? dz0 / length : 1;

  let run = freeRun(map, from, dx, dz, length);
  if (run < MIN_RUN) run = 0;

  return {
    kind: 'dolly',
    ax: from.x,
    ay: from.y,
    az: from.z,
    dx,
    dz,
    run,
    // three.js yaw: facing -Z is 0, and +X is -π/2. The direction (dx, dz) faces
    // atan2(-dx, -dz), which is the yaw a body walking the lane would carry.
    yaw: Math.atan2(-dx, -dz),
    lane,
  };
}

/**
 * How far a standing capsule gets from `origin` along `(dx, dz)` before it hits something.
 *
 * Sampled every `PROBE_STEP`, and the answer is the last *free* sample rather than the first
 * blocked one: the camera may stand where the probe stood, and nowhere past it.
 */
function freeRun(map: LoadedMap, origin: Vec3Lit, dx: number, dz: number, limit: number): number {
  let run = 0;
  for (let s = 0; s <= limit; s += PROBE_STEP) {
    const x = origin.x + dx * s;
    const z = origin.z + dz * s;
    if (map.collision.overlapCapsule(x, origin.y, z, PROBE_RADIUS, PROBE_HEIGHT)) break;
    run = s;
  }
  return run;
}

/**
 * The vista: from the spine lane's centre, walk toward each end with the standing capsule
 * and stand on the longer free side, `VISTA_BACK` back or as far as it runs, a little above
 * eye height, looking at the centre — so the centre and what stands beyond it fill the frame.
 * A map with no free run at all stands on the centre itself, looking along the lane.
 */
function planVista(map: LoadedMap): Vista {
  const lane = middleLane(candidateLanes(map.def, map));
  const c = lane?.center ?? { x: 0, y: 0, z: 0 };
  let best = { dx: 0, dz: 1, run: 0 };
  for (const end of [lane?.a, lane?.b]) {
    if (end === undefined) continue;
    const dx0 = end.x - c.x;
    const dz0 = end.z - c.z;
    const length = Math.hypot(dx0, dz0);
    if (length < 1e-3) continue;
    const dx = dx0 / length;
    const dz = dz0 / length;
    const run = freeRun(map, c, dx, dz, Math.min(length, VISTA_BACK + 2));
    if (run > best.run) best = { dx, dz, run };
  }
  const back = Math.max(0, Math.min(VISTA_BACK, best.run - 1));
  return {
    x: c.x + best.dx * back,
    y: c.y + EYE_HEIGHT + VISTA_LIFT,
    z: c.z + best.dz * back,
    // Through the centre and on: the point the same distance past it, at eye height.
    tx: c.x - best.dx * Math.max(back, 6),
    ty: c.y + EYE_HEIGHT,
    tz: c.z - best.dz * Math.max(back, 6),
  };
}

/** The first ring above the lane's centre whose whole circle a small capsule finds free. */
function probeOrbit(map: LoadedMap, lane: LaneDef): Orbit | null {
  const c = lane.center;
  for (const ring of ORBIT_RINGS) {
    let free = true;
    for (let i = 0; i < ORBIT_SAMPLES && free; i++) {
      const theta = (2 * Math.PI * i) / ORBIT_SAMPLES;
      const x = c.x + ring.radius * Math.cos(theta);
      const z = c.z + ring.radius * Math.sin(theta);
      // A capsule a metre tall centred on the camera's eye.
      if (map.collision.overlapCapsule(x, c.y + ring.height - 0.5, z, 0.4, 1.0)) free = false;
    }
    if (free) {
      return { kind: 'orbit', cx: c.x, cy: c.y, cz: c.z, height: ring.height, radius: ring.radius, lane: lane.name };
    }
  }
  return null;
}

/** The map's authored lanes, or one made from its first spawn and its bounds' centre. */
function candidateLanes(def: MapDef, map: LoadedMap): readonly LaneDef[] {
  const lanes = def.lanes;
  if (lanes !== undefined && lanes.length > 0) return lanes;
  const spawn: Vec3Lit = map.spawns[0]?.position ?? { x: 0, y: 0, z: 0 };
  const b = map.navBounds;
  return [
    {
      name: 'MAP',
      a: spawn,
      b: spawn,
      center: { x: (b.min.x + b.max.x) / 2, y: spawn.y, z: (b.min.z + b.max.z) / 2 },
    },
  ];
}

/** The spine: the lane down the middle of the list, which is the one down the map. */
function middleLane(lanes: readonly LaneDef[]): LaneDef | undefined {
  return lanes[Math.floor(lanes.length / 2)] ?? lanes[0];
}

/**
 * A cosine ease from `a` to the end of the run and back: no stop at either end, and
 * the same push-and-pull however long the run is.
 */
function placeDollyCamera(cam: THREE.PerspectiveCamera, d: Dolly, elapsed: number): void {
  const period = d.run > 0 ? (2 * d.run) / DOLLY_SPEED : 1;
  const s = d.run * (0.5 - 0.5 * Math.cos((2 * Math.PI * elapsed) / period));
  const sway = (SWAY_DEG * Math.PI) / 180 * Math.sin((2 * Math.PI * elapsed) / SWAY_PERIOD_S);
  cam.position.set(d.ax + d.dx * s, d.ay + EYE_HEIGHT, d.az + d.dz * s);
  cam.rotation.set(PITCH, d.yaw + sway, 0, 'YXZ');
}

/**
 * The orbit: a slow circle, the camera on it and its eye on the lane's centre a little
 * above the ground, so the street below is what fills the frame rather than the sky.
 */
function placeOrbitCamera(cam: THREE.PerspectiveCamera, d: Orbit, elapsed: number): void {
  const theta = (2 * Math.PI * elapsed) / ORBIT_PERIOD_S;
  cam.position.set(d.cx + d.radius * Math.cos(theta), d.cy + d.height, d.cz + d.radius * Math.sin(theta));
  cam.lookAt(d.cx, d.cy + EYE_HEIGHT, d.cz);
}

/** What the log says the camera is doing, and why it is not doing something better. */
function describeCameraPath(path: CameraPath): string {
  if (path.kind === 'orbit' && path.lane === AERIAL_LANE) {
    return `orbit over the whole map, ${path.radius.toFixed(0)} m out and ${path.height.toFixed(0)} m up.`;
  }
  if (path.kind === 'orbit') {
    return `orbit over ${path.lane}, ${path.radius} m out and ${path.height} m up ` +
      `(no lane runs ${MIN_RUN} m free at eye height).`;
  }
  if (path.run > 0) return `dolly along ${path.lane}, run ${path.run.toFixed(1)} m.`;
  return `held at ${path.lane} — no lane runs ${MIN_RUN} m free at eye height, and no free circle above it.`;
}
//#endregion
