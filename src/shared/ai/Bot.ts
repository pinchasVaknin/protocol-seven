// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { BotState, BotTeam, BotTier, StanceId } from '../core/Vocabulary';
import type { SkinId } from '../meta/Skins';
import { HitboxRig, HUMANOID_RIG, rigLayoutFor } from '../combat/HitboxRig';
import type { DamageSystem } from '../combat/DamageSystem';
import { EV, type GameBus } from '../core/Events';
import { Btn, isDown, type MutableInputCommand, type InputCommand } from '../core/InputCommand';
import { angleDelta, clamp } from '../core/MathUtil';
import { DT } from '../core/Loop';
import { Rng } from '../core/Rng';
import { THROW_FOLLOW_THROUGH, THROW_RELEASE_TIME, type ThrowPhase } from '../equipment/ThrowController';
import { Health, type HealthConfig } from '../player/Health';
import type { MovementConfig } from '../player/MovementConfig';
import { PlayerController } from '../player/PlayerController';
import { canStartSlide } from '../player/Slide';
import type { CollisionWorld } from '../world/CollisionWorld';
import type { ViewmodelConfig } from '../weapons/ViewmodelConfig';
import { cloneWeaponDef, heldMoveScale, PISTOL_DEFAULT, type WeaponDef } from '../weapons/WeaponDefs';
import { WeaponSystem } from '../weapons/WeaponSystem';
import { BotBlackboard, FORGET_BELOW } from './BotBlackboard';
import { BotBrain, type BrainDeps } from './BotBrain';
import {
  DEATH_VARIANTS,
  deathVariantFor,
  makeBotVisualState,
  type ActorAnimationInput,
  type BotVisualState,
} from './BotVisualState';
import type { Combatant } from './Combatant';
import { CombatBehaviour } from './CombatBehaviour';
import type { PerceptionConfig, TierConfig, TierTable } from './DifficultyTiers';
import { Path, type PathClient } from './Pathing';
import { weaponProfileFor, type WeaponCombatProfile } from './WeaponProfile';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export interface BotSpec {
  readonly entityId: number;
  readonly displayName: string;
  readonly team: BotTeam;
  readonly tier: BotTier;
  readonly seed: number;
}

export interface BotDeps {
  readonly world: CollisionWorld;
  readonly bus: GameBus;
  readonly damage: DamageSystem;
  readonly movement: MovementConfig;
  readonly healthConfig: HealthConfig;
  readonly weaponDef: WeaponDef;
  readonly viewmodelConfig: ViewmodelConfig;
  readonly tiers: TierTable;
  readonly perceptionConfig: PerceptionConfig;
  readonly brain: BrainDeps;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Inventory slots a bot carries (S5b): the loadout weapon, then the pistol. */
const PRIMARY_SLOT = 0;
const SIDEARM_SLOT = 1;

/**
 * What a bot's routes pay for exposure and for traffic, where they pay at all (S5c-C).
 *
 * At two, a fully exposed cell costs three times its own length, so a route through cover is
 * taken while it is less than about three times as long as the open line through — and a
 * detour longer than that is refused, which is what keeps a cautious bot from walking the
 * long way round the map to avoid one doorway.
 */
const ROUTE_CAUTION = 2;
const ROUTE_AVOID_TRAFFIC = 1;

const evBotState = { entityId: 0, from: 'IDLE' as BotState, to: 'IDLE' as BotState, tier: 'REGULAR' as BotTier };
//#endregion

// ========================================= CLASS Bot ========================================== \\
//#region Class Bot
/**
 * One bot (brief S6.1).
 *
 * A bot is not a special case, and this file is where that stops being a slogan. It owns
 * the *same* three things the player owns — a `HitboxRig`, a `Health` and a
 * `WeaponSystem` — plus a real `PlayerController`. The only difference between a bot and
 * the human is where the `InputCommand` comes from: the player's arrives from
 * `core/Input`, and a bot's is written by its `BotBrain`.
 *
 * Everything falls out of that. Bots collide with the swept capsule, obey the same speed
 * table and the same 8.2 m/s bound, step up the same 0.35 m, make the same footstep
 * sounds through the same positional audio, and take and deal damage through the one door
 * in `DamageSystem` — so time-to-kill is symmetric by construction rather than by two
 * implementations agreeing. It also means the netcode seam is real (M10: `INetLink`):
 * a bot already *is* a remote command source.
 *
 * The recoil residual is the detail worth calling out. `WeaponSystem` hands back the
 * unrecovered part of each kick, and for the player that goes into the view angles. Here
 * it goes into the bot's aim, which is why a bot holding the trigger climbs off target and
 * has to fight its way back down — with exactly the numbers in the weapon def.
 */
export class Bot implements Combatant, PathClient {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly entityId: number;
  readonly displayName: string;
  readonly team: BotTeam;
  readonly health: Health;
  readonly rig = new HitboxRig(HUMANOID_RIG);
  readonly controller: PlayerController;
  readonly weapons: WeaponSystem;
  readonly blackboard = new BotBlackboard();
  readonly combat = new CombatBehaviour();
  readonly brain: BotBrain;
  readonly path = new Path();
  /**
   * What a renderer needs to know about this bot beyond its pose (M9).
   *
   * Until M9 `Bot` owned a `BotMesh` and called `beginDeath` / `flinch` / `endDeath` on it
   * directly — simulation state and render state in one object, which is exactly what S6.1
   * said to look for. The mesh is gone; this struct replaced it. The client watches the
   * serials, notices when one moves, and drives its own scene object.
   *
   * That is the same shape a replicated event arrives in at M10, which is the point: the
   * server bumps these counters and never knows anything is drawing.
   */
  readonly visual: BotVisualState = makeBotVisualState();
  /** Reused view of semantic animation inputs; rendering must not allocate per actor/frame. */
  private readonly animation_: {
    stance: StanceId;
    aiming: boolean;
    sprinting: boolean;
    reloading: boolean;
    reloadSeconds: number;
    firing: boolean;
    throwing: boolean;
    throwPhase: ThrowPhase;
    meleeing: boolean;
  } = {
    stance: 'STAND',
    aiming: false,
    sprinting: false,
    reloading: false,
    reloadSeconds: 0,
    firing: false,
    // A bot has no knife (`BotBrain` never presses the button), and its throw is only the arm
    // following a grenade that has already gone: see `noteThrow`.
    throwing: false,
    throwPhase: 'IDLE',
    meleeing: false,
  };
  /** A bot's grenades leave through `BotThrower` with no arm to hold them. See `RenderableActor`. */
  readonly heldEquipmentId = null;
  readonly rng: Rng;

  /** Seconds left of the arm going through a throw. Drawn, and nothing else: see `noteThrow`. */
  private throwSeconds = 0;

  /** Live-tunable: the debug panel can promote a bot mid-match. */
  tierName: BotTier;

  /** Seconds until this bot may respawn. Owned by `BotDirector`. */
  respawnTimer = 0;
  /** Seconds since the fall started, so the corpse is not recycled mid-animation. */
  deadTime = 0;

  // -- match statistics, for the acceptance measurements -------------------
  kills = 0;
  deaths = 0;
  shotsFired = 0;
  shotsHit = 0;
  damageDealt = 0;

  private readonly deps: BotDeps;
  private readonly cmd: MutableInputCommand = {
    seq: 0,
    tickIndex: 0,
    moveX: 0,
    moveZ: 0,
    yaw: 0,
    pitch: 0,
    buttons: 0,
    sampledAtMs: 0,
  };
  private readonly residual = { yaw: 0, pitch: 0 };

  /** Interpolation snapshots. Bots move in the sim and render between ticks. */
  private prevX = 0;
  private prevY = 0;
  private prevZ = 0;
  private prevYaw = 0;
  private prevScale = 1;
  private currX = 0;
  private currY = 0;
  private currZ = 0;
  private currYaw = 0;
  private currScale = 1;

  private seq = 0;
  private alive = true;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(spec: BotSpec, deps: BotDeps) {
    this.entityId = spec.entityId;
    this.displayName = spec.displayName;
    this.team = spec.team;
    this.tierName = spec.tier;
    this.deps = deps;

    this.rng = new Rng(spec.seed);
    this.health = new Health(deps.healthConfig);
    this.controller = new PlayerController(deps.movement, deps.world, deps.bus, spec.entityId);
    this.weapons = new WeaponSystem(
      deps.weaponDef,
      // A pistol in the second slot (S5b). A bot whose rifle runs dry in front of somebody
      // draws it instead of reloading in the open, which is where most of them died.
      cloneWeaponDef(PISTOL_DEFAULT),
      deps.world,
      deps.damage,
      deps.bus,
      deps.viewmodelConfig,
      deps.movement.walkSpeed,
      spec.entityId,
      'world',
    );
    // Separate stream from the player's and from every other bot's, so two bots firing at
    // the same target do not share a spread sequence.
    this.weapons.reseed(spec.seed ^ 0x5bf0_3d17);
    this.brain = new BotBrain(deps.brain);
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  // -- Combatant ------------------------------------------------------------

  get px(): number {
    return this.controller.sim.x;
  }
  get py(): number {
    return this.controller.sim.y;
  }
  get pz(): number {
    return this.controller.sim.z;
  }
  get yaw(): number {
    return this.controller.sim.yaw;
  }
  get vx(): number {
    return this.controller.sim.vx;
  }
  get vz(): number {
    return this.controller.sim.vz;
  }
  get eyeHeight(): number {
    return this.controller.sim.eyeHeight;
  }
  get aimHeight(): number {
    // The chest box of the layout it is actually wearing, so aiming and hitting agree.
    return this.rig.layout.aimY;
  }
  /**
   * Capsule height over stand height, 1 standing. What the snapshot carries as
   * `heightScale`: the procedural placeholder's squash, not the rig's (M13 C2).
   */
  get capsuleScale(): number {
    return this.currScale;
  }
  get quiet(): boolean {
    const stance = this.controller.sim.stance;
    return stance === 'CROUCH' || stance === 'SLIDE';
  }
  get participating(): boolean {
    return this.alive;
  }
  get glinting(): boolean {
    return this.weapons.glinting;
  }

  // -- PathClient -----------------------------------------------------------

  get pathClientId(): number {
    return this.entityId;
  }

  onPathReady(found: boolean): void {
    this.path.cursor = 0;
    if (!found) this.brain.onPathFailed();
  }

  /**
   * What open ground costs this bot's next route (S5c-C).
   *
   * A bot that is flanking, running to cover, pushing, taking an objective or walking to a
   * noise is going somewhere it expects to be shot at on the way, and those are the routes
   * worth paying for. Patrol is not: men who hugged the walls of an empty map with nobody
   * shooting at them would read as broken, not as careful.
   */
  get caution(): number {
    const state = this.state;
    const exposed =
      state === 'FLANK' ||
      state === 'SEEK_COVER' ||
      state === 'PUSH' ||
      state === 'OBJECTIVE' ||
      state === 'INVESTIGATE';
    return exposed ? ROUTE_CAUTION : 0;
  }

  /**
   * Ground the rest of the map walks through, avoided while flanking only (S5c-C).
   *
   * The point of a flank is to arrive from somewhere nobody is looking, and the busiest cells
   * of a map are exactly where everybody is looking. Everywhere else, walking the common route
   * is simply the fastest way there.
   */
  get avoidTraffic(): number {
    return this.state === 'FLANK' ? ROUTE_AVOID_TRAFFIC : 0;
  }

  // -- state the brain reads ------------------------------------------------

  get tier(): TierConfig {
    return this.deps.tiers[this.tierName];
  }

  /**
   * How this bot should fight with what it is carrying (M7).
   *
   * Derived rather than stored: `applyWeaponDef` can change the weapon under a live bot for
   * a controlled measurement, and a cached profile would then describe the previous gun.
   */
  get weaponProfile(): WeaponCombatProfile {
    return weaponProfileFor(this.weapons.definition.class);
  }

  /**
   * `RenderableActor.weaponId` — what to draw in this bot's hands (round 5, F4).
   *
   * Derived from the live `WeaponSystem` for the same reason `weaponProfile` above is: a bot
   * whose weapon was swapped under it by `applyWeaponDef` would otherwise be drawn holding
   * the one it used to have. Same expression, same object, one frame later.
   */
  get weaponId(): string | null {
    return this.weapons.definition.id;
  }

  /**
   * `RenderableActor.characterId` (M16, B6): null. A bot declares no body — the server writes
   * `NO_SKIN_INDEX` for it and every client deals one from its own deck, which is what the
   * whole roster got before a player could choose.
   */
  get characterId(): SkinId | null {
    return null;
  }

  /**
   * `RenderableActor.animation` for the client presentation layer.
   *
   * These facts already exist in the simulation; exposing the narrow read-only view keeps
   * the renderer from depending on `Bot`, and lets `RemoteActor` provide the same contract
   * from snapshots.  It is not animation state owned by the bot.
   */
  get animation(): ActorAnimationInput {
    const state = this.animation_;
    const sim = this.controller.sim;
    const weapon = this.weapons.weapon;
    state.stance = sim.stance;
    state.aiming = weapon.adsFraction > 0.5;
    state.sprinting = sim.sprintActive || sim.tacSprintActive;
    state.reloading = weapon.reloading;
    state.reloadSeconds = weapon.reloading ? weapon.reloadDuration : 0;
    state.firing = isDown(this.cmd.buttons, Btn.Fire);
    state.throwing = this.throwSeconds > 0;
    state.throwPhase = this.throwSeconds > THROW_FOLLOW_THROUGH ? 'THROWING' : 'IDLE';
    return state;
  }

  get state(): BotState {
    return this.brain.state;
  }

  get speed(): number {
    return this.controller.sim.speed;
  }

  get grounded(): boolean {
    return this.controller.sim.grounded;
  }

  /**
   * Whether the body would accept a slide right now (S5b).
   *
   * The controller's own gate — speed, the sprint hold, the ground, the 1.2 s cool-down — asked
   * before the brain presses rather than after. Pressing crouch on a tick the slide is refused
   * is not free: the bot crouches instead, and a bot that does that every other tick for the
   * last few metres crawls into cover rather than sliding into it.
   */
  get slideReady(): boolean {
    return canStartSlide(this.controller.sim, this.deps.movement);
  }

  /** True while the controller is running a slide (S5b). The tally counts the starts. */
  get sliding(): boolean {
    return this.controller.sim.slideActive;
  }

  /** Seconds the sprint button has been held on the ground. The slide window reads it (S5b). */
  get sprintHeldTime(): number {
    return this.controller.sim.sprintHeldTime;
  }

  /** The pistol is in the bot's hands rather than holstered (S5b). */
  get onSidearm(): boolean {
    return this.weapons.inventory.activeSlotIndex === SIDEARM_SLOT;
  }

  /** A swap is under way, so neither weapon is really in hand yet (S5b). */
  get swapping(): boolean {
    return this.weapons.inventory.swapping;
  }

  get primaryMag(): number {
    return this.weapons.inventory.at(PRIMARY_SLOT)?.mag ?? 0;
  }

  get primaryReserve(): number {
    return this.weapons.inventory.at(PRIMARY_SLOT)?.reserve ?? 0;
  }

  get sidearmMag(): number {
    return this.weapons.inventory.at(SIDEARM_SLOT)?.mag ?? 0;
  }

  get sidearmReserve(): number {
    return this.weapons.inventory.at(SIDEARM_SLOT)?.reserve ?? 0;
  }

  get magazine(): number {
    return this.weapons.weapon.mag;
  }

  get reserve(): number {
    return this.weapons.weapon.reserve;
  }

  get reloading(): boolean {
    return this.weapons.weapon.reloading;
  }

  get canFire(): boolean {
    return this.weapons.weapon.canFire;
  }

  get healthFraction(): number {
    return this.health.fraction;
  }

  /** The command this bot produced on the last tick. Read by the debug panel. */
  get lastCommand(): InputCommand {
    return this.cmd;
  }

  // -- lifecycle ------------------------------------------------------------

  spawn(x: number, y: number, z: number, yaw: number): void {
    // `DEAD -> IDLE` is the single door back into the machine (S6.2), so a respawn is
    // announced as the transition it is. Setting the brain's state silently would leave
    // the one legal edge out of DEAD decorative and invisible to the debug overlay.
    const previous = this.brain.state;

    this.alive = true;
    this.health.reset();
    this.controller.spawn(x, y, z, yaw);
    this.weapons.reset();
    this.blackboard.reset();
    this.blackboard.noiseCursor = this.deps.brain.perception.noise.currentSerial;
    this.combat.reset(yaw, 0);
    this.brain.reset();
    this.path.clear();
    this.respawnTimer = 0;
    this.deadTime = 0;
    this.visual.spawnSerial++;
    this.rig.setLayout(HUMANOID_RIG);
    this.rig.setTransform(x, y, z, yaw);
    this.prevX = x;
    this.prevY = y;
    this.prevZ = z;
    this.prevYaw = yaw;
    this.currX = x;
    this.currY = y;
    this.currZ = z;
    this.currYaw = yaw;
    this.prevScale = 1;
    this.currScale = 1;

    if (previous !== 'IDLE') this.noteStateChange(previous, 'IDLE');
  }

  /**
   * The bot died. `dx/dz` is the direction the killing round was travelling, which is what
   * gives the fall its direction (S6.8).
   */
  onKilled(dx: number, dz: number, respawnSeconds: number): void {
    if (!this.alive) return;
    this.alive = false;
    this.throwSeconds = 0;
    this.deaths++;
    this.respawnTimer = respawnSeconds;
    this.deadTime = 0;
    this.path.clear();
    this.deps.brain.cover.release(this.entityId);
    this.deps.brain.pathfinder.cancel(this);

    // The variant is derived from (entityId, deathSerial), not drawn from `this.rng`
    // (S4.14). The bot's stream feeds aim error and spread, and spending a value from it
    // on an animation nothing headless will play would make a replayed tick diverge from
    // the tick it is replaying. See `BotVisualState.deathVariant`.
    const v = this.visual;
    v.deathSerial++;
    v.deathDirX = dx;
    v.deathDirZ = dz;
    v.deathVariant = deathVariantFor(this.entityId, v.deathSerial, DEATH_VARIANTS);

    this.noteStateChange(this.brain.state, 'DEAD');
    this.brain.state = 'DEAD';
  }

  /** A non-fatal hit: flinch away from the impact and remember the direction (S6.8). */
  onHurt(fromX: number, fromZ: number, dx: number, dz: number, amount: number): void {
    this.blackboard.noteDamage(fromX, fromZ, this.px, this.pz, amount);
    // Being shot from somewhere you were not looking is a reason to look there.
    if (!this.blackboard.hasLos) {
      const distance = Math.hypot(fromX - this.px, fromZ - this.pz);
      const radius = clamp(0.12 * distance, 0.5, 4);
      this.blackboard.noteInvestigate(
        fromX + this.rng.spread() * radius,
        this.py + 1.2,
        fromZ + this.rng.spread() * radius,
      );
    }
    const v = this.visual;
    v.flinchSerial++;
    v.flinchDirX = dx;
    v.flinchDirZ = dz;
  }

  /**
   * `BotThrower` has just thrown a grenade for this bot, so its arm is seen throwing one.
   *
   * It is drawn and it changes nothing: the grenade left on the tick it was decided, and the bot
   * goes on moving and shooting as it did before there was an arm to see.
   */
  noteThrow(): void {
    this.throwSeconds = THROW_RELEASE_TIME + THROW_FOLLOW_THROUGH;
  }

  noteStateChange(from: BotState, to: BotState): void {
    evBotState.entityId = this.entityId;
    evBotState.from = from;
    evBotState.to = to;
    evBotState.tier = this.tierName;
    this.deps.bus.emit(EV.BotStateChanged, evBotState);
  }

  // -- per-tick -------------------------------------------------------------

  /** Snapshot the render pose and age everything that ages. Every tick, alive or not. */
  beginTick(): void {
    this.prevX = this.currX;
    this.prevY = this.currY;
    this.prevZ = this.currZ;
    this.prevYaw = this.currYaw;
    this.prevScale = this.currScale;

    this.health.step();
    if (this.throwSeconds > 0) this.throwSeconds = Math.max(0, this.throwSeconds - DT);

    if (!this.alive) {
      this.deadTime += DT;
      if (this.respawnTimer > 0) this.respawnTimer = Math.max(0, this.respawnTimer - DT);
      return;
    }
    this.blackboard.age((1 - FORGET_BELOW) / this.tier.memorySeconds, this.deps.perceptionConfig.noiseMemory);
  }

  /**
   * Produce this tick's command and advance the simulation with it.
   *
   * `frozen` is the pre-match countdown (post-M8). The brain still steers — the command it
   * writes is the command it wanted — and then the movement axes and every action bit are
   * stripped before the controller sees it. Doing it here rather than skipping `advance`
   * outright matters: the controller still runs, so gravity, the ground probe and the render
   * snapshots all keep ticking, and a bot standing on a ramp during the countdown does not
   * hang in the air. The look angles survive, so a frozen bot still tracks what it can see —
   * which is what makes the moment the round goes live read as a starting gun rather than a
   * room full of statues booting up.
   */
  advance(tick: number, nowMs: number, roster: readonly Bot[], frozen = false): void {
    if (!this.alive) return;

    const cmd = this.cmd;
    cmd.seq = this.seq++;
    cmd.tickIndex = tick;
    cmd.sampledAtMs = nowMs;
    this.brain.steer(this, cmd, roster);
    if (frozen) {
      cmd.moveX = 0;
      cmd.moveZ = 0;
      cmd.buttons = 0;
    }

    // A bot carries its weapon's weight exactly as a player does: an LMG bot is a slower bot.
    this.controller.weaponSpeedScale = heldMoveScale(this.weapons.definition, cmd.buttons);
    this.controller.step(cmd);
    const sim = this.controller.sim;
    this.weapons.step(cmd, sim);

    // The unrecovered half of each kick is a real aim change for a bot too (S6.4).
    if (this.weapons.takeViewResidual(this.residual)) {
      this.combat.applyRecoilResidual(this.residual.yaw, this.residual.pitch);
    }

    // The rig tracks the *simulation* pose on the tick the shot resolves, and wears the
    // layout of the pose the stance is drawn in, so cover actually covers.
    this.currScale = sim.capsuleHeight / Math.max(this.deps.movement.standHeight, 1e-3);
    this.rig.setLayout(rigLayoutFor(sim.stance, sim.vx, sim.vz, this.weapons.definition.class === 'PISTOL'));
    this.rig.setTransform(sim.x, sim.y, sim.z, sim.yaw);

    this.currX = sim.x;
    this.currY = sim.y;
    this.currZ = sim.z;
    this.currYaw = sim.yaw;
  }

  /** Interpolated facing, radians. Interpolated the short way round. */
  renderYaw(alpha: number): number {
    return this.prevYaw + angleDelta(this.prevYaw, this.currYaw) * alpha;
  }

  /** Interpolated stance compression, 1 standing. */
  renderScale(alpha: number): number {
    return this.prevScale + (this.currScale - this.prevScale) * alpha;
  }

  /** Interpolated render position, for debug labels and the minimap later. */
  renderX(alpha: number): number {
    return this.prevX + (this.currX - this.prevX) * alpha;
  }

  renderY(alpha: number): number {
    return this.prevY + (this.currY - this.prevY) * alpha;
  }

  renderZ(alpha: number): number {
    return this.prevZ + (this.currZ - this.prevZ) * alpha;
  }
  //#endregion
}
//#endregion
