/**
 * The match intro's camera (M15, Phase C): the plan, played over the round-one freeze.
 *
 * ## Asked, not pushed — the chopper's shape
 *
 * `Game` asks `cameraFor` once per render frame, before it asks the Chopper Gunner, and
 * renders through whatever answers: this while the intro runs, the takeover while a gunship
 * is up, the rig otherwise. There can be no chopper during a freeze, but the order is a fact
 * rather than an assumption. Nothing here is written back to the rig, so there is nothing
 * for `Game` to undo when the intro ends — the same reason the takeover works that way.
 *
 * ## The clock is the server's freeze
 *
 * The timeline runs on `flow.phaseSecondsTotal - flow.phaseSecondsRemaining`, not on a
 * local clock: a client that joins with four seconds of freeze left gets four seconds of
 * intro, and the cue that ends the freeze lands on everybody's own eyes at once. The plan is
 * built on the first eligible frame — `planIntro` over the match's own colliders, the shape
 * `npm run intro` proves on every map — and plays exactly once per match: a plan that has
 * finished, or been skipped, is not rebuilt for the same round.
 *
 * ## One blend the plan does not know about, where there used to be two
 *
 * The plan now opens on the map seen from the sky and ends on the player's own eyes, so only
 * the end needs a blend: the last `RETURN_SECONDS` ease the camera back to the rig, and the
 * lens with it, because a 60° lens cut to a 90° eye is a jolt the timeline does not need.
 *
 * **The opening is a cut, on purpose (2026-12-13).** It used to ease out of the rig over
 * 0.35 s, which was a short push away from the eyes when the plan started at the player's own
 * spawn. The dive starts seventy-odd metres over the middle of the map, and easing into that
 * is the camera being fired into the sky at two hundred metres a second before it turns round
 * and comes back down. The first in-world frame of a match is the map from above.
 *
 * ## Nothing skips it, and nothing runs it faster (2026-12-14)
 *
 * Holding Space used to run the flyover at six times speed, and before that any key at all
 * cut it short. Both are gone. They were answers to an intro the player was waiting through
 * — one that started while the map was still arriving and had a loading screen's job as
 * well as a camera's. The pictures do that job now, and they end when the map is actually
 * in, so what is left here is five seconds of the map from above with nothing behind it to
 * sit out. The freeze is the flow's to count, and this camera only reads it.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import {
  planIntro,
  RETURN_SECONDS,
  type IntroPlan,
  type IntroPose,
} from '../../shared/cinematic/IntroPlan';
import { angleDelta, smoothstep } from '../../shared/core/MathUtil';
import type { MatchWorld } from '../MatchWorld';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** The two parts of the world this camera reads, named off it rather than imported twice. */
type IntroMatch = MatchWorld['match'];
type IntroFlow = IntroMatch['flow'];
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** The intro's lens, vertical degrees; what the overview is fitted to. */
export const FOV_DEG = 60;
//#endregion

// ===================================== CLASS IntroCamera ====================================== \\
//#region Class IntroCamera
export class IntroCamera {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly camera = new THREE.PerspectiveCamera(FOV_DEG, 1, 0.1, 500);
  private readonly pose: IntroPose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
  private readonly endPose: IntroPose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };

  /** The plan for the world it was built in; null between matches. */
  private plan: IntroPlan | null = null;
  private plannedFor: MatchWorld | null = null;
  /** True once this match's intro has ended, by time or by a key. Cleared with the world. */
  private done = false;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor() {
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /** Whether the intro is drawing this frame — the HUD and the viewmodel read it. */
  get active(): boolean {
    return this.plan !== null && !this.done;
  }

  /**
   * The camera to render this frame, or null when the rig's is the one.
   *
   * `rig` is the rig's camera after its own update this frame: where the player's eyes are,
   * and the lens they look through — both ends of the blends.
   */
  cameraFor(
    world: MatchWorld,
    rig: THREE.PerspectiveCamera,
    aspect: number,
  ): THREE.PerspectiveCamera | null {
    const match = world.match;
    const flow = match.flow;

    if (this.plannedFor !== world) this.rebindWorld(world);
    if (this.done) return null;

    if (!this.isIntroEligible(match, flow)) {
      // Not the round-one freeze: no intro this match, and no second chance at it.
      if (this.plan !== null) this.finish();
      else this.done = true;
      return null;
    }

    const total = flow.phaseSecondsTotal;
    const plan = this.plan ?? this.buildPlan(world);

    const t = total - flow.phaseSecondsRemaining;

    // The timeline: the plan, then the return blend, both on the freeze's own clock.
    const planEnd = plan.seconds;
    const returnEnd = planEnd + RETURN_SECONDS;
    if (t >= returnEnd) {
      this.finish();
      return null;
    }

    // Where the plan is: at `t` while it plays, held at its end through the return blend.
    const planT = Math.min(t, planEnd);
    plan.poseAt(planT, this.pose);

    return this.writeCamera(rig, aspect, this.blendWeightAt(t, planEnd));
  }

  /** Called when the world goes away, so the next one plans afresh. */
  reset(): void {
    this.plan = null;
    this.plannedFor = null;
    this.done = false;
  }

  dispose(): void {
    this.reset();
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /** A new world: forget the old plan, and nothing is decided about this one yet. */
  private rebindWorld(world: MatchWorld): void {
    this.plan = null;
    this.plannedFor = world;
    this.done = false;
  }

  private isIntroEligible(match: IntroMatch, flow: IntroFlow): boolean {
    return (
      flow.currentPhase === 'WARMUP' && flow.round <= 1 && !match.inWarmupArena && match.mode.id !== 'RANGE'
    );
  }

  private buildPlan(world: MatchWorld): IntroPlan {
    const match = world.match;
    const sim = world.player.sim;
    const plan = planIntro({
      def: world.map.def,
      collision: world.map.collision,
      modeId: match.mode.id,
      spawn: { x: sim.x, y: sim.y, z: sim.z },
      // The camera holds the player's own heading, so it lands on the view they already have.
      spawnYaw: sim.yaw,
      fovDeg: FOV_DEG,
    });
    this.plan = plan;
    plan.poseAt(plan.seconds, this.endPose);
    return plan;
  }

  /** The blend: the plan outright, then plan → rig over the return. */
  private blendWeightAt(t: number, planEnd: number): number {
    let w = 1;
    if (t > planEnd) w = 1 - smoothstep(0, 1, (t - planEnd) / RETURN_SECONDS);
    return w;
  }

  /** The frame itself: the pose `w` of the way from the rig to the plan, through one lens. */
  private writeCamera(
    rig: THREE.PerspectiveCamera,
    aspect: number,
    w: number,
  ): THREE.PerspectiveCamera {
    const rigYaw = rig.rotation.y;
    const rigPitch = rig.rotation.x;
    const x = rig.position.x + (this.pose.x - rig.position.x) * w;
    const y = rig.position.y + (this.pose.y - rig.position.y) * w;
    const z = rig.position.z + (this.pose.z - rig.position.z) * w;
    const yaw = rigYaw + angleDelta(rigYaw, this.pose.yaw) * w;
    const pitch = rigPitch + (this.pose.pitch - rigPitch) * w;
    const fov = rig.fov + (FOV_DEG - rig.fov) * w;

    const cam = this.camera;
    cam.position.set(x, y, z);
    cam.rotation.set(pitch, yaw, 0, 'YXZ');
    if (cam.aspect !== aspect || Math.abs(cam.fov - fov) > 1e-3) {
      cam.aspect = aspect;
      cam.fov = fov;
      cam.updateProjectionMatrix();
    }
    return cam;
  }

  private finish(): void {
    this.done = true;
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
//#endregion
