/**
 * The objectives, as things you can see in the world (M7, brief S6.3).
 *
 * The brief asks for "objective capture progress rings, flag ownership indicators, dog tag
 * markers, bomb site indicators". Every one of those is a *world* object rather than a HUD
 * element, and that is a deliberate reading: a capture ring drawn on the HUD tells you a
 * number, and a capture ring drawn on the floor tells you **where to stand**. Domination is
 * decided by standing in the right circle, so the circle belongs on the ground.
 *
 * ## The icons over them, and who may be told what
 *
 * Each flag and bomb site also has an icon on the HUD that is seen through walls (`marks`, drawn
 * by `ui/ObjectiveMarkers`; the human, 2026-12-26). A flag, a site, a planted bomb and a bomb
 * lying on the floor are places both sides know. Two things are not, and no code path here hands
 * them over:
 *
 *  - **a carried bomb**. Its position is a living player's, and an icon that followed it through
 *    walls would be a wallhack on whoever picked it up.
 *  - **the other side's plant or defuse**. The stripes fill for the side doing it. Shown to the
 *    other one they would say where an enemy is standing before anybody had seen him.
 *
 * ## Cost
 *
 * Everything here is built once at construction and only ever *transformed* or recoloured
 * afterwards. Three flags is three poles, three banners and three rings — nine meshes with
 * shared geometry, updated by writing a scale and a colour. Dog tags come from a pool sized
 * to the roster, because a tag is dropped and collected several times a minute and allocating
 * a mesh per death is the kind of thing that shows up as a sawtooth in the heap harness.
 *
 * ## Why it reads the mode directly
 *
 * `MatchFeedback` and `MatchEquipment` are event-driven because what they present is
 * *momentary* — a hit, a flash, an explosion. Objective state is continuous: a flag is 40%
 * captured for a second and a half, and reconstructing that from events would mean mirroring
 * the mode's state machine here and keeping the two in step. So this asks the mode what is
 * true each frame, which is one source of truth rather than two.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { BotTeam } from '../shared/core/Vocabulary';
import * as THREE from 'three';
import type { GameBus } from '../shared/core/Events';
import type { GameMode } from '../shared/modes/GameMode';
import { BOMB_GLYPH, makeObjectiveMark, type MarkTone, type ObjectiveMark } from './ui/ObjectiveMarkers';
import { palette } from './ui/Palette';
import { shadowStage } from './engine/ShadowStage';
import { Domination } from '../shared/modes/Domination';
import { stackRate } from '../shared/modes/ObjectiveZone';
import { KillConfirmed } from '../shared/modes/KillConfirmed';
import { SearchAndDestroy } from '../shared/modes/SearchAndDestroy';
import type { ObjectiveZone } from '../shared/modes/ObjectiveZone';
import { Disposable } from '../shared/core/Disposable';
import type { GameModeId } from '../shared/modes/GameMode';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/**
 * What one mode puts on the map, and what it does with it every frame (§4.4).
 *
 * The five `instanceof` checks this replaces were spread over two methods, and the thing they
 * were really doing was choosing a **presenter** for the mode: Domination gets flags, Search &
 * Destroy gets sites and a bomb, Kill Confirmed gets a pool of tags, and the other three get
 * nothing at all. A `Record<GameModeId, …>` says that in one place and makes it exhaustive:
 * a seventh mode does not compile until somebody decides what it draws.
 *
 * Each entry still casts the mode to its own class once, on one line, because a table keyed by
 * id cannot narrow a type — and that is the honest cost of this shape rather than something
 * hidden by it. Three casts in three named places beats five `instanceof` in two methods,
 * because the compiler now checks the *set*.
 */
interface ObjectivePresenter {
  /** Called once, from the constructor. */
  readonly build: (self: MatchObjectives, mode: GameMode) => void;
  /** Called every frame, after the zones have been updated. */
  readonly update: (self: MatchObjectives, mode: GameMode) => void;
}

export interface MatchObjectivesDeps {
  readonly bus: GameBus;
  readonly scene: THREE.Scene;
  readonly mode: GameMode;
  readonly localTeam: BotTeam;
  /**
   * Whether this client is not told where a body is — dormant, anti-wallhack phase 1. Absent
   * offline, where every body is known.
   */
  readonly dormant?: (entityId: number) => boolean;
}

interface FlagVisual {
  readonly zone: ObjectiveZone;
  readonly group: THREE.Group;
  readonly banner: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  readonly ring: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  readonly progressRing: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  readonly mark: ObjectiveMark;
}

interface TagVisual {
  readonly group: THREE.Group;
  /**
   * The team-coloured part, and the only part whose colour changes (round 4, F3).
   *
   * The plate and the chain are lit steel shared by every tag; what says *whose* tag this is
   * is the emissive edge behind it. Keeping the two apart is what lets the object be solid and
   * still legible on Depot — see `buildTagPool`.
   */
  readonly edge: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  /** Hangs the plate off the chain, so the whole thing swings rather than spinning flat. */
  readonly hanger: THREE.Group;
  tagId: number;
  active: boolean;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/**
 * Neutral, friendly and enemy — read from the live palette (M8).
 *
 * These are `THREE.Color` inputs rather than CSS, which is the reason S6.3's "not just a CSS
 * filter" has teeth: a flag ring, a dog tag and a bomb light are *world geometry*, and no
 * amount of filtering the page would have touched them. Objective materials are rebuilt on
 * a palette change, which happens once, on a user gesture, outside a match tick.
 */
/** Height of a flag pole, metres. Tall enough to see over a container. */
const POLE_HEIGHT = 3.4;
/** Height of the banner over a bomb site, which has no pole. */
const SITE_BANNER_HEIGHT = 1.6;
/** How far above the flag, the banner or the bomb its icon hangs, metres. */
const MARK_CLEARANCE = 1.3;

/**
 * The capture fill's opacity band, and its beat (playtest round 5, F7).
 *
 * The old fill was a flat 0.85 — near enough opaque that it painted over the floor markings and
 * anybody standing on it, which is the *"flat opaque disc"* F7 reported. A band rather than a
 * single value because the disc pulses now, and the floor is what it is worth at its dimmest:
 * low enough to read the ground through, high enough to be unmistakable from across the map.
 *
 * `CAPTURE_STACK_FALLOFF` is `DEFAULT_ZONE_CONFIG.stackFalloff` restated, and it is a second
 * copy of a simulation number in a cosmetic file — which is deliberate and is the lesser of two
 * evils. Importing the config would put a mode's tuning into the renderer, and
 * `check-cosmetics` exists to keep that boundary; a decorative beat that is slightly wrong on
 * the day somebody retunes stacking is a wrong *animation rate*, not a wrong capture.
 */
const CAPTURE_FILL_MIN = 0.28;
const CAPTURE_FILL_MAX = 0.6;
/** Radians per second of pulse for a single attacker; multiplied by the stack rate. */
const CAPTURE_PULSE_HZ = 3.4;
const CAPTURE_STACK_FALLOFF = 0.6;
/**
 * How high a carried bomb rides above its carrier's feet, metres.
 *
 * Hip height on a standing body: high enough to read as carried rather than dropped, low
 * enough that it does not float over cover the carrier is crouched behind.
 */
const CARRY_HEIGHT = 0.95;

/**
 * A mode that puts nothing on the map: Team Deathmatch, Free-for-All and the range.
 *
 * A constant rather than a helper below the class, because `PRESENTERS` is a static field and
 * its initialiser runs when the class is defined -- a `const` further down the file is still
 * in its temporal dead zone at that moment.
 */
const NO_OBJECTIVES: ObjectivePresenter = {
  build: (): void => undefined,
  update: (): void => undefined,
};
//#endregion

// =================================== CLASS MatchObjectives ==================================== \\
//#region Class MatchObjectives
export class MatchObjectives extends Disposable {
  // ========================================== STATIC ========================================== \\
  //#region Static
  /**
   * Which presenter each mode gets. Exhaustive by construction: `satisfies` makes a missing
   * mode a compile error rather than a screen with nothing on it.
   *
   * Inside the class body because the entries reach the instance's own private builders --
   * a table at module scope could not, and making those builders public to feed it would be
   * the tail wagging the dog (R2).
   */
  private static readonly PRESENTERS = {
    TDM: NO_OBJECTIVES,
    FFA: NO_OBJECTIVES,
    RANGE: NO_OBJECTIVES,
    DOM: {
      build: (self: MatchObjectives, mode: GameMode): void => {
        for (const zone of (mode as Domination).zones) self.flags.push(self.buildFlag(zone, true));
      },
      update: (): void => undefined,
    },
    SND: {
      build: (self: MatchObjectives, mode: GameMode): void => {
        for (const site of (mode as SearchAndDestroy).sites) self.sites.push(self.buildFlag(site, false));
        self.buildBomb();
      },
      update: (self: MatchObjectives, mode: GameMode): void => self.updateBomb(mode as SearchAndDestroy),
    },
    KC: {
      build: (self: MatchObjectives): void => self.buildTagPool(),
      update: (self: MatchObjectives, mode: GameMode): void => self.updateTags(mode as KillConfirmed),
    },
  } satisfies Record<GameModeId, ObjectivePresenter>;
  //#endregion

  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly group = new THREE.Group();

  private readonly deps: MatchObjectivesDeps;
  private readonly disposables: Array<{ dispose(): void }> = [];
  private readonly flags: FlagVisual[] = [];
  private readonly tags: TagVisual[] = [];
  private readonly sites: FlagVisual[] = [];
  /**
   * What the HUD draws an icon over: one per flag or site, then one for a bomb on the floor.
   *
   * Made once and rewritten each frame, because S4.7 allows no allocation in the render pass.
   */
  readonly marks: ObjectiveMark[] = [];
  private readonly bombMark = makeObjectiveMark(BOMB_GLYPH);

  /** The planted bomb, shown only while one is down. */
  private readonly bomb: THREE.Group = new THREE.Group();
  private readonly bombLight: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  /** Post-M8: the progress ring shown while somebody is working on the bomb. */
  private interactRing: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial> | null = null;
  /**
   * Materials whose hostile colour is baked in at construction (M8).
   *
   * Everything else on this screen re-reads the palette every frame and follows a change for
   * free. These do not, so they are collected and repainted by the palette subscription —
   * the alternative is a dog tag that stays red after the player switched to deuteranopia.
   */
  private readonly hostileMaterials: THREE.MeshBasicMaterial[] = [];
  private spin = 0;

  /** This mode's presenter, chosen once. See `PRESENTERS`. */
  private readonly presenter: ObjectivePresenter;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(deps: MatchObjectivesDeps) {
    super();
    this.deps = deps;
    this.group.name = 'objectives';

    this.presenter = MatchObjectives.PRESENTERS[deps.mode.id];
    this.presenter.build(this, deps.mode);

    this.bombLight = this.bomb.children.find(isBasicMesh) ?? this.buildFallbackLight();

    // Repaint the baked-in materials whenever the palette moves. Fires immediately, which
    // is what sets them correctly for a session that started in a colourblind mode.
    this.own(
      palette.onChange((p) => {
        for (const mat of this.hostileMaterials) mat.color.setHex(p.hostile);
      }),
    );
    deps.scene.add(this.group);
    // Static: the flags, poles and sites are placed when the mode is built and stand still
    // for the whole match, so the bake may have them.
    shadowStage.register(this.group, 'static');
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * Per frame. Presentation only: nothing here may change what the mode believes.
   *
   * `dt` is a real frame delta, which is legitimate because every use of it is a spin or a
   * pulse — no gameplay value is integrated here (S4.1).
   */
  update(dt: number): void {
    this.spin = (this.spin + dt * 0.9) % (Math.PI * 2);
    const mode = this.deps.mode;
    for (const flag of this.flags) this.updateZone(flag, dt);
    for (const site of this.sites) this.updateZone(site, dt);

    this.presenter.update(this, mode);
  }

  override dispose(): void {
    super.dispose();
    this.deps.scene.remove(this.group);
    shadowStage.forget(this.group);
    this.group.clear();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.hostileMaterials.length = 0;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  // -- flags and bomb sites ---------------------------------------------------

  /**
   * A pole, a banner and two rings on the floor.
   *
   * The outer ring is the capture radius — it is exactly `zone.def.radius`, so what you see is
   * what the occupancy test uses and the two cannot drift. The inner one is the progress arc,
   * grown by scaling rather than by rebuilding geometry every frame.
   */
  /** The pole a Domination flag flies from. A bomb site has none: nothing flies over it. */
  private buildPole(): THREE.Mesh {
    const poleGeo = new THREE.CylinderGeometry(0.045, 0.055, POLE_HEIGHT, 6);
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x2b3038, roughness: 0.7, metalness: 0.3 });
    this.disposables.push(poleGeo, poleMat);
    const pole = new THREE.Mesh(poleGeo, poleMat);
    pole.position.y = POLE_HEIGHT * 0.5;
    pole.castShadow = true;
    return pole;
  }

  private buildFlag(zone: ObjectiveZone, withPole: boolean): FlagVisual {
    const group = new THREE.Group();
    const p = zone.def.position;
    group.position.set(p.x, p.y, p.z);

    const bannerMat = new THREE.MeshStandardMaterial({
      color: colorNeutral(),
      roughness: 0.85,
      metalness: 0,
      side: THREE.DoubleSide,
    });
    const ringMat = new THREE.MeshBasicMaterial({
      color: colorNeutral(),
      transparent: true,
      opacity: 0.5,
      // Flat on the floor: writing depth would make it z-fight with the slab it sits on.
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    /**
     * The capture fill (playtest round 5, F7).
     *
     * F7: *"the Domination capture fill is a flat opaque disc — the ring of the other side
     * actually looks good"*. The ring is the thin annulus below and is untouched; this is the
     * wide one, which at 0.85 was near enough opaque that it painted over the floor, the slab
     * markings and anybody standing on it.
     *
     * The starting opacity is the floor of the pulse in `updateZone`, not a second number:
     * every frame overwrites it, and leaving 0.85 here would have been a value that is only
     * ever true for the one frame between construction and the first update.
     */
    const progressMat = new THREE.MeshBasicMaterial({
      color: colorNeutral(),
      transparent: true,
      opacity: CAPTURE_FILL_MIN,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.disposables.push(bannerMat, ringMat, progressMat);

    // A flag standing on something (an imported map's fountain) is drawn `markerHeight` above the
    // rings, which stay on the floor: the circle is where you capture, the flag is what you see.
    const lift = zone.def.markerHeight ?? 0;
    if (withPole) {
      const pole = this.buildPole();
      pole.position.y += lift;
      group.add(pole);
    }

    const bannerGeo = new THREE.PlaneGeometry(0.95, 0.62);
    this.disposables.push(bannerGeo);
    const banner = new THREE.Mesh(bannerGeo, bannerMat);
    banner.position.set(0.5, (withPole ? POLE_HEIGHT - 0.55 : SITE_BANNER_HEIGHT) + lift, 0);
    group.add(banner);

    // 1 cm off the floor, never coplanar with it — the same rule M1 used for lane markers.
    const ringGeo = new THREE.RingGeometry(zone.def.radius - 0.12, zone.def.radius, 40);
    this.disposables.push(ringGeo);
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.01;
    group.add(ring);

    const progressGeo = new THREE.RingGeometry(0.35, zone.def.radius - 0.25, 40);
    this.disposables.push(progressGeo);
    const progressRing = new THREE.Mesh(progressGeo, progressMat);
    progressRing.rotation.x = -Math.PI / 2;
    progressRing.position.y = 0.02;
    progressRing.visible = false;
    group.add(progressRing);

    this.group.add(group);

    const mark = makeObjectiveMark(zone.label);
    mark.shown = true;
    mark.x = p.x;
    mark.y = p.y + lift + (withPole ? POLE_HEIGHT : SITE_BANNER_HEIGHT) + MARK_CLEARANCE;
    mark.z = p.z;
    mark.radius = zone.def.radius;
    this.marks.push(mark);
    return { zone, group, banner, ring, progressRing, mark };
  }

  private updateZone(flag: FlagVisual, dt: number): void {
    const zone = flag.zone;
    const colour = this.colourFor(zone.owner);
    flag.banner.material.color.setHex(colour);
    flag.ring.material.color.setHex(colour);

    this.markZone(flag.mark, zone);

    // A contested zone pulses, which is the one state worth noticing from across the map.
    const pulse = zone.contested ? 0.5 + Math.sin(this.spin * 6) * 0.3 : 0.5;
    flag.ring.material.opacity = pulse;

    const active = zone.progress > 0.001 && zone.capturingTeam !== 'NONE';
    flag.progressRing.visible = active;
    if (active) {
      flag.progressRing.material.color.setHex(this.colourFor(zone.capturingTeam));
      // Grown by scale rather than rebuilt: a new RingGeometry every frame would allocate
      // and upload, which is the exact opposite of what a progress ring should cost.
      const s = 0.2 + zone.progress * 0.8;
      flag.progressRing.scale.set(s, s, 1);
      /**
       * Translucent, and pulsing at the rate it is actually being taken (round 5, F7).
       *
       * The pulse rate is `stackRate` — the same function `ObjectiveZone.step` divides by
       * `captureSeconds` to advance `progress` — so the disc is *reporting* something rather
       * than decorating: one attacker gives a slow beat, a second speeds it up by 60%, a third
       * by a little less. A player looking across the map can tell "somebody is on B" from
       * "three of them are on B" without reading a number, which is the difference between a
       * coloured shape and a piece of information.
       *
       * Head count comes from the replicated `countA`/`countB` rather than from a local
       * recount, so it is the server's answer on a networked client and the sim's in
       * single-player — the same fact either way and never a second opinion.
       */
      const attackers = zone.capturingTeam === 'A' ? zone.countA : zone.countB;
      const beat = stackRate(Math.max(1, attackers), CAPTURE_STACK_FALLOFF);
      const wave = 0.5 + Math.sin(this.spin * CAPTURE_PULSE_HZ * beat) * 0.5;
      flag.progressRing.material.opacity = CAPTURE_FILL_MIN + wave * (CAPTURE_FILL_MAX - CAPTURE_FILL_MIN);
    }
    // A held flag flies its banner; a neutral one droops. Cheap, and it reads at a glance.
    const target = zone.owner === 'NONE' ? -0.5 : 0;
    flag.banner.rotation.z += (target - flag.banner.rotation.z) * Math.min(1, dt * 6);
  }

  private markZone(mark: ObjectiveMark, zone: ObjectiveZone): void {
    mark.tone = this.toneFor(zone.owner);
    mark.fillTone = this.toneFor(zone.capturingTeam);
    mark.progress = zone.capturingTeam === 'NONE' ? 0 : zone.progress;
    mark.urgent = zone.contested;
  }

  /**
   * Search & Destroy's icons: the two sites, and the bomb while it lies on the floor.
   *
   * The stripes fill only for the side doing the work, and a carried bomb has no icon at all.
   * See this file's header for both.
   */
  private markBomb(mode: SearchAndDestroy): void {
    const planted = mode.bomb === 'PLANTED' ? mode.plantedSite : null;
    const attacking = mode.attackers === this.deps.localTeam;
    const mine = planted === null ? attacking : !attacking;
    const progress = mine && mode.interactingEntity >= 0 ? mode.interactFraction : 0;
    const worked = planted ?? (progress > 0 ? this.siteAt(mode.bombX, mode.bombZ) : null);
    for (const { zone, mark } of this.sites) {
      mark.tone = zone === planted ? this.toneFor(mode.attackers) : 'neutral';
      mark.fillTone = 'friendly';
      mark.progress = zone === worked ? progress : 0;
      mark.urgent = zone === planted;
      mark.dim = planted !== null && zone !== planted;
    }

    const bomb = this.bombMark;
    bomb.shown = mode.bomb === 'CARRIED' && mode.carrierId < 0;
    if (!bomb.shown) return;
    bomb.x = mode.bombX;
    bomb.y = mode.bombY + MARK_CLEARANCE;
    bomb.z = mode.bombZ;
  }

  private siteAt(x: number, z: number): ObjectiveZone | null {
    let best: ObjectiveZone | null = null;
    let nearest = Infinity;
    for (const { zone } of this.sites) {
      const p = zone.def.position;
      const away = Math.hypot(p.x - x, p.z - z);
      if (away >= nearest) continue;
      nearest = away;
      best = zone;
    }
    return best;
  }

  private toneFor(team: BotTeam | 'NONE'): MarkTone {
    if (team === 'NONE') return 'neutral';
    return team === this.deps.localTeam ? 'friendly' : 'hostile';
  }

  private colourFor(team: BotTeam | 'NONE'): number {
    if (team === 'NONE') return colorNeutral();
    return team === this.deps.localTeam ? colorFriendly() : colorHostile();
  }

  // -- dog tags ---------------------------------------------------------------

  /**
   * A pool of tags, sized generously and reused.
   *
   * Kill Confirmed drops one per death and a busy match kills several times a second, so a
   * mesh per tag would be a steady allocation in the middle of a firefight.
   */
  private buildTagPool(): void {
    /**
     * A solid, hanging tag rather than a coloured hologram (playtest round 4, F3).
     *
     * What made the old one read as a hologram was not its shape, it was its **material**: one
     * `MeshBasicMaterial` with `toneMapped: false` for the plate and the chain both, so the
     * object was a flat fill of the team colour that no light in the scene touched. A thing
     * that does not respond to the light around it is not in the world, and that is what the
     * report is describing.
     *
     * So the plate and the chain are lit steel now — one `MeshLambertMaterial` shared by all 24
     * tags, because none of them ever changes colour — and they take the map's key, fill and
     * mast pools like every other object. The bevel strips are what make a 2 mm plate read as
     * having thickness at three metres.
     *
     * **The colour moves to an emissive edge behind the plate**, and that is the part that had
     * to be thought about rather than just re-skinned. Making the whole tag lit would have been
     * the honest-but-useless version: on Depot, at 20/255, a steel plate on asphalt is
     * invisible, and Kill Confirmed is a mode built entirely on noticing these from across a
     * room. The edge keeps `toneMapped: false`, so it is exactly as findable as the old tag
     * was, while the object in front of it is solid. Friendly-to-deny and enemy-to-confirm stay
     * one glance apart, which is the mode's whole ask.
     *
     * The plate hangs from the chain on its own group and is tilted, so the spin swings it
     * rather than rotating a flat card about its own axis — the old one presented zero area
     * twice per revolution and flickered out of existence at those angles.
     */
    const plateGeo = new THREE.BoxGeometry(0.15, 0.23, 0.016);
    const bevelGeo = new THREE.BoxGeometry(0.16, 0.2, 0.01);
    const edgeGeo = new THREE.BoxGeometry(0.175, 0.255, 0.004);
    // 12 radial segments rather than 4: at 0.07 m the old ring was a visible square.
    const chainGeo = new THREE.TorusGeometry(0.055, 0.006, 6, 16);
    const beadGeo = new THREE.SphereGeometry(0.011, 8, 6);
    this.disposables.push(plateGeo, bevelGeo, edgeGeo, chainGeo, beadGeo);

    /**
     * Stamped steel, shared by every tag and never recoloured.
     *
     * Lambert rather than Standard for the reason the map brushes are: this game's surface
     * interest comes from its procedural maps and its lighting, not from a BRDF, and 24 of
     * these can be on the floor at once in a busy Kill Confirmed.
     */
    const steel = new THREE.MeshLambertMaterial({ color: 0xb9bfc8 });
    this.disposables.push(steel);

    for (let i = 0; i < 24; i++) {
      const mat = new THREE.MeshBasicMaterial({ color: colorHostile(), toneMapped: false });
      this.hostileMaterials.push(mat);
      this.disposables.push(mat);

      const group = new THREE.Group();

      // The plate and everything that turns with it.
      const hanger = new THREE.Group();
      const edge = new THREE.Mesh(edgeGeo, mat);
      edge.position.z = -0.006;
      hanger.add(edge);
      hanger.add(new THREE.Mesh(plateGeo, steel));
      const bevel = new THREE.Mesh(bevelGeo, steel);
      bevel.position.z = 0.004;
      hanger.add(bevel);
      // Hung off the chain and tilted: a tag on a neck chain never sits square.
      hanger.position.y = -0.055;
      hanger.rotation.z = 0.22;
      hanger.rotation.x = -0.14;
      group.add(hanger);

      const chain = new THREE.Mesh(chainGeo, steel);
      chain.position.y = 0.03;
      chain.rotation.x = Math.PI / 2;
      group.add(chain);
      // One bead at the clasp, so the ring reads as a chain rather than as a washer.
      const bead = new THREE.Mesh(beadGeo, steel);
      bead.position.set(0, -0.025, 0);
      group.add(bead);

      group.visible = false;
      this.group.add(group);
      this.tags.push({ group, edge, hanger, tagId: -1, active: false });
    }
  }

  /**
   * Show one visual per live tag.
   *
   * Matched by id rather than by index so a tag collected out of order does not make every
   * later tag jump position for a frame.
   */
  /**
   * The visual this tag already has, else a never-used one, else any free one.
   *
   * Three passes in that order so a tag keeps the same object across frames: a tag that was
   * handed a different plate every frame would swing out of phase with itself.
   */
  private visualFor(tagId: number): TagVisual | undefined {
    return (
      this.tags.find((v) => v.tagId === tagId)
      ?? this.tags.find((v) => !v.active && v.tagId < 0)
      ?? this.tags.find((v) => !v.active)
    );
  }

  private updateTags(mode: KillConfirmed): void {
    for (const visual of this.tags) visual.active = false;

    for (const tag of mode.tags) {
      const visual = this.visualFor(tag.id);
      if (visual === undefined) continue;

      visual.tagId = tag.id;
      visual.active = true;
      visual.group.visible = true;
      // Bob and spin: a tag lying flat on a grey floor is invisible, and the whole mode is
      // built on noticing them.
      visual.group.position.set(tag.x, tag.y + 0.12 + Math.sin(this.spin * 2.2 + tag.id) * 0.07, tag.z);
      visual.group.rotation.y = this.spin * 1.6 + tag.id;
      // The plate swings on its chain a little out of phase with the turn, so it reads as a
      // hanging object rather than as a card on a turntable (round 4, F3).
      visual.hanger.rotation.z = 0.22 + Math.sin(this.spin * 1.9 + tag.id) * 0.16;
      // Friendly tags deny, enemy tags score — so they must be told apart instantly.
      visual.edge.material.color.setHex(
        tag.team === this.deps.localTeam ? colorFriendly() : colorHostile(),
      );
      // The last three seconds blink, which is the only warning it is about to evaporate.
      visual.group.visible = tag.life > 3 || Math.sin(this.spin * 14) > -0.2;
    }

    for (const visual of this.tags) {
      if (visual.active) continue;
      visual.group.visible = false;
      visual.tagId = -1;
    }
  }

  // -- the bomb ---------------------------------------------------------------

  private buildBomb(): void {
    const bodyGeo = new THREE.BoxGeometry(0.42, 0.26, 0.3);
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0x23282f, roughness: 0.7, metalness: 0.25 });
    const lightGeo = new THREE.SphereGeometry(0.05, 8, 6);
    const lightMat = new THREE.MeshBasicMaterial({ color: colorHostile(), toneMapped: false });
    this.hostileMaterials.push(lightMat);
    this.disposables.push(bodyGeo, bodyMat, lightGeo, lightMat);

    const body = new THREE.Mesh(bodyGeo, bodyMat);
    body.position.y = 0.13;
    body.castShadow = true;
    this.bomb.add(body);
    const light = new THREE.Mesh(lightGeo, lightMat);
    light.position.set(0, 0.3, 0);
    this.bomb.add(light);
    this.bomb.visible = false;
    this.group.add(this.bomb);
    this.marks.push(this.bombMark);

    /**
     * The defuse ring (post-M8, S6.3's "visual indicator for the player defusing").
     *
     * A ring on the floor around the bomb that fills as the wire is cut, in *friendly* green
     * for a defuse and neutral amber for a plant — so an attacker rounding the corner reads
     * "this is being taken away from me" from the colour before they have parsed anything
     * else. It sits on the bomb rather than on the HUD for the reason the capture rings do:
     * it tells you *where*, and where is the whole of what you do about it.
     *
     * Scaled rather than rebuilt per frame, like the capture arcs.
     */
    const ringGeo = new THREE.RingGeometry(0.55, 0.78, 32);
    const ringMat = new THREE.MeshBasicMaterial({
      color: colorFriendly(),
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.disposables.push(ringGeo, ringMat);
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.02;
    ring.visible = false;
    this.bomb.add(ring);
    this.interactRing = ring;
  }

  private buildFallbackLight(): THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial> {
    const geo = new THREE.SphereGeometry(0.01, 4, 3);
    const mat = new THREE.MeshBasicMaterial({ color: colorHostile() });
    this.hostileMaterials.push(mat);
    this.disposables.push(geo, mat);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.visible = false;
    this.group.add(mesh);
    return mesh;
  }

  /**
   * The planted bomb, and the light that tells you how long is left.
   *
   * Blink rate accelerates as the timer runs down — the same trick a real fuse uses, and the
   * only information the player has from across a site without looking at the HUD.
   */
  private updateBomb(mode: SearchAndDestroy): void {
    const site = mode.plantedSite;
    const planted = mode.bomb === 'PLANTED' && site !== null;
    this.updateInteractRing(mode);

    this.markBomb(mode);

    /**
     * Before the plant the same mesh is the bomb itself — on the floor **or on its carrier**
     * (M11 Gate B playtest).
     *
     * It used to be hidden the moment anybody picked it up, on the reasoning that it was "in
     * their hands, not on the floor". Nothing ever drew those hands, so the bomb simply ceased
     * to exist for as long as it was held — and because it spawns inside the attackers' spawn
     * cluster, a bot took it on the first tick of every round. The result was a mode whose
     * objective was never visible to anybody: reported as *"there is no physical bomb entity
     * to plant on the map"*, which was an accurate description of what was on screen.
     *
     * Carried, it rides at hip height on the carrier's position — which `followCarrier` now
     * keeps true every tick, so this works identically for a local bot and for a replicated
     * body a client knows nothing else about.
     */
    if (!planted) {
      this.showLooseBomb(mode);
      return;
    }
    this.showPlantedBomb(mode, site);
  }

  /**
   * Before the plant the same mesh is the bomb itself — on the floor **or on its carrier**
   * (M11 Gate B playtest).
   */
  private showLooseBomb(mode: SearchAndDestroy): void {
    const carried = mode.bomb === 'CARRIED';
    /*
     * Not on a carrier this client is not told about (anti-wallhack phase 2, part 4). The server
     * sends such a bomb where the carrier was last seen — the place a dormant body is frozen at —
     * and the body is not drawn there, so neither is what it carries.
     */
    this.bomb.visible = carried && !(mode.carrierId >= 0 && this.deps.dormant?.(mode.carrierId) === true);
    if (this.bomb.visible) {
      const held = mode.carrierId >= 0;
      this.bomb.position.set(mode.bombX, mode.bombY + (held ? CARRY_HEIGHT : 0), mode.bombZ);
      // Slowly turning on the floor so it reads as a pickup; steady in a carrier's hands.
      this.bomb.rotation.y = held ? this.spin * 2.2 : this.spin * 0.7;
      // The light keeps blinking either way: across a site it is how both sides find it.
      this.bombLight.visible = Math.sin(this.spin * 5) > -0.3;
    }
  }

  /** Planted: on the site, still, with the light counting down. */
  private showPlantedBomb(mode: SearchAndDestroy, site: ObjectiveZone | null): void {
    this.bomb.visible = true;
    this.bomb.rotation.y = 0;
    if (site === null) return;

    const p = site.def.position;
    this.bomb.position.set(p.x, p.y, p.z);
    const fraction = mode.bombSecondsLeft / Math.max(1, mode.config.bombTimerSeconds);
    const rate = 3 + (1 - fraction) * 18;
    this.bombLight.visible = Math.sin(this.spin * rate) > -0.1;
  }

  /**
   * Somebody is working on the bomb: grow a ring around it (post-M8).
   *
   * Only drawn once the interaction has actually made progress, so brushing past the site
   * with the key down does not flash a ring at everybody. The colour says which way it is
   * going — friendly for a defuse, neutral for a plant — and it is read from the palette, so
   * colourblind mode moves it with everything else.
   */
  private updateInteractRing(mode: SearchAndDestroy): void {
    const ring = this.interactRing;
    if (ring === null) return;

    const progress = mode.interactingEntity >= 0 ? mode.interactFraction : 0;
    ring.visible = progress > 0.02;
    if (!ring.visible) return;

    ring.material.color.setHex(mode.interactIsDefusing ? colorFriendly() : colorNeutral());
    // Grows from a tight collar to the full radius, so "nearly done" is legible at a glance.
    const s = 0.45 + progress * 0.55;
    ring.scale.set(s, s, 1);
    // A slow throb on top, so a ring that has stalled at 60% still reads as *active* rather
    // than as scenery the previous defuser left behind.
    ring.material.opacity = 0.6 + Math.sin(this.spin * 7) * 0.2;
    ring.rotation.z = this.spin * 1.4;
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function colorNeutral(): number {
  return palette.current.neutral;
}

function colorFriendly(): number {
  return palette.current.friendly;
}

/** The hostile colour. Named for the palette's own field rather than for "the enemy". */
function colorHostile(): number {
  return palette.current.hostile;
}

function isBasicMesh(o: THREE.Object3D): o is THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial> {
  return o instanceof THREE.Mesh && o.material instanceof THREE.MeshBasicMaterial;
}
//#endregion
