/**
 * The world's shadow map, drawn once and kept.
 *
 * ## What it does
 *
 * The sun does not move: `MapRender` writes its position from the map definition at build time
 * and nothing touches it again. So the shadow the buildings, trees and fences cast is the same
 * picture on every frame of the match, and three.js redraws all of it sixty times a second —
 * measured on Crownstone, 366 of the frame's 595 draw calls and 1.12 M of its 1.92 M triangles.
 *
 * In `baked` mode this renders that picture **once** and then sets `shadow.autoUpdate = false`,
 * which makes `WebGLShadowMap` skip the light entirely while still binding the map it already
 * has. Things that move are left out of the bake and get a contact shadow of their own instead
 * (a later part); until that exists, `baked` means they have no shadow, which is exactly what
 * this mode is for looking at.
 *
 * ## Why it is all or nothing
 *
 * `WebGLShadowMap.render` clears the shadow map before it draws into it, and there is no hook
 * between the two. A map that holds the static world and takes the moving casters on top of it
 * each frame would mean replacing three's shadow pass with our own — version-coupled to its
 * depth packing and its skinning variants, and broken by the next upgrade. One frozen map plus
 * a contact shadow is the version of this that is a hundred lines instead of a rewrite.
 *
 * ## The three things that make it safe
 *
 * 1. **It refuses to bake while any caster is unclassified.** A caster nobody put on one side
 *    or the other gets neither a baked shadow nor a contact one, and nothing on screen would
 *    say why. `ShadowStage.audit` is the gate; until it reads zero this stays in the waiting
 *    state, where every light still updates every frame and the picture is the ordinary one.
 * 2. **It waits for the GPU warm-up.** The bake frame draws every static caster's depth
 *    variant; doing that before the warm-up has settled would compile those shaders inside it
 *    and turn the one bake frame into a long one.
 * 3. **It notices when the world it baked is gone.** A map change, or a shadow-quality change
 *    that disposes the map's render target, leaves a frozen light pointing at nothing. Rather
 *    than trust every caller to say so, the held state re-checks on a slow cadence: a light
 *    that lost its parent or its map, or a static caster count that moved, starts a new bake.
 *    That is also what picks up the props and stations that stream in after the match starts.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import type * as THREE from 'three';
import { logger } from '../../shared/core/Log';
import { gpuWarmup } from './GpuWarmup';
import type { ShadowStage } from './ShadowStage';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** `realtime` is what the game has always done. See the file comment for `baked`. */
export type ShadowBakeMode = 'realtime' | 'baked';

/** What `__p7.shadowBake()` prints. Every field is observable, none is a promise. */
export interface ShadowBakeReport {
  readonly mode: ShadowBakeMode;
  /** `off`, `waiting` (wants to bake, cannot yet), `rendering` (this frame), `held` (frozen). */
  readonly phase: BakePhase;
  /** Shadow-casting lights the bake is holding. Zero in every phase but `held`. */
  readonly heldLights: number;
  /** Static casters in the frozen map, or -1 when nothing is frozen. */
  readonly bakedCasters: number;
  /** Why the last attempt did not bake, or null. Cleared by a successful bake. */
  readonly waitingOn: string | null;
}

type BakePhase = 'off' | 'waiting' | 'rendering' | 'held';

/** A light with a shadow, which is the only kind this file touches. */
type ShadowLight = THREE.Light & { readonly shadow: THREE.LightShadow };
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/**
 * Frames between attempts in `waiting`, and between world checks in `held`.
 *
 * Both are scene traversals, and neither is urgent: half a second late to notice that a prop
 * finished streaming in is half a second of a shadow nobody was looking for, where doing it
 * every frame would put a traversal of sixteen hundred objects on the hot path to save it.
 */
export const CHECK_FRAMES = 30;

const log = logger('ShadowBake');
//#endregion

// ====================================== CLASS ShadowBake ====================================== \\
//#region Class ShadowBake
export class ShadowBake {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private mode: ShadowBakeMode = 'realtime';
  private phase: BakePhase = 'off';
  /** The lights whose `autoUpdate` this turned off. Restored by `release`. */
  private held: ShadowLight[] = [];
  /** Casters this turned off for the bake frame, so `release` can turn them back on. */
  private hidden: THREE.Object3D[] = [];
  private bakedCasters = -1;
  private framesSinceCheck = 0;
  private waitingOn: string | null = null;
  /** The direction the baked sun's light travels, normalised. Read by `ContactShadows`. */
  private readonly sun = { x: 0, y: -1, z: 0 };
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * Switch modes. `realtime` takes effect on the spot; `baked` on the next frame that can.
   *
   * Setting the mode it is already in does nothing, so a caller may push the current setting
   * every frame without restarting a bake.
   */
  setMode(mode: ShadowBakeMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    if (mode === 'realtime') {
      this.release();
      this.phase = 'off';
      this.waitingOn = null;
      return;
    }
    this.wantBake();
  }

  /**
   * The world changed under a frozen map: bake again.
   *
   * The held state finds most of these by itself; this is for the callers that know — a new
   * match, and a shadow-quality change, which disposes the render target the freeze is holding.
   */
  invalidate(): void {
    if (this.mode === 'baked') this.wantBake();
  }

  /**
   * One frame's work, called before the scene is drawn.
   *
   * Nothing at all in `realtime`, and nothing in `held` on all but one frame in `CHECK_FRAMES`.
   */
  serviceFrame(scene: THREE.Object3D, stage: ShadowStage): void {
    switch (this.phase) {
      case 'off':
        return;
      case 'rendering':
        this.finishBake();
        return;
      case 'waiting':
        if (this.dueForCheck()) this.tryBake(scene, stage);
        return;
      case 'held':
        if (this.dueForCheck() && this.worldMoved(scene, stage)) this.wantBake();
        return;
    }
  }

  /**
   * Whether a frozen map is on screen right now.
   *
   * The one question the contact shadows ask: they are the stand-in for what the freeze left
   * out, so they belong on screen exactly when it is and never beside a real shadow pass.
   */
  get frozen(): boolean {
    return this.phase === 'held';
  }

  /**
   * The direction the baked sun's light travels, written into `out`.
   *
   * Read at bake time rather than per frame, which is the whole point: the answer cannot
   * change without the light moving, and a light that moved would have re-baked.
   */
  readSun(out: { x: number; y: number; z: number }): void {
    out.x = this.sun.x;
    out.y = this.sun.y;
    out.z = this.sun.z;
  }

  /** Put every light back the way three.js expects and un-hide what the bake hid. */
  release(): void {
    for (const light of this.held) light.shadow.autoUpdate = true;
    this.held = [];
    for (const object of this.hidden) object.castShadow = true;
    this.hidden = [];
    this.bakedCasters = -1;
  }

  report(): ShadowBakeReport {
    return {
      mode: this.mode,
      phase: this.phase,
      heldLights: this.held.length,
      bakedCasters: this.bakedCasters,
      waitingOn: this.waitingOn,
    };
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /** Drop whatever is frozen and ask for a bake on the next serviced frame. */
  private wantBake(): void {
    this.release();
    this.phase = 'waiting';
    this.framesSinceCheck = CHECK_FRAMES;
  }

  private dueForCheck(): boolean {
    if (++this.framesSinceCheck < CHECK_FRAMES) return false;
    this.framesSinceCheck = 0;
    return true;
  }

  /**
   * Set this frame up to draw the static world into every shadow map, or say why not.
   *
   * `finishBake` on the next frame is the other half: this one cannot freeze the lights,
   * because the frame that freezes them is the frame that has to draw.
   */
  private tryBake(scene: THREE.Object3D, stage: ShadowStage): void {
    if (!gpuWarmup.settled) {
      this.waitingOn = 'the GPU warm-up';
      return;
    }
    const audit = stage.audit(scene);
    if (audit.unclassified > 0) {
      this.waitingOn = `${audit.unclassified} unclassified caster(s), e.g. ${firstPath(audit)}`;
      log.warn(`not baking: ${this.waitingOn}. Shadows stay real-time.`);
      return;
    }
    const lights = shadowLightsIn(scene);
    if (lights.length === 0) {
      this.waitingOn = 'a shadow-casting light';
      return;
    }

    this.hidden = hideDynamicCasters(scene, stage);
    for (const light of lights) {
      light.shadow.autoUpdate = true;
      light.shadow.needsUpdate = true;
    }
    this.held = lights;
    readLightDirection(lights[0] as ShadowLight, this.sun);
    this.bakedCasters = audit.static;
    this.waitingOn = null;
    this.phase = 'rendering';
  }

  /** The bake frame has been drawn: freeze what it drew and give the movers their flags back. */
  private finishBake(): void {
    for (const light of this.held) light.shadow.autoUpdate = false;
    for (const object of this.hidden) object.castShadow = true;
    this.hidden = [];
    this.phase = 'held';
    log.info(`baked ${this.bakedCasters} static caster(s) into ${this.held.length} shadow map(s).`);
  }

  /** Whether the frozen picture is still a picture of this world. */
  private worldMoved(scene: THREE.Object3D, stage: ShadowStage): boolean {
    for (const light of this.held) {
      if (light.parent === null) return true;
      if (light.shadow.map === null) return true;
    }
    return stage.audit(scene).static !== this.bakedCasters;
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function shadowLightsIn(scene: THREE.Object3D): ShadowLight[] {
  const found: ShadowLight[] = [];
  scene.traverse((object) => {
    const light = object as THREE.Light & { isLight?: boolean; shadow?: THREE.LightShadow };
    if (light.isLight !== true || !light.castShadow || light.shadow === undefined) return;
    found.push(light as ShadowLight);
  });
  return found;
}

/**
 * Turn `castShadow` off on every moving caster, and say which ones were turned off.
 *
 * Only for the length of the bake frame. Once the map is frozen a caster's `castShadow` costs
 * nothing at all — the pass that would read it never runs — so there is no reason to keep the
 * flags down afterwards, and every reason not to: a flag this file left false is a flag
 * `realtime` would have to know to put back.
 */
function hideDynamicCasters(scene: THREE.Object3D, stage: ShadowStage): THREE.Object3D[] {
  const hidden: THREE.Object3D[] = [];
  scene.traverse((object) => {
    if ((object as THREE.Mesh).isMesh !== true || !object.castShadow) return;
    if (stage.roleOf(object) !== 'dynamic') return;
    object.castShadow = false;
    hidden.push(object);
  });
  return hidden;
}

/**
 * The direction a light's rays travel, from its world position towards its target's.
 *
 * Straight off the world matrices rather than through `Vector3`, so this file keeps its
 * type-only import of three and allocates nothing. A light with no target, or one sitting on
 * top of it, is read as straight down: the only thing that reads this is a blob on the floor,
 * and directly underneath is the least wrong answer available.
 */
function readLightDirection(
  light: THREE.Light & { target?: THREE.Object3D },
  out: { x: number; y: number; z: number },
): void {
  const from = light.matrixWorld.elements;
  const to = light.target?.matrixWorld.elements;
  const dx = (to?.[12] ?? 0) - (from[12] ?? 0);
  const dy = (to?.[13] ?? 0) - (from[13] ?? 0);
  const dz = (to?.[14] ?? 0) - (from[14] ?? 0);
  const length = Math.hypot(dx, dy, dz);
  if (to === undefined || length < 1e-6) {
    out.x = 0;
    out.y = -1;
    out.z = 0;
    return;
  }
  out.x = dx / length;
  out.y = dy / length;
  out.z = dz / length;
}

function firstPath(audit: { readonly samples: readonly { readonly path: string }[] }): string {
  return audit.samples[0]?.path ?? '(none sampled)';
}
//#endregion

// =================================== MODULE INITIALISATION ==================================== \\
//#region Module Initialisation
/** The page's one bake. Process-wide like `gpuWarmup` and `shadowStage`, and for the same reason. */
export const shadowBake = new ShadowBake();
//#endregion
