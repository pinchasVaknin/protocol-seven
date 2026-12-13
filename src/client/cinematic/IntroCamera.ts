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
 * ## Fast-forward, and the skip that was here before it (2026-09-24, §8)
 *
 * **Hold Space.** The flyover runs at `SKIP_FAST_FORWARD`× for as long as the key is down
 * and at one times speed the moment it is let go, so a player who has seen this map forty
 * times spends under a second on the five (`SKIP_FAST_FORWARD` is 6) and one who has not is
 * never cut off mid-sentence.
 * Nothing else skips: the old rule was *any key or any mouse button*, which meant the hand
 * still resting on jump at the whistle took the overview away, and which needed a list of
 * keys that did **not** skip (the class digits, Escape) to stop it eating the two things a
 * player does during a freeze. One key that means one thing needs no such list.
 *
 * ## Where the gained time goes, and why that is two answers
 *
 * The timeline runs on the freeze's own clock — `phaseSecondsTotal - phaseSecondsRemaining`
 * — so "run it faster" has to say faster *than what*, and the honest answer differs by who
 * owns the clock:
 *
 * - **Single-player**, where this client is the authority, the gain is handed to the freeze
 *   itself (`MatchFlow.shortenWarmup`). The camera, the HUD's countdown and the round all
 *   move together, and the round starts as soon as the flyover is done — which is M17 C2's
 *   rule, *the freeze is sized to the intro*, applied continuously instead of once.
 * - **Over the network** the freeze is the server's and `shortenWarmup` is a no-op, so the
 *   gain is kept as a local offset and only the camera runs fast. The player lands on their
 *   own eyes early and waits out the rest of the freeze, which is exactly what the old skip
 *   did and is the only thing a client may do to a clock it does not own.
 *
 * `absorbed` below is the bookkeeping that keeps those two from being two code paths: the
 * flow is asked to take the gain, and whatever it did not take is what the offset carries.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import {
  COUNTDOWN_SECONDS,
  planIntro,
  RETURN_SECONDS,
  type IntroPlan,
  type IntroPose,
} from '../../shared/cinematic/IntroPlan';
import { angleDelta, smoothstep } from '../../shared/core/MathUtil';
import type { MatchWorld } from '../MatchWorld';
import { SpaceSkip } from '../ui/SpaceSkip';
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
  /**
   * Seconds of fast-forward the **flow** would not take, added to the freeze's clock.
   *
   * Zero for the whole of a single-player intro, where `shortenWarmup` takes every gain; it
   * is the networked case's whole mechanism, and the leftover tick of rounding in the other.
   */
  private boost = 0;
  private readonly skipper = new SpaceSkip({ enabled: () => true, onLeave: null });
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
    /** The render frame's own delta, seconds. What a held key multiplies. */
    dt: number,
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

    this.absorbFastForward(flow, dt);
    const t = total - flow.phaseSecondsRemaining + this.boost;

    // The timeline: the plan, then the return blend. Both run on `t`, so a held key speeds
    // the return up as well — the blend is part of the cinematic, not an epilogue to it.
    const planEnd = plan.seconds;
    const returnEnd = planEnd + RETURN_SECONDS;
    if (t >= returnEnd) {
      this.finish();
      return null;
    }

    // Where the plan is: at `t` while it plays, held where the skip caught it afterwards.
    const planT = Math.min(t, planEnd);
    plan.poseAt(planT, this.pose);

    return this.writeCamera(rig, aspect, this.blendWeightAt(t, planEnd));
  }

  /** Called when the world goes away, so the next one plans afresh. */
  reset(): void {
    this.plan = null;
    this.plannedFor = null;
    this.done = false;
    this.boost = 0;
    this.unlisten();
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
    this.boost = 0;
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
    this.listen();
    return plan;
  }

  /**
   * The fast-forward, offered to the freeze first.
   *
   * `shortenWarmup` moves the phase forward when this client is the flow's authority and
   * does nothing at all when it is not, so asking it and then **measuring what it took**
   * is one line that is correct in both worlds — no branch here on whether there is a
   * server, which is the sort of question a camera should not be asking. What it took is
   * already in `phaseSecondsRemaining`; what it left is carried locally.
   */
  private absorbFastForward(flow: IntroFlow, dt: number): void {
    const gained = this.skipper.boost(dt);
    if (gained <= 0) return;
    const before = flow.phaseSecondsRemaining;
    // Never into the countdown: `COUNTDOWN_SECONDS` is the human's number for reading the
    // objective before the round starts (IntroPlan), and it is not the cinematic's to spend.
    flow.shortenWarmup(Math.max(COUNTDOWN_SECONDS, before - gained));
    const absorbed = before - flow.phaseSecondsRemaining;
    this.boost += Math.max(0, gained - absorbed);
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
    this.unlisten();
  }

  private listen(): void {
    this.skipper.listen();
  }

  private unlisten(): void {
    this.skipper.unlisten();
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
//#endregion
