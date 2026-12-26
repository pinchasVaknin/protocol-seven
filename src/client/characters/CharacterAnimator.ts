// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import type { CharacterAnimationDefinition, CharacterAnimationId, CharacterDefinition } from './CharacterCatalog';
import {
  isAirborne,
  isLowStance,
  isRunLoop,
  selectAction,
  selectDeath,
  selectGroundTransition,
  selectLocomotion,
  selectStanceTransition,
  selectUpperBodyStart,
} from './AnimationSelector';
import { variantFor } from './AnimationVariant';
import type { ActorAnimationInput } from '../../shared/ai/BotVisualState';
import { DEFAULT_MOVEMENT_CONFIG } from '../../shared/player/MovementConfig';
import { MELEE_SWING_SECONDS } from '../../shared/weapons/Melee';
import type { PoseClip } from './PoseClip';
import { KNIFE_SWING, SHIELD_CARRY, WEAPON_SWAP, WORK_ON_BOMB } from './PoseClips';
import { PoseLayer } from './PoseLayer';
import { ThrowLayer } from './ThrowLayer';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** One variant of one slot, resolved: the action and the catalogue entry it came from. */
interface Playing {
  readonly id: CharacterAnimationId;
  readonly definition: CharacterAnimationDefinition;
  readonly action: THREE.AnimationAction;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const CROSS_FADE_SECONDS = 0.14;

/**
 * The part of `Running_Slide` that is a slide, in clip seconds (2026-09-28).
 *
 * The clip is 1.55 s of a whole manoeuvre, traced frame by frame with `measure-crouch.mjs
 * --trace`: a run to 0.10 s, the drop to 0.37 (crown 1.58 → 0.73 m), the slide itself to 0.77
 * (crown 0.44–0.61), the get-up to 1.10 and a run again. The simulation's slide *is* the low part
 * — the capsule and the hitbox layout are down on the tick it starts and up on the tick it ends —
 * so only the low part is played, fitted across `slideDuration` at about ×0.47, and the drop is
 * `SLIDE_FADE_IN_SECONDS` of cross-fade from whatever the body was doing.
 *
 * It opened at 0.333 first, two frames up the drop, and a live match measured what that cost: the
 * drawn crown 0.2–0.8 m over the head box for the first 0.1 s of every slide. At 0.400 the crown is
 * already at 0.61 m, so the window starts where the box does.
 *
 * `humanoid-slide` is measured over exactly this window (`--window 0.4:0.8 --pose`); move one and
 * the other has to be measured again.
 */
const SLIDE_CLIP_WINDOW = { start: 0.4, end: 0.8 } as const;

/**
 * The cross-fade into a slide, shorter than `CROSS_FADE_SECONDS` because it is the whole drop:
 * the layout is lying down from the first tick, and every frame of fade is a frame of a body drawn
 * above its own boxes. Half the loop fade is still four frames, which reads as a fall rather than
 * a cut.
 */
const SLIDE_FADE_IN_SECONDS = 0.07;

/**
 * How long the slide lasts, for the fit. The default config's, and a constant: every body in a
 * match slides by the server's rules, and a debug tuner that changes the local one is changing a
 * number no remote body obeys.
 */
const SLIDE_SECONDS = DEFAULT_MOVEMENT_CONFIG.slideDuration;

/**
 * Seconds a body has to be off the ground before the animation calls it a jump.
 *
 * `AIRBORNE` is an honest answer to *"is this capsule touching anything"* and the simulation is
 * right to give it: a body walking off a kerb, down a stair, or over the lip of a ramp loses
 * contact for a tick or two and gets it straight back. For two milestones nothing read the
 * stance, so nothing noticed. The jump pair reads it **and interrupts on it**, which is the one
 * thing in this class that does — so each of those two ticks restarted `jumpLaunch` from frame 0
 * and each recovery restarted `jumpLand`, with a 0.14 s cross-fade fighting the loop underneath.
 *
 * That is the stutter the playtest reported in a walking body, and it is neither a clip nor a
 * blend: it is a one-frame fact being read as an event. Measured on the shipped clips, a
 * spurious launch is worth 25 cm of hip — `Transition_Stand_To_Airborne` coils from 89.0 cm to
 * 64.4 cm before it extends — so a stumble that never left the ground dips the body a quarter of
 * a metre and comes back.
 *
 * **The number is the gap in the measurement, not a taste.** Thirty seconds of a six-bot match,
 * every ground edge classified by how long the body was actually off the ground: 1 frame x6,
 * 2 x7, 3 x4, 4 x2, 5, 6, 7, 9 x1 each — and one episode of 32 frames, which was the only real
 * jump in the window. Every stumble is under 10 frames and a jump is half a second, so 80 ms
 * sits above all of the first group and an order of magnitude under the second; the grace never
 * has to be right about which it is, because the length of the episode already says.
 *
 * Asymmetric, deliberately. Leaving the ground waits; **meeting it does not**, because the frame
 * the feet touch down is the frame the landing has to start on — the interrupt this file's
 * previous commit added for exactly that reason — and because a stumble that never became a jump
 * has no landing to play: the edge it would land from was never taken.
 *
 * Nothing about the simulation changes. The same A/B, same build, one constant: the airborne
 * episodes stay where they were (19 short ones against 17) while the clip restarts they caused
 * go from 47 to 4, and those 4 are the launch and landing of the two real jumps.
 */
const GROUND_EDGE_GRACE = 0.08;

/**
 * Seconds a different locomotion loop has to be the one wanted before it replaces the one
 * playing.
 *
 * Older than the jump and a different defect, found while measuring it: the loop the selector
 * names is a function of `sprinting` and of a speed measured from rendered pose deltas, and both
 * are noisy at their boundaries. Counted over ten seconds of a six-bot match, the roster started
 * 73 locomotion loops — better than one restart per body per second — and the fastest pair were
 * 30 ms apart, a body pressed against geometry crossing the idle dead zone and crossing back.
 * Every one of them is a `reset()` to frame 0 under a cross-fade, which is a body that keeps
 * taking the first step of its walk.
 *
 * The fix is not to smooth the inputs — a threshold with hysteresis in the selector would have
 * to know which pair of loops it sits between, and there are three such edges and a fourth for
 * the sidearm. It is to make the *loop* slow to change: a new one has to stay wanted for this
 * long before the mixer hears about it. 0.10 s is under the 0.14 s cross-fade the change would
 * start anyway, so nothing that survives it is visibly late, and nothing that does not survive
 * it was ever a gait change.
 */
const LOOP_SETTLE_SECONDS = 0.1;

/**
 * How long a body may be drawn in the air pose before the animator stops believing it (#87).
 *
 * **This is a watchdog, not a rule, and it is deliberately dumber than everything around it.**
 * The stuck mid-air leg pose was chased through the simulation, the animator, the interpolator,
 * the replication path and the dormancy record. Three fixes came out of that, each correct about
 * the case it was built for, and the body was still stuck. So this one does not reason about
 * *why* the pose is being held: it watches the only fact that is true in every report — a body
 * drawn knees-up, for seconds — and when the clock runs out it throws the animation away and
 * lets `setLocomotion` restate it from the simulation on the same frame.
 *
 * **Why 1.5 seconds is safe.** An honest jump-while-moving holds the air pose for at most
 * **567 ms**, measured over twelve episodes in a live match, with nothing over 600; the whole
 * replicated chain at 36 % packet loss holds it for **317 ms** worst case. 1.5 s is over twice
 * the longest honest episode. The cost when it is wrong is one body standing upright during the
 * tail of a fall longer than a second and a half, which no drop on these maps produces short of
 * the kill plane. The cost of not having it is a body stuck for a whole life, which is what was
 * reported, four times.
 */
const AIR_POSE_WATCHDOG_SECONDS = 1.5;

/** How far through the swap clip the weapon is lowest, which is when one becomes the other. */
const SWAP_AT = 0.34;
//#endregion

// ================================== CLASS CharacterAnimator =================================== \\
//#region Class CharacterAnimator
/**
 * Per-avatar animation state. Clips are shared templates, but the mixer and actions in this
 * class are never shared between characters.
 *
 * Four kinds of thing play here, in priority order:
 *
 * 1. a **death**, which ends everything else until `endDeath`;
 * 2. the **ground edge** (`jumpLaunch` / `jumpLand`), which interrupts whatever is playing —
 *    the only thing here that does. See `setLocomotion` for the two reasons;
 * 3. a **transition**: a one-shot that owns the body until its clip finishes, with the requested
 *    loop waiting behind it. The crouch edge drives it (`standToCrouch` / `crouchToStand`, in the
 *    held weapon's version);
 * 2b. the **slide**, which owns the body from the tick the stance says `SLIDE` to the tick it
 *    says anything else, and is fitted to the slide rather than played at its authored speed —
 *    see `SLIDE_CLIP_WINDOW`. It is not a transition because it does not finish on its own: the
 *    simulation ends it, early for a jump or a wall, and the body leaves it for whatever comes next;
 * 3b. the **air**: once `jumpLaunch` has finished and the body has not landed, its clamped last
 *    frame is held rather than handed back, because that frame is the pose and the air is as long
 *    as the physics says;
 * 4. an **action** one-shot (a reload) that stands in for the locomotion loop while the input
 *    says the actor is doing it, then hands back to the loop;
 * 5. the **locomotion loop** the selector names.
 *
 * And over all five, on the upper body only, the **throw** (`ThrowLayer`, 2026-09-28): the spine
 * and the arms posed from the throw clip after the mixer has posed everything else, so a grenade is
 * held, cooked and thrown over whatever the legs are doing. Under it, the same way, the hand-made
 * clips (`PoseLayer`, 2026-12-26): a knife swing, a weapon change, hands on a bomb, a shield arm.
 *
 * Which variant of a slot plays is `variantFor`'s answer from `setLife` (M13 Phase D); this
 * class never chooses one itself.
 */
export class CharacterAnimator {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly mixer: THREE.AnimationMixer;
  private readonly actions = new Map<string, THREE.AnimationAction>();
  private active: Playing | null = null;
  private transition: Playing | null = null;
  /** The slide clip while the body is sliding, or null. See `SLIDE_CLIP_WINDOW`. */
  private slide: Playing | null = null;
  private wasSliding = false;
  private action: Playing | null = null;
  private pendingLocomotion: CharacterAnimationId | null = null;
  private dead = false;
  private wasLow = false;
  /** The upper body while a grenade is out. See `ThrowLayer`. */
  private readonly throwLayer: ThrowLayer;
  private wasAirborne = false;
  /** The upper body while it does one of `PoseClips`' acts. */
  private readonly act: PoseLayer;
  /** The upper body behind a riot shield, under everything else it does. */
  private readonly carry: PoseLayer;
  /** The knife bit as it was last frame: one swing for each time it comes up. */
  private wasSwinging = false;
  private working = false;
  private shielded = false;
  /** Seconds the raw ground state has disagreed with `wasAirborne`. See `GROUND_EDGE_GRACE`. */
  private airborneHeldFor = 0;
  /** Seconds this body has been drawn in the air pose. See `AIR_POSE_WATCHDOG_SECONDS`. */
  private airPoseHeldFor = 0;
  /**
   * Set when the watchdog trips: this body's claim to be airborne is no longer believed, until
   * it says something else at least once.
   *
   * Without the latch the watchdog is a flicker rather than a fix. If whatever feeds the stance
   * is stuck on `AIRBORNE` — which is what every report looks like — resetting the animation
   * would start the launch again on the next frame, and the body would cycle through the air
   * pose every second and a half for ever. One wrong claim, once, and then it is ignored.
   */
  private airPoseDistrusted = false;
  /** The loop the mixer has been told about, the one arguing for its place, and for how long. */
  private settledLoop: CharacterAnimationId | null = null;
  private candidateLoop: CharacterAnimationId | null = null;
  private candidateHeldFor = 0;
  private entityId = 0;
  private spawnSerial = 0;

  private readonly onFinished = (event: { action?: THREE.AnimationAction }): void => {
    const finished = this.transition;
    if (finished === null || event.action !== finished.action) return;
    const wasLaunch = finished.id === 'jumpLaunch';
    this.transition = null;
    const next = this.pendingLocomotion;
    this.pendingLocomotion = null;
    /**
     * The launch's last frame **is** the air pose, so a body still off the ground keeps it
     * (`clampWhenFinished`) instead of being handed back to a loop.
     *
     * This is the half of the air hold that `setLocomotion` cannot do. It can decline to ask for
     * a loop on the frames after the clip ends, and it does — but the clip ending is an event, and
     * this handler was already several lines into starting a standing idle by the time the next
     * frame arrived. Measured in a live match: a 0.6 s jump spent its last 30 ms standing upright
     * in mid-air, which on a long fall is the whole descent.
     */
    if (wasLaunch && this.wasAirborne) return;
    if (!this.dead && next !== null) this.playLoop(next);
  };
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(
    private readonly root: THREE.Object3D,
    private readonly definition: CharacterDefinition,
    private readonly clips: ReadonlyMap<CharacterAnimationId, readonly THREE.AnimationClip[]>,
  ) {
    this.mixer = new THREE.AnimationMixer(root);
    this.mixer.addEventListener('finished', this.onFinished);
    this.throwLayer = new ThrowLayer(root, clips);
    this.act = new PoseLayer(root, clips, definition.rig.animationTranslationScale);
    this.carry = new PoseLayer(root, clips, definition.rig.animationTranslationScale);
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  get isDying(): boolean {
    return this.dead;
  }

  /**
   * Whether the clip playing now holds a firearm, and so may receive the presentation
   * support-hand constraint. The answer is the catalog's — see
   * `CharacterAnimationDefinition.weaponReady` — not a list kept here.
   */
  get supportsWeaponSupportGrip(): boolean {
    const active = this.active;
    return active !== null && active.definition.weaponReady;
  }

  /** What the act in progress has in the hand. */
  get holding(): PoseClip['hand'] {
    return this.act.playing?.hand ?? 'weapon';
  }

  /** A swap is on its way down: the old weapon is still the one to draw. */
  get lowering(): boolean {
    return this.act.playing === WEAPON_SWAP && this.act.progress < SWAP_AT;
  }

  /** The body is changing weapons. A knife swing or a throw in progress has the hands, and keeps them. */
  beginSwap(): void {
    if (this.act.playing === null) this.act.play(WEAPON_SWAP);
  }

  /** The body is planting or defusing. */
  setWorking(on: boolean): void {
    this.working = on;
  }

  /** The body has a riot shield on its arm. */
  setShielded(on: boolean): void {
    this.shielded = on;
  }

  /**
   * Which life this body is on. Locomotion variants are dealt from it, so they are re-dealt
   * at every respawn and identical on every client (see `variantFor`).
   */
  setLife(entityId: number, spawnSerial: number): void {
    this.entityId = entityId;
    this.spawnSerial = spawnSerial;
  }

  /**
   * Select a loop from authoritative presentation state; never moves the actor transform.
   *
   * `dt` is the render delta the two settling rules are measured in — see `GROUND_EDGE_GRACE`
   * and `LOOP_SETTLE_SECONDS`. Nothing here is smoothed: the facts are still the simulation's,
   * they are merely believed a little later, because a sample that disagrees with its neighbours
   * for two frames is noise everywhere except in the place that reads it as an event.
   */
  setLocomotion(
    input: ActorAnimationInput,
    planarSpeed: number,
    armed: boolean,
    pistol: boolean,
    dt: number,
  ): void {
    if (this.dead) return;
    this.watchAirPose(dt);

    const desired = this.settleLoop(
      // The loop already on the body decides which side of the run band it is on — see
      // `RUN_RELEASE_SPEED`. `settledLoop` and not `active`, because `active` is whatever clip is
      // in front, which during a reload or a throw is not a locomotion loop at all.
      selectLocomotion(input, planarSpeed, armed, pistol, isRunLoop(this.settledLoop)),
      dt,
    );
    const low = isLowStance(input);
    const sliding = input.stance === 'SLIDE';
    // One honest claim clears the distrust the watchdog set: a body that says anything other
    // than `AIRBORNE`, even for one frame, is a body whose stance is moving again.
    const rawAirborne = isAirborne(input);
    if (!rawAirborne) this.airPoseDistrusted = false;
    const airborne = this.settleAirborne(rawAirborne && !this.airPoseDistrusted, dt);

    // The crouch edge has an authored transition in each direction (M13 D; before the
    // library had `standToCrouch`, the way down was `crouchToStand` played backwards, and the
    // trap in that — the cross-fade's time warp divides by the time scale and flips a negative
    // one — is on record in PLAN.md, Phase C3). The loop that was asked for waits until the
    // transition finishes. The slide has a clip of its own and a branch of its own; every
    // other stance change cross-fades between loops, which is safer than pretending the asset
    // pack covers the mantle.
    if (!this.handleGroundOrSlideEdge(sliding, airborne, desired)) {
      if (this.transition !== null) {
        this.pendingLocomotion = desired;
      } else if (airborne) {
        // Still off the ground with the launch finished: hold its clamped last frame, which is
        // the air pose, and ask for nothing else. Measured in a live match before this branch
        // existed — the 0.55 s launch ended 30 ms before the landing and the body spent that
        // frame in a standing idle, which on a long fall is a man descending a lift shaft at
        // attention. The loop the landing hands back to is still tracked, so the body comes down
        // into whatever the simulation says it is doing.
        this.pendingLocomotion = desired;
        this.action = null;
      } else if (this.wasLow !== low) {
        this.begin(selectStanceTransition(low, pistol), desired);
      } else {
        this.playActionOrLoop(input, planarSpeed, desired);
      }
    }

    this.wasLow = low;
    this.wasSliding = sliding;
    this.wasAirborne = airborne;
    // Whatever the legs were just given, the arms are the throw's while a grenade is out.
    this.throwLayer.step(input, planarSpeed, dt);
    this.stepAct(input, dt);
    this.stepCarry(input, dt);
  }

  /**
   * `variant` is the simulation's `deathVariant`, already dealt from `(entityId, deathSerial)`
   * and identical on the server, so the slot's clips are indexed by it rather than dealt again
   * here; `DEATH_VARIANTS` stays the simulation's count and the catalogue's is folded into it
   * (`check:animations` keeps the two dividing).
   */
  beginDeath(input: ActorAnimationInput, variant: number): void {
    this.dead = true;
    // A body falls as the death clip has it, arms and all.
    this.throwLayer.reset();
    this.act.reset();
    this.carry.reset();
    this.pendingLocomotion = null;
    this.transition = null;
    this.slide = null;
    this.action = null;
    const id = selectDeath(input);
    const count = this.clips.get(id)?.length ?? 0;
    this.playOneShot(id, count > 0 ? ((variant % count) + count) % count : 0);
  }

  endDeath(): void {
    if (!this.dead) return;
    this.resetToStand();
  }

  /**
   * Throw every pose away and start this body over, standing.
   *
   * **Why this is public and unconditional** (2026-11-23, after #87 was chased through four
   * layers and came back): a body's animation state is only ever as good as the events this
   * client happened to see, and a client misses events routinely. A body that dies out of view
   * is dormant (protocol 28), so this client is never told it fell; its respawn used to reach
   * `endDeath`, find `dead` false, and return without touching anything — carrying whatever
   * clip was clamped on the body, the air pose included, straight into the new life.
   *
   * So the rule is now the blunt one, and it is the right one for presentation state: **a new
   * life, or a body walking back into view, starts from nothing.** No latch, no held clip, no
   * settle timer survives either edge. There is nothing to be clever about — the simulation is
   * the authority for every fact here, and the next `setLocomotion` call, one frame later,
   * restates all of them. What this throws away is only this client's guess.
   */
  resetToStand(): void {
    this.dead = false;
    this.airPoseHeldFor = 0;
    this.airPoseDistrusted = false;
    this.throwLayer.reset();
    this.act.reset();
    this.carry.reset();
    this.wasSwinging = false;
    this.transition = null;
    this.action = null;
    this.pendingLocomotion = null;
    this.slide = null;
    this.wasLow = false;
    this.wasSliding = false;
    this.wasAirborne = false;
    this.airborneHeldFor = 0;
    this.settledLoop = null;
    this.candidateLoop = null;
    this.candidateHeldFor = 0;
    this.active = null;
    this.mixer.stopAllAction();
    // Flush property bindings so the body starts from its bind pose rather than from the last
    // frame of whatever was clamped on it. The next `setLocomotion` call starts the right loop.
    this.mixer.update(0);
  }

  update(dt: number): void {
    if (dt > 0) this.mixer.update(dt);
    // After the mixer, which has just posed every bone: the acts and then the throw take the
    // upper body over it.
    this.carry.apply();
    this.act.apply();
    this.throwLayer.apply();
  }

  dispose(): void {
    this.mixer.removeEventListener('finished', this.onFinished);
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.root);
    this.actions.clear();
    this.active = null;
    this.transition = null;
    this.slide = null;
    this.action = null;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * Which of `PoseClips`' acts has the upper body. A throw outranks them all, as it does in the
   * simulation, and a slide lays the whole body down; a swing outranks the bomb and the swap.
   */
  private stepAct(input: ActorAnimationInput, dt: number): void {
    const start = selectUpperBodyStart(input);
    const playing = this.act.playing;
    if (input.throwing || input.stance === 'SLIDE') {
      this.act.release();
    } else if (input.meleeing && !this.wasSwinging) {
      this.act.play(KNIFE_SWING, MELEE_SWING_SECONDS, start);
    } else if (this.working) {
      if (playing === null) this.act.play(WORK_ON_BOMB, undefined, start);
    } else if (playing === WORK_ON_BOMB || (playing === WEAPON_SWAP && input.firing)) {
      // Done with the bomb, or already shooting with what it was still bringing up.
      this.act.release();
    }
    this.wasSwinging = input.meleeing;
    this.act.over(start);
    this.act.step(dt);
  }

  /** The shield arm, except while the library has a reload to show with those hands. */
  private stepCarry(input: ActorAnimationInput, dt: number): void {
    const start = selectUpperBodyStart(input, true);
    const wanted = this.shielded && !input.reloading && input.stance !== 'SLIDE';
    if (!wanted) this.carry.release();
    else if (this.carry.playing === null) this.carry.play(SHIELD_CARRY, undefined, start);
    this.carry.over(start);
    this.carry.step(dt);
  }

  /**
   * The three branches that answer to a *change of footing*, in their priority order. True when
   * one of them took the frame.
   *
   * The ground edge is first and it **interrupts**, which none of the others do. Two reasons, and
   * the first was measured rather than reasoned: a jump shorter than the 0.55 s launch clip never
   * showed its landing at all, because the launch still owned the body on the frame the feet
   * touched down — a 330 ms hop played half a launch and went back to idle. The second is the
   * standing rule of this area: leaving or meeting the ground moves the hitbox layout, and a body
   * drawn in a pose its boxes disagree with is the defect M13 C2 found on the sliding body. A
   * stance transition already playing is dropped here. A throw or a knife swing is not: it is the
   * upper body's, and it carries on over the jump.
   *
   * It also outranks the crouch edge, and `wasLow` is advanced by the caller either way — so a
   * body that jumps out of a kneel does not stand up in mid-air and does not owe a
   * `crouchToStand` on the way down. What it lands in is whatever the simulation says it is doing.
   *
   * Including a slide: at 20 snapshots a second a body can land and start one between two of
   * them, and handing `jumpLand` a slide to resume would play the whole clip from its run-in.
   *
   * The slide edge comes second, before the crouch edge — which it also is, since `SLIDE` is a low
   * stance. Without it a slide would open with `standToCrouch` and close with `crouchToStand`, and
   * neither is what a body does going into or out of one.
   */
  private handleGroundOrSlideEdge(sliding: boolean, airborne: boolean, desired: CharacterAnimationId): boolean {
    if (this.wasAirborne !== airborne) {
      if (sliding) {
        this.beginSlide();
      } else {
        this.slide = null;
        this.begin(selectGroundTransition(airborne), desired);
      }
      return true;
    }
    if (sliding !== this.wasSliding) {
      if (sliding) this.beginSlide();
      else this.endSlide(desired);
      return true;
    }
    if (sliding) {
      this.holdSlide();
      return true;
    }
    return false;
  }

  /**
   * The last branch: the action one-shot that stands in for the loop while the input says the
   * actor is doing it, or the loop itself.
   *
   * The reload is fitted to the magazine it is drawing rather than played at the clip's own
   * speed, and it is started once — restarting it every frame the bit is up would be a body
   * reloading forever.
   */
  private playActionOrLoop(input: ActorAnimationInput, planarSpeed: number, desired: CharacterAnimationId): void {
    const action = selectAction(input, planarSpeed);
    if (action === null) {
      this.action = null;
      this.playLoop(desired);
      return;
    }
    if (this.action?.id === action) return;
    this.action = this.playOneShot(action, 0);
    fitToSeconds(this.action.action, input.reloadSeconds);
  }

  /**
   * Into the slide: the clip's slide window, fitted to the simulation's slide.
   *
   * Everything else the body was doing is dropped, the way the ground edge drops it — a slide
   * moves the hitbox layout on its first tick, so a stance transition or a throw still playing
   * would be a body drawn in one pose and shot in another.
   */
  private beginSlide(): void {
    this.transition = null;
    this.pendingLocomotion = null;
    this.action = null;
    const started = this.playOneShot('slide', 0, SLIDE_FADE_IN_SECONDS);
    started.action.time = SLIDE_CLIP_WINDOW.start;
    fitToSeconds(started.action, SLIDE_SECONDS, SLIDE_CLIP_WINDOW.end - SLIDE_CLIP_WINDOW.start);
    this.slide = started;
  }

  /**
   * Hold the last frame of the window rather than play into the get-up. A remote body's slide
   * reaches here late by up to a snapshot, and the clip past the window stands the body up
   * inside a layout that is still lying down.
   */
  private holdSlide(): void {
    const action = this.slide?.action;
    if (action === undefined || action.time < SLIDE_CLIP_WINDOW.end) return;
    action.time = SLIDE_CLIP_WINDOW.end;
    action.paused = true;
  }

  /** Out of the slide, into whatever the stance is now — the cross-fade is the get-up. */
  private endSlide(next: CharacterAnimationId): void {
    this.slide = null;
    this.playLoop(next);
  }

  /**
   * The locomotion loop the mixer is told about: the one wanted, once it has been wanted for
   * `LOOP_SETTLE_SECONDS` without interruption.
   *
   * The first answer of a life is taken immediately — a body that spawns running should not walk
   * for a tenth of a second first, and there is no loop in flight for it to disturb. So is either
   * side of a slide: it is the stance, which does not flicker at a threshold the way a speed does,
   * and its hitbox layout changes on the tick the stance does.
   */
  private settleLoop(desired: CharacterAnimationId, dt: number): CharacterAnimationId {
    const slideEdge = desired === 'slide' || this.settledLoop === 'slide';
    if (this.settledLoop === null || desired === this.settledLoop || slideEdge) {
      this.settledLoop = desired;
      this.candidateLoop = null;
      this.candidateHeldFor = 0;
      return desired;
    }
    if (desired !== this.candidateLoop) {
      this.candidateLoop = desired;
      this.candidateHeldFor = 0;
    }
    this.candidateHeldFor += Math.max(0, dt);
    if (this.candidateHeldFor < LOOP_SETTLE_SECONDS) return this.settledLoop;
    this.settledLoop = desired;
    this.candidateLoop = null;
    this.candidateHeldFor = 0;
    return desired;
  }

  /**
   * The last word on the air pose: hold it too long and the animation is thrown away (#87).
   *
   * Keyed on the clip that is actually in front rather than on any belief about why it is
   * there, because the belief is the thing that kept turning out to be wrong. `jumpLaunch` is
   * the only clip that can hold a body knees-up — it clamps on its last frame on purpose, and
   * that frame *is* the air pose — so if it is still the active clip after
   * `AIR_POSE_WATCHDOG_SECONDS`, the body is stuck whatever the reason.
   *
   * Running at the top of `setLocomotion` is what makes the recovery invisible: the reset lands
   * and the rest of the same call picks a loop from this frame's input, so nothing is ever
   * drawn in the bind pose.
   */
  private watchAirPose(dt: number): void {
    if (this.active?.id !== 'jumpLaunch') {
      this.airPoseHeldFor = 0;
      return;
    }
    this.airPoseHeldFor += Math.max(0, dt);
    if (this.airPoseHeldFor < AIR_POSE_WATCHDOG_SECONDS) return;
    this.resetToStand();
    // After the reset, which clears it: this body does not get to claim the air again until it
    // has claimed something else first. See `airPoseDistrusted`.
    this.airPoseDistrusted = true;
  }

  /**
   * The ground state the jump pair is played from: the raw one, once it has held long enough to
   * be a jump rather than a stair. See `GROUND_EDGE_GRACE` for the measurement and for why
   * landing is not made to wait.
   */
  private settleAirborne(raw: boolean, dt: number): boolean {
    if (raw === this.wasAirborne) {
      this.airborneHeldFor = 0;
      return this.wasAirborne;
    }
    // Coming down is believed on the frame it happens; going up has to earn it.
    if (!raw) {
      this.airborneHeldFor = 0;
      return raw;
    }
    this.airborneHeldFor += Math.max(0, dt);
    return this.airborneHeldFor >= GROUND_EDGE_GRACE ? true : this.wasAirborne;
  }

  /** Start a one-shot that owns the body, with `resume` waiting behind it. */
  private begin(id: CharacterAnimationId, resume: CharacterAnimationId): Playing {
    this.pendingLocomotion = resume;
    this.action = null;
    const started = this.playOneShot(id, 0);
    this.transition = started;
    return started;
  }

  /** The variant of a locomotion slot this life wears. */
  private lifeVariant(id: CharacterAnimationId): number {
    return variantFor(id, this.entityId, this.spawnSerial, this.clips.get(id)?.length ?? 0);
  }

  private resolve(id: CharacterAnimationId, variant: number): Playing {
    const variants = this.clips.get(id);
    const clip = variants?.[variant];
    const definition = this.definition.animations[id][variant];
    if (clip === undefined || definition === undefined) {
      throw new Error(`Character animation "${id}" variant ${variant} was not preloaded.`);
    }
    const key = `${id}/${variant}`;
    let action = this.actions.get(key);
    if (action === undefined) {
      action = this.mixer.clipAction(clip);
      action.setLoop(definition.loop ? THREE.LoopRepeat : THREE.LoopOnce, definition.loop ? Infinity : 1);
      action.clampWhenFinished = !definition.loop;
      this.actions.set(key, action);
    }
    return { id, definition, action };
  }

  private playLoop(id: CharacterAnimationId): void {
    if (this.active?.id === id && this.transition === null) return;
    this.startAction(this.resolve(id, this.lifeVariant(id)), CROSS_FADE_SECONDS);
  }

  private playOneShot(id: CharacterAnimationId, variant: number, fadeSeconds = CROSS_FADE_SECONDS): Playing {
    return this.startAction(this.resolve(id, variant), fadeSeconds);
  }

  /**
   * Put `next` in front: reset it to frame 0 at full weight and speed, and cross-fade the clip it
   * replaces out underneath it.
   *
   * The reset is what makes a loop change cost a restart, which is why `LOOP_SETTLE_SECONDS` and
   * `GROUND_EDGE_GRACE` exist — everything that reaches here has already earned its place.
   */
  private startAction(next: Playing, fadeSeconds: number): Playing {
    const previous = this.active?.action ?? null;
    next.action.reset();
    next.action.enabled = true;
    next.action.setEffectiveWeight(1);
    next.action.setEffectiveTimeScale(1);
    next.action.play();
    if (previous !== null && previous !== next.action) next.action.crossFadeFrom(previous, fadeSeconds, true);
    this.active = next;
    return next;
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * Play a one-shot so it ends when the thing it depicts does. A 3.3 s reload clip on a 1.7 s
 * SMG plays at ×1.95 and is over when the magazine is; on a 4.4 s LMG it plays at ×0.75. Left
 * alone when the duration is unknown (0), and never made absurd: a clip is not stretched past
 * three times its length or squeezed under a third.
 *
 * `span` is how much clip there is left to fit, for the one caller that is partway through: a
 * released throw has to get its remaining 45 % into the 0.42 s the simulation gives the arm, and
 * fitting the whole clip into that would put the tail at ×7 and hit the clamp instead.
 */
function fitToSeconds(action: THREE.AnimationAction, seconds: number, span?: number): void {
  if (!(seconds > 0)) return;
  const duration = span ?? action.getClip().duration;
  if (!(duration > 0)) return;
  const scale = THREE.MathUtils.clamp(duration / seconds, 1 / 3, 3);
  action.setEffectiveTimeScale(scale);
}
//#endregion
