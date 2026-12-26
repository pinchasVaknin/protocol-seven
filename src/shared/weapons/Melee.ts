/**
 * The knife (post-M8 playtest; given a blade in round 2).
 *
 * The state machine below is unchanged — QA's report was that the mechanic "works well
 * technically and kills in one hit" and only the *presentation* was wrong. Post-M8 shipped it
 * as a weapon bash because a second viewmodel looked like a lot of machinery for a half-second
 * arc. It is not, as it turns out: a knife has no magazine, no charging handle, no muzzle and
 * no sights, so it is one static group and one three-pose arc. See `weapons/KnifeMesh.ts` for
 * the model and `ViewmodelAnim.poseKnife` for the swing; nothing in this file needed to know.
 *
 * ## Why it is its own system and not a weapon
 *
 * The obvious implementation is a third `Inventory` slot, and it is wrong for the reason the
 * inventory exists: a slot is something you *swap to*, with a put-away, a take-out and a
 * `raise` that gates firing. A knife is none of that — it is a thing you do while holding the
 * rifle, and the rifle is still in your hands afterwards. Modelling it as a slot would mean a
 * swap animation on both sides of every swing and a weapon that can be "left out".
 *
 * So it is a small state machine that runs alongside `WeaponSystem`, borrows its own
 * `WeaponDef` for the damage door, and lowers the rifle for the duration by the same
 * `fireBlocked` flag a grenade throw already uses. One rule for "something else has the
 * hands", three things that can set it.
 *
 * ## The swing has three parts and only one of them touches anything
 *
 * `WINDUP` is the arm coming back, `STRIKE` is the few ticks the blade is out in front and the
 * hitbox test runs, and `RECOVER` is the rifle coming back up.
 *
 * ## A blade is not a bullet (2026-12-26)
 *
 * The test was one ray down the crosshair on one tick, a tenth of a second after the press. The
 * human: five or six stabs at arm's length and not one lands, each missing by a centimetre. A
 * body half a metre wide that is strafing, seen from a metre away, is off any single line most of
 * the time. So the test is a fan of rays as wide as an arm swings (`FAN`), asked again on each
 * tick of a short strike until one of them lands.
 *
 * Both stay narrow enough for what the single ray was protecting: the fan is 25 degrees either
 * side, so nobody beside or behind the swinger is in it, and the strike is four ticks. Every ray
 * still has a world segment check behind it, so a knife cannot reach through a wall.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { makeDamageRequest, type DamageRequest, type DamageSystem } from '../combat/DamageSystem';
import { makeRigHit, type RigHit } from '../combat/HitboxRig';
import { EV, type GameBus } from '../core/Events';
import { DT } from '../core/Loop';
import { clamp01 } from '../core/MathUtil';
import type { PlayerSim } from '../player/PlayerState';
import type { CollisionWorld } from '../world/CollisionWorld';
import { makeRayHit, type RayHit } from '../world/Geometry';
import { registerWeaponDef } from './AnyWeapon';
import { AR_DEFAULT, cloneWeaponDef, type WeaponDef } from './WeaponDefs';
import { simCos, simSin } from '../core/SimMath';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export type MeleePhase = 'IDLE' | 'WINDUP' | 'STRIKE' | 'RECOVER';

export interface MeleeDeps {
  readonly world: CollisionWorld;
  readonly damage: DamageSystem;
  readonly bus: GameBus;
  /** Who is swinging. Stamps the damage request, so the killfeed credits the right operator. */
  readonly sourceId: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** The knife's id in the killfeed and at the end of the wire's weapon table (v30). */
export const MELEE_WEAPON_ID = 'melee_knife';

/** Seconds the arm takes to come back before the strike can land. */
const WINDUP_SECONDS = 0.09;
/** Seconds the blade is out in front, looking for somebody. Four ticks. */
const STRIKE_SECONDS = 3 * DT;
/** Seconds after the strike before the weapon is usable again. */
const RECOVER_SECONDS = 0.4;
/** Seconds between the *start* of one swing and the earliest start of the next. */
const COOLDOWN_SECONDS = 0.72;

/**
 * The whole swing, wind-up through recovery: what `busy` is true for, and the window the
 * third-person knife clip is fitted into (`CharacterAnimator`).
 *
 * Exported so the animation is a function of the timing rather than a second copy of it. The
 * 1.583 s clip plays at ×2.93 against this, which is inside `fitToSeconds`'s ×3 guard — worth
 * knowing, because a longer swing here makes the clip slower and a shorter one hits the clamp.
 */
export const MELEE_SWING_SECONDS = WINDUP_SECONDS + STRIKE_SECONDS + RECOVER_SECONDS;

/**
 * Reach, metres, from the eye.
 *
 * Deliberately short. 2.0 m is roughly an arm plus a lunge and it is the number that makes
 * knifing a decision rather than a ranged option — at 3 m it starts winning fights the rifle
 * should have won.
 */
const MELEE_RANGE = 2.0;

/**
 * Where the blade is looked for, as turns off the crosshair in radians, nearest it first: the
 * person being looked at is always the one stabbed, and somebody at the edge only when nobody is
 * nearer the middle. Eight degrees apart is 28 cm at full reach, less than a body is wide.
 */
const FAN_YAW = [0, -0.14, 0.14, -0.28, 0.28, -0.42, 0.42];
const FAN_PITCH = [0, -0.2, 0.2];

/**
 * Damage. Lethal against a full-health operator with a wide margin, and it stays lethal
 * through the limb multiplier, which is what stops a connecting knife reading as a whiff
 * because it clipped an arm.
 *
 * **Doubled with the health pool** (2026-09-24): 190 against 100 HP was 1.9x a full operator,
 * and at 200 it was not a kill at all — the one weapon in the game whose whole contract is
 * that a connecting hit ends the fight. 380 restores the ratio, and the margin it buys is
 * concrete: ARMOUR PLATE grants +50 overhealth and stacks, so this one-shots an operator
 * carrying **three** plates. Nothing finite one-shots an unbounded stack; this is the number
 * that means "twice a full operator", which is what the sentence above has always claimed.
 */
const MELEE_DAMAGE = 380;

let knifeDef: WeaponDef | null = null;

const evSwing = { sourceId: 0, x: 0, y: 0, z: 0, hit: false, lethal: false };
//#endregion

// ======================================== CLASS Melee ========================================= \\
//#region Class Melee
export class Melee {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  phase: MeleePhase = 'IDLE';

  /** True on the tick a swing connected. Read by the feedback layer for the hitmarker. */
  hitThisTick = false;
  /** True on the tick a swing killed. */
  lethalThisTick = false;

  private timer = 0;
  private cooldown = 0;
  private readonly request: DamageRequest;
  private readonly rigHit: RigHit = makeRigHit();
  private readonly bestHit: RigHit = makeRigHit();
  private readonly ray: RayHit = makeRayHit();
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(private readonly deps: MeleeDeps) {
    this.request = makeDamageRequest(meleeWeapon());
    this.request.sourceId = deps.sourceId;
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * True while the knife owns the hands.
   *
   * Read by `Match` into `WeaponSystem.fireBlocked` and by the viewmodel, so what you can do
   * and what you can see agree — the same contract `ThrowController.busy` has.
   */
  get busy(): boolean {
    return this.phase !== 'IDLE';
  }

  /**
   * 0..1 through the whole swing, for the viewmodel.
   *
   * One number across all three phases rather than one per phase: the animation is a single
   * arc, and giving it three inputs would let the pose disagree with the state machine.
   */
  get fraction(): number {
    if (this.phase === 'IDLE') return 0;
    const total = MELEE_SWING_SECONDS;
    return clamp01((total - this.remainingSeconds) / total);
  }

  /**
   * Whether the next `step` is one of the few ticks that touch anything.
   *
   * For the server, which resolves the strike against what the swinger was looking at and has
   * to put the world there first (S4.13). Asked before the step rather than answered by it,
   * because by then the search has run. The arithmetic is `step`'s own.
   */
  get strikesNextStep(): boolean {
    return this.phase === 'STRIKE' || (this.phase === 'WINDUP' && this.timer - DT <= 0);
  }

  /** Seconds of the swing still to run, zero when the hands are free. The pose's clock. */
  get remainingSeconds(): number {
    if (this.phase === 'IDLE') return 0;
    if (this.phase === 'WINDUP') return this.timer + STRIKE_SECONDS + RECOVER_SECONDS;
    return this.phase === 'STRIKE' ? this.timer + RECOVER_SECONDS : this.timer;
  }

  reset(): void {
    this.phase = 'IDLE';
    this.timer = 0;
    this.cooldown = 0;
    this.hitThisTick = false;
    this.lethalThisTick = false;
  }

  /**
   * One sim tick. `pressed` is the edge, computed in the sim from the bitfield (S4.2).
   *
   * `alive` is false while dead, for the same reason `ThrowController` takes it: a corpse
   * must not finish a swing, and a swing that survived a respawn would land on whoever
   * happened to be standing in front of the next life.
   */
  step(pressed: boolean, sim: PlayerSim, alive: boolean): void {
    this.hitThisTick = false;
    this.lethalThisTick = false;

    if (!alive) {
      this.reset();
      return;
    }

    if (this.cooldown > 0) this.cooldown = Math.max(0, this.cooldown - DT);

    if (this.phase === 'IDLE') {
      if (pressed && this.cooldown <= 0) this.begin();
      return;
    }

    this.timer -= DT;
    if (this.phase === 'WINDUP' && this.timer <= 0) {
      this.phase = 'STRIKE';
      this.timer = STRIKE_SECONDS;
    }
    if (this.phase === 'STRIKE') {
      const last = this.timer <= DT / 2;
      if (!this.strike(sim, last) && !last) return;
      this.phase = 'RECOVER';
      // What the strike did not use goes to the recovery: a swing is one length, hit or miss.
      this.timer += RECOVER_SECONDS;
      return;
    }
    if (this.timer > 0) return;
    this.phase = 'IDLE';
    this.timer = 0;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private begin(): void {
    this.phase = 'WINDUP';
    this.timer = WINDUP_SECONDS;
    this.cooldown = COOLDOWN_SECONDS;
  }

  /**
   * One tick of the blade out in front. True when it reached somebody, which ends the strike.
   *
   * A miss is only announced on the last tick, so a swing is heard once and not once a tick.
   */
  private strike(sim: PlayerSim, last: boolean): boolean {
    for (const pitch of FAN_PITCH) {
      for (const yaw of FAN_YAW) {
        const targetId = this.search(sim, sim.yaw + yaw, sim.pitch + pitch);
        if (targetId < 0) continue;
        this.landSwing(sim, targetId, this.bestHit.t);
        return true;
      }
    }
    if (last) {
      this.aimAlong(sim, sim.yaw, sim.pitch, MELEE_RANGE);
      this.deps.bus.emit(EV.MeleeSwing, evSwing);
    }
    return false;
  }

  /**
   * The nearest body on one line from the eye, or -1, with nothing solid in between.
   *
   * The pitch is kept, so knifing somebody below you on a ramp works and knifing the floor does
   * not connect with the man standing on the walkway above it. A team-mate is passed over, as a
   * round passes through one: he must not swallow the stab meant for the enemy beside him.
   */
  private search(sim: PlayerSim, yaw: number, pitch: number): number {
    const ox = sim.x;
    const oy = sim.y + sim.eyeHeight;
    const oz = sim.z;
    const cp = simCos(pitch);
    const dx = -simSin(yaw) * cp;
    const dy = simSin(pitch);
    const dz = -simCos(yaw) * cp;

    let bestT = MELEE_RANGE;
    let bestId = -1;
    for (const target of this.deps.damage.list) {
      if (target.entityId === this.deps.sourceId) continue;
      if (!target.health.alive || target.invulnerable === true) continue;
      if (this.deps.damage.areFriendly(this.deps.sourceId, target.entityId)) continue;
      if (!target.rig.raycast(ox, oy, oz, dx, dy, dz, MELEE_RANGE, this.rigHit)) continue;
      if (this.rigHit.t >= bestT) continue;
      bestT = this.rigHit.t;
      bestId = target.entityId;
      copyRigHit(this.rigHit, this.bestHit);
    }
    if (bestId < 0) return -1;

    // A wall between the eye and the target means the arm never got there. Checked after the
    // rig search rather than before, because the segment is only known once a target is.
    this.aimAlong(sim, yaw, pitch, bestT);
    return this.deps.world.segmentClear(ox, oy, oz, evSwing.x, evSwing.y, evSwing.z, this.ray) ? bestId : -1;
  }

  /** Point `evSwing` at a place `reach` metres from the eye, as a swing that touched nobody yet. */
  private aimAlong(sim: PlayerSim, yaw: number, pitch: number, reach: number): void {
    const cp = simCos(pitch);
    evSwing.sourceId = this.deps.sourceId;
    evSwing.x = sim.x - simSin(yaw) * cp * reach;
    evSwing.y = sim.y + sim.eyeHeight + simSin(pitch) * reach;
    evSwing.z = sim.z - simCos(yaw) * cp * reach;
    evSwing.hit = false;
    evSwing.lethal = false;
  }

  /**
   * The blade arrived. Fill the damage request from the hit the search left in `bestHit` and
   * the point already written into `evSwing`, then announce what it did.
   */
  private landSwing(sim: PlayerSim, bestId: number, bestT: number): void {
    const req = this.request;
    req.weapon = meleeWeapon();
    req.targetId = bestId;
    req.zone = this.bestHit.zone;
    req.upperTorso = this.bestHit.upper;
    req.distance = bestT;
    req.penetrationRetain = 1;
    req.x = evSwing.x;
    req.y = evSwing.y;
    req.z = evSwing.z;
    // The eye the swing was taken from. A blade is as directional as a round — a shield held
    // towards it is in the way, and the counter to one is to be somewhere else.
    req.originX = sim.x;
    req.originY = sim.y + sim.eyeHeight;
    req.originZ = sim.z;

    const dealt = this.deps.damage.apply(req);
    this.hitThisTick = dealt > 0;
    // `apply` returns 0 for a friendly in a mode with friendly fire off, which is a miss as
    // far as the swinger is concerned — no hitmarker for a knife that bounced off a teammate.
    this.lethalThisTick = dealt > 0 && !this.targetAlive(bestId);
    evSwing.hit = this.hitThisTick;
    evSwing.lethal = this.lethalThisTick;
    this.deps.bus.emit(EV.MeleeSwing, evSwing);
  }

  private targetAlive(entityId: number): boolean {
    return this.deps.damage.get(entityId)?.health.alive === true;
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * The knife's `WeaponDef`.
 *
 * Built by cloning the carbine and overriding what matters, exactly as `streaks/StreakWeapons`
 * does and for the same reason: it guarantees every field the schema requires is present, so
 * adding one cannot leave the knife half-initialised. The killfeed reads `name` off this.
 */
function meleeWeapon(): WeaponDef {
  if (knifeDef !== null) return knifeDef;
  const def = cloneWeaponDef(AR_DEFAULT);
  def.id = MELEE_WEAPON_ID;
  def.name = 'KNIFE';
  def.damage.near = MELEE_DAMAGE;
  def.damage.far = MELEE_DAMAGE;
  // Every zone kills. A knife that needed a torso hit would be a knife that misses.
  def.headshotMult = 1;
  def.limbMult = 1;
  def.upperTorsoMult = 1;
  // No falloff inside its own reach, and it can never be fired beyond it.
  def.damageFalloff.start = 1000;
  def.damageFalloff.end = 1001;
  def.penetration = 0;
  def.minimapPing = false;
  // The one place the knife is built is the one place it is catalogued, as a streak weapon's is.
  // See `anyWeaponDef`: the death report reads its name off the id a kill arrived with.
  registerWeaponDef(def);
  knifeDef = def;
  return def;
}

function copyRigHit(src: RigHit, dst: RigHit): void {
  dst.t = src.t;
  dst.zone = src.zone;
  dst.boxIndex = src.boxIndex;
  dst.upper = src.upper;
  dst.nx = src.nx;
  dst.ny = src.ny;
  dst.nz = src.nz;
}
//#endregion
