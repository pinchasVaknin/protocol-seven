// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { BotState, BotTeam } from '../core/Vocabulary';
import { Btn, type MutableInputCommand } from '../core/InputCommand';
import { DT } from '../core/Loop';
import { clamp, clamp01, DEG2RAD } from '../core/MathUtil';
import type { NavGrid } from '../world/Navmesh';
import type { Bot } from './Bot';
import type { BotBlackboard } from './BotBlackboard';
import { coverNerve, pushNerve } from './ScoreNerve';
import { isFiringState, isLegalBotTransition, isTravellingState } from './BotStates';
import type { TierConfig } from './DifficultyTiers';
import type { CoverIndex, FiringQuery } from './Cover';
import {
  OBJECTIVE_IGNORE_BELOW,
  type ObjectiveProvider,
  type ObjectiveTarget,
} from './ObjectiveIntent';
import type { Perception } from './Perception';
import type { Pathfinder } from './Pathing';
import type { TacticalTally } from './TacticalTally';
import {
  ACTION_COVER,
  ACTION_FALL_BACK,
  ACTION_FLANK,
  ACTION_HOLD,
  ACTION_PUSH,
  bestAction,
  scoreActions,
  TACTICAL_ACTIONS,
  type TacticalAction,
  type TacticalInput,
} from './Tactics';
import type { SquadOrder } from './SquadCoordinator';
import { simCos, simSin } from '../core/SimMath';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export interface BrainDeps {
  readonly nav: NavGrid;
  readonly pathfinder: Pathfinder;
  readonly cover: CoverIndex;
  readonly perception: Perception;
  /** Sampled walkable cells used as patrol destinations. */
  readonly patrolCells: Int32Array;
  /**
   * What the mode wants this bot doing, or null in a mode with no objectives (M7).
   *
   * A getter rather than the provider itself: the director owns the reference and a mode is
   * built after the brain deps are, so reading it late is what keeps the two lifetimes apart.
   */
  readonly objectives: () => ObjectiveProvider | null;
  /** Objectives that belong to a streak rather than the mode — care packages (M7). */
  readonly streakObjectives: () => ObjectiveProvider | null;
  /** Match-wide multiplier on `pushAggression` (M7). One life makes bots cautious. */
  readonly pushScale: () => number;
  /** How far ahead a side is, -1 to 1; 0 where the score is not chased. See `ScoreNerve`. */
  readonly standing: (team: BotTeam) => number;
  /** The measuring instrument (S0 of the bot AI plan). Counts only; no decision reads it. */
  readonly tally: TacticalTally;
  /** True while nobody may move: the countdown and the hold between rounds. Read by the tally. */
  readonly frozen: () => boolean;
  /**
   * Living, participating team-mates of `bot` within `radius` in plan, humans included and the
   * bot itself not; 0 in Free-for-All (S3b). Reads team-mates only, never an enemy.
   */
  readonly alliesNear: (bot: Bot, radius: number) => number;
  /**
   * The squad order this bot has been given **and has heard**, or null (S7).
   *
   * Read-only: the brain obeys an order or ignores it, and the one thing it may do to one is
   * hand it back once the walk is over, through `releaseOrder`. Everything about the enemy in
   * it came from the bot that can see him (R6).
   */
  readonly orderFor: (entityId: number) => SquadOrder | null;
  /** Give the order back: the walk is finished, and the squad may plan another (S7). */
  readonly releaseOrder: (entityId: number) => void;
}

type GoalKind = 'NONE' | 'PATROL' | 'INVESTIGATE' | 'COVER' | 'FLANK' | 'PUSH' | 'OBJECTIVE';

/**
 * What the weapon-swap check at place 1 of the decision order answers (S5b).
 *
 * `DONE` spent the decision, `FIGHT` means carry on but skip the reload — the bot is holding a
 * pistol with rounds in it and a target in front of it — and `NONE` is "nothing to do here".
 */
type SwapChoice = 'DONE' | 'FIGHT' | 'NONE';
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Distance at which a waypoint counts as reached, metres. */
const WAYPOINT_RADIUS = 0.55;
const GOAL_RADIUS = 1.0;

/**
 * Depot's climbing rules (M8).
 *
 * `CLIMB_ARRIVED_RISE` is how far above the feet a waypoint may still be and count as
 * reached — a hair over `stepHeight`, so an ordinary kerb does not read as a climb.
 * `CLIMB_PRESS_RANGE` is how close in plan the bot has to be before it presses jump:
 * `Mantle.detectMantle` probes forward by `capsuleRadius + mantleReach` (1.3 m), so
 * pressing from further out is pressing at nothing, and the bot would jump its way across
 * the map.
 */
const CLIMB_ARRIVED_RISE = 0.4;
const CLIMB_PRESS_RANGE = 1.5;
/**
 * Sim ticks between jump presses while a climb is pending.
 *
 * A mantle is triggered on a *press* edge, so holding jump climbs once and then does
 * nothing. Re-pressing on a cadence is what lets a bot that arrived at a bad angle try
 * again a fifth of a second later instead of standing against the crate forever.
 */
const CLIMB_PRESS_PERIOD = 12;

/**
 * Reload when the magazine is down to this fraction of its size, with reserve to spare.
 *
 * A *fraction*, not a count (M7). It was 8 rounds flat, which was invisible while every bot
 * carried the 30-round carbine and became a hard lock the moment `BotArsenal` started dealing
 * shotguns: a full 6-round magazine is already under 8, so the bot believed it was low from
 * the instant it spawned, asked for RELOAD on every decision, and — because `IDLE -> RELOAD`
 * was not a legal edge — never left IDLE at all. Nine bots stood still for a whole match.
 *
 * At 0.28 the carbine reloads at 8 rounds exactly as it did in M3, so no measurement moves.
 */
const LOW_MAGAZINE_FRACTION = 0.28;

/** Stuck detector: less than this much progress over this long means replan. */
const STUCK_DISTANCE = 0.22;
const STUCK_WINDOW = 0.55;

/** Teammates closer than this get pushed apart, metres. */
const SEPARATION_RADIUS = 1.15;

/** How far ahead a strafe direction is validated against the navmesh, metres. */
const STRAFE_PROBE = 0.8;

/**
 * Seconds a committed flank is allowed to run before the bot reconsiders (M4).
 *
 * `decide` runs at 4 Hz and re-derives everything, and `tryFlank` is gated on the tier's
 * `flankChance` — so a bot already flanking dropped the plan on the *next* decision unless the
 * dice came up again. At Regular's 0.15 that is a mean commitment of about a third of a second,
 * which is why no flank on Foundry ever arrived anywhere and, in particular, why no bot ever
 * finished walking up a ramp: measured, bots set ten deck-level flank goals in 216 simulated
 * seconds and reached none of them.
 *
 * A plan re-rolled eight times before it completes is not a plan. Ammo and being badly hurt
 * still interrupt; a wobble in the tactical picture no longer does.
 */
const FLANK_COMMIT_SECONDS = 5.0;

/**
 * How close is "there" for a flank the squad ordered, in metres (S7).
 *
 * At the cell the order is finished and handed back: a bot that kept walking to the centre of a
 * cell it is standing in would spend the manoeuvre shuffling.
 */
const ORDER_ARRIVED = 1.2;

/**
 * Seconds a lost sighting is worth shooting at: normally, and while holding a man for a flanker.
 *
 * The job of a BASE is to keep somebody's head down, and a man who stops shooting at a doorway
 * 1.4 s after the last glimpse is not keeping anybody's head down for the six or seven seconds
 * the walk round takes (S7).
 */
const FRESH_LOSS_SECONDS = 1.4;
const BASE_LOSS_SECONDS = 4;
/** How sure a lost sighting still has to be to shoot at it. */
const FRESH_LOSS_CONFIDENCE = 0.35;

/**
 * The objective priority from which a badly hurt bot no longer breaks for cover (S3).
 *
 * A flag capture is 0.8 and gives way; a plant or a defuse is 0.9 and above and never does, because
 * a bomb that is not planted or defused right now decides the round.
 */
const SURVIVAL_YIELDS_AT = 0.9;

/** Largest per-action noise on the tactical scores (S4), before `decisionNoise`. */
const DECISION_NOISE = 0.35;
/** Decisions with a target in sight between two noise draws (S4). */
const NOISE_PERIOD = 4;
/** Damage this recent counts as being under fire, seconds (S4). */
const UNDER_FIRE_SECONDS = 1.5;

/** Team-mates this near count as backing for a capture, metres (S3b). */
const HOLD_RADIUS = 15;
/** An enemy last seen longer ago than this no longer holds a bot back, seconds. */
const HOLD_MEMORY = 3;
/** Decisions a bot may hold back from one capture before it goes anyway: 7 s at 4 Hz. */
const HOLD_MAX = 28;
/** Decisions after a timed-out hold before a new one may start: 10 s at 4 Hz. */
const HOLD_COOLDOWN = 40;

/** How far a bot will walk for a slot it can fight from, metres (S5). */
const FIRING_COVER_RANGE = 10;
/**
 * Decisions before a bot looks for firing cover again (S5).
 *
 * `selectFiring` is the most expensive call in a decision — a raycast per candidate and up to
 * three more for the lean-out — so a bot that took a slot does not shop for another for seven
 * seconds, and one that found nothing waits a second and a half rather than asking at 4 Hz.
 */
const COVER_COOLDOWN = 28;
const COVER_RETRY = 6;
/** Seconds a bot keeps a firing slot: while it is still walking to it, and once it is there. */
const FIRING_COMMIT_WALK = 4;
const FIRING_COMMIT_HELD = 8;

/**
 * Keeping the cover slot a bot is already walking to (S5c-B repair).
 *
 * `trySeekCover` runs on every decision a hurt bot with a target makes, and it chose from
 * scratch each time: two metres on and a different slot was nearest, so the bot dropped its
 * claim, took another and asked for a new route, four times a second the whole way there. The
 * cover S5c-B derives from the walls turned that from rare into normal.
 *
 * Keeping it outright is worse, and measured so: the re-choice was also how a bot got out of a
 * slot it could not reach, and holding on until the stuck timer fires makes a wedge out of a
 * detour. So the slot is kept only while the bot is **closing on it** — a few centimetres per
 * decision is enough — and dropped the moment it stops, which is sooner than the old churn
 * would have moved it anyway. Arrival ends the question: a bot at its slot is working it.
 */
const COVER_KEEP_SECONDS = 8;
const COVER_CLOSING_STEP = 0.05;

/**
 * How close a target has to be for a dry rifle to become a drawn pistol, metres (S5b).
 *
 * Further out than this and reloading is the better answer: the walk to cover and the reload
 * both finish before a target at 25 m has crossed the ground to punish either.
 */
const SIDEARM_DRAW_RANGE = 22;
/** Seconds out of sight before a bot reloads the pistol rather than keep holding it. */
const SIDEARM_RELOAD_AFTER = 1.5;
/** Seconds out of sight before a bot puts the rifle back in its hands. */
const SIDEARM_HOLSTER_AFTER = 0.8;

/**
 * The window a bot slides the last metres into cover in, metres from the final waypoint (S5b).
 *
 * The near edge is below where `updateSprint` gives sprinting up (3.5 m of path left), so in
 * practice the press lands between 3.5 and 4.8; the plan's 3.4 is the floor, not the trigger.
 */
const SLIDE_NEAR = 3.4;
const SLIDE_FAR = 4.8;
/**
 * The sprint hold, the speed floor and the cool-down are the controller's (`canStartSlide`),
 * asked through `bot.slideReady` rather than copied here.
 */

/**
 * How far above itself a bot looks for a flank route, metres (M4).
 *
 * On a map with a catwalk, "get around the side of them" and "get above them" are the same
 * manoeuvre, and a flank search that only ever samples the bot's own level can never find the
 * second one. Foundry's deck is 4 m up, so probing 4 m above finds it where it exists and
 * finds nothing where it does not.
 */
const HIGH_FLANK_PROBE = 4.0;
/** Chance a flank takes the high route when one exists. Not always: predictability is death. */
const HIGH_FLANK_CHANCE = 0.45;
/** A flank target has to be genuinely above the bot to count as the high route. */
const HIGH_FLANK_MIN_RISE = 1.5;

/**
 * The forward-stick band the sprint decision lives in (M13).
 *
 * Two numbers rather than one because `cmd.moveZ` is a steering *output*, not an intention.
 * `followPath` aims at the next waypoint, separation pushes sideways, and a bot rounding a
 * corner therefore has a forward component that wobbles by a tenth either side of whatever the
 * corner needs. Tested against a single threshold it dithered: measured over ten TDM matches on
 * FOUNDRY, one edge per travelling bot-second and a mean sprint 0.48 s long, and a bot
 * alternating 6.9 m/s and 4.6 m/s twice a second has not decided anything.
 *
 * The band is 0.17 wide because that is the whole of the problem it can reach. Classifying every
 * sprint ending in one baseline match by its cause: 39% were `moveZ`, 33% were arriving inside
 * the 3.5 m path-distance gate, 24% were the state leaving for ENGAGE or SUPPRESS, and the rest
 * were airborne or mid-climb. Of the `moveZ` ones, 28% sat in [0.55, 0.72) — a genuine wobble —
 * and 44% were at a *negative* `moveZ`, which is a bot walking backwards while it faces the
 * enemy and should not be sprinting at all. So the band covers 11% of all endings, and that is
 * what it buys: measured, 9% fewer edges and a mean sprint 9% longer, with the share of travel
 * spent at sprint speed unmoved. The other 89% are not dither, they are decisions.
 *
 * So entering a sprint still costs a genuinely forward stick, and keeping one only costs more
 * forward than sideways — which is what a human's hand actually does through a corner.
 *
 * `SPRINT_KEEP_MOVE_Z` must stay above `PlayerController`'s own `moveZ > 0.5` sprint gate. Below
 * it the brain would hold the button through a band where the controller refuses it, which is a
 * sprint that is latched rather than running — and, because `Btn.Ads` is suppressed while the
 * brain wants to sprint, one that costs the bot its aim for nothing.
 */
const SPRINT_ENTER_MOVE_Z = 0.72;
const SPRINT_KEEP_MOVE_Z = 0.55;

/** Module-level scratch: the wish direction from the path follower. Zero allocation. */
let pathWishX = 0;
let pathWishZ = 0;
/** How far above the bot's feet the current waypoint sits, metres (M8). */
let pathWishUp = 0;
/** Plan distance to the current waypoint, metres (M8). */
let pathWishDist = Infinity;
//#endregion

// ======================================= CLASS BotBrain ======================================= \\
//#region Class BotBrain
/**
 * The bot's decision layer (brief S6.2).
 *
 * `decide` picks the state, four times a second. `steer` turns whatever state that is
 * into one `InputCommand`, sixty times a second. Nothing else in the project produces bot
 * movement, and the command it writes is the same immutable record the player's input
 * sampler produces — which is what makes S6.1's symmetry structural rather than a claim:
 * a bot is a command source, so `PlayerController` cannot tell the difference and neither
 * can the netcode boundary.
 *
 * The split is deliberate and it is what S6.6 asks for. Deciding *what* to do is the
 * expensive part (cover scoring, path requests, target selection) and it runs at 4 Hz;
 * carrying it out is cheap and runs every tick, so a bot never stutters between decisions.
 *
 * Two things here exist purely so bots do not look broken, and both earn their place:
 * **stuck detection**, because a path that ends up against geometry has to be abandoned
 * rather than leaned into, and **strafe validation** against the navmesh, because a bot
 * that strafes off the pit lip is a bot the player stops taking seriously.
 */
export class BotBrain {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  state: BotState = 'IDLE';
  /** Seconds in the current state. */
  stateTime = 0;
  goal: GoalKind = 'NONE';
  /** What the mode last told this bot to do, for the objective-intent debug panel (M7). */
  objectiveId = '';
  objectiveLabel = '';
  objectiveAction = '';
  /** Priority of the job the mode offered at the last decision, 0 when none (S3; S6 reads it). */
  objectivePriority = 0;
  /** Action of the job offered at the last decision, or '' (S3b). Only 'capture' is held back. */
  objectiveAct = '';
  /** Whether the bot stood within the job's radius plus a metre at the last decision (S3b). */
  objectiveInside = false;
  /** Decisions in a row this bot has held back from a capture (S3b). */
  holdCount = 0;
  /** Decisions left before a new hold may start, after one timed out (S3b). */
  holdCooldown = 0;
  /** True while the bot is working a slot it chose because it can shoot from it (S5). */
  firingCover = false;
  /** Decisions left before the bot may look for firing cover again (S5). */
  coverCooldown = 0;
  goalX = 0;
  goalY = 0;
  goalZ = 0;
  goalCell = -1;
  coverSlot = -1;

  /** The tactical action the bot last carried out against a target in sight (S4). */
  action: TacticalAction = 'HOLD';
  /** Scale on the decision noise (S4). 1 in play; only tests change it. */
  decisionNoise = 1;

  /** Diagnostics (S7). */
  stuckEvents = 0;
  pathFailures = 0;
  replans = 0;
  /** M8: mantles this bot has completed, for the Depot verticality read-out. */
  climbsCompleted = 0;

  /**
   * The sprint decision's edges, and the two populations that make the count mean something
   * (M13). `travelTicks` is the ticks in which sprinting was even a question — travelling and
   * not mid-climb — so `sprintFlips` can be read as a rate rather than as a total that grows
   * with the match length, and `sprintTicks` says how much of that time was spent at speed.
   * `sprintStarts` is the rising half of `sprintFlips`, counted rather than halved, so the mean
   * length of one sprint is a measurement and not an estimate.
   */
  sprintFlips = 0;
  sprintStarts = 0;
  sprintTicks = 0;
  travelTicks = 0;

  /** Sim ticks spent at the foot of a climb waypoint. Zero when not climbing (M8). */
  private climbTicks = 0;
  private climbStartY = 0;
  /** The sprint Schmitt trigger's latch: which of the two `moveZ` thresholds applies now. */
  private sprinting = false;

  private readonly deps: BrainDeps;
  private strafeSide = 1;
  private strafeTimer = 0;
  private strafing = false;
  private peekTimer = 0;
  private peeking = false;
  private lookSweep = 0;
  private stuckTimer = 0;
  private stuckMarkX = 0;
  private stuckMarkZ = 0;
  private patrolCursor = 0;
  /** The squad order in force for this decision, read once at the top of `decide` (S7). */
  private order: SquadOrder | null = null;
  /** The slot whose peek side has already been taken, so a blocked lean stays flipped. */
  private peekSeededSlot = -1;
  /**
   * Nearest the bot has been to the cover slot it holds, so a stall is visible (S5c-B).
   *
   * Infinity until the first decision that keeps the slot, which is the first one that can
   * compare: the decision that took the slot has nothing to compare against.
   */
  private coverApproach = Infinity;
  /** What the tactical scores are computed from, refilled every decision with a target in sight (S4). */
  private readonly tacticalInput: TacticalInput = {
    range: 0,
    preferredRange: 0,
    minComfortRange: 0,
    push: 0,
    flankChance: 0,
    wound: 0,
    outnumbered: false,
    underFire: false,
    coverReady: false,
    holdsBase: false,
    onSidearm: false,
    current: 'HOLD',
    noise: new Float64Array(TACTICAL_ACTIONS.length),
  };
  /** What `selectFiring` is asked, refilled per call so asking allocates nothing (S5). */
  private readonly firingQuery: FiringQuery = {
    botId: 0,
    x: 0,
    y: 0,
    z: 0,
    tx: 0,
    ty: 0,
    tz: 0,
    maxRange: 0,
    preferredRange: 0,
  };
  private readonly scores = new Float64Array(TACTICAL_ACTIONS.length);
  private readonly tried = new Uint8Array(TACTICAL_ACTIONS.length);
  /** Decisions since the noise was last drawn, 0..3; it is redrawn when this is 0 (S4). */
  private noiseAge = 0;
  /** The slot the bot wants in its hands: 0 none, 1 the rifle, 2 the pistol (S5b). */
  private slotPress = 0;
  /** Whether crouch went out last tick, so the slide press is an edge and not a hold (S5b). */
  private crouchHeld = false;
  /** Whether the body was sliding last tick, so the tally counts starts and not ticks (S5b). */
  private slideWasActive = false;
  private wantsReloadPress = false;
  private pressedReload = false;
  /**
   * The steering wish this tick, in world XZ, accumulated by the four `add*Wish` helpers.
   *
   * On the instance rather than threaded through six signatures, for the reason
   * `CoverIndex.threatX` is: each helper already takes a bot and a tier, and a direction two
   * of them read and three of them add to is state the tick owns, not an argument. `steer`
   * zeroes it before anything reads it, so nothing survives a tick.
   */
  private wishX = 0;
  private wishZ = 0;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(deps: BrainDeps) {
    this.deps = deps;
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  reset(): void {
    this.state = 'IDLE';
    this.stateTime = 0;
    this.goal = 'NONE';
    this.objectivePriority = 0;
    this.objectiveAct = '';
    this.objectiveInside = false;
    this.holdCount = 0;
    this.holdCooldown = 0;
    this.action = 'HOLD';
    this.noiseAge = 0;
    this.firingCover = false;
    this.coverCooldown = 0;
    this.slotPress = 0;
    this.crouchHeld = false;
    this.slideWasActive = false;
    this.goalCell = -1;
    this.coverSlot = -1;
    this.coverApproach = Infinity;
    this.peekSeededSlot = -1;
    this.order = null;
    this.strafing = false;
    this.strafeTimer = 0;
    this.peeking = false;
    this.peekTimer = 0;
    this.lookSweep = 0;
    this.stuckTimer = 0;
    this.wantsReloadPress = false;
    this.pressedReload = false;
    this.climbTicks = 0;
    // Not a falling edge: `steer` returns early once the state is DEAD, so the sprint a bot
    // died holding is never counted as a release. Dying is not a change of mind.
    this.sprinting = false;
  }

  /**
   * Choose the state and the goal that goes with it. Called at ~4 Hz, staggered.
   *
   * Ordered by urgency: dying, then reloading, then what the blackboard believes. Every
   * change goes through `transition`, which is the only writer of `state`.
   */
  decide(bot: Bot): void {
    if (!bot.health.alive) {
      this.transition(bot, 'DEAD');
      return;
    }

    const bb = bot.blackboard;
    const tier = bot.tier;
    const seeing = bb.hasLos;
    const hurt = bot.healthFraction < tier.coverHealthFraction * coverNerve(this.deps.standing(bot.team));
    this.deps.tally.noteDecision(this.state, seeing, hurt);
    this.stepDecisionCounters();

    this.order = this.deps.orderFor(bot.entityId);

    const swap = this.tryWeaponSwap(bot, seeing);
    if (swap === 'DONE') return;
    if (swap !== 'FIGHT' && this.tryReload(bot, seeing)) return;
    if (this.holdsFiringCover(bot)) return;
    if (this.tryFlankOrder(bot, hurt, seeing)) return;

    const hasTarget = bb.hasKnownTarget;

    // A flank already under way is a commitment, not a suggestion. Ammo and a bad wound above
    // still take priority; the tactical picture merely changing no longer does.
    if (this.isFlankCommitted(bot, hurt)) return;

    if (this.tryYieldObjective(bot, hurt, seeing, hasTarget)) return;
    if (this.tryHoldBack(bot, tier, seeing, hurt)) return;

    /**
     * The mode's job (M7), asked **before** the target block rather than after it.
     *
     * After it was wrong and the symptom was precise: `hasTarget && !seeing` falls into
     * SUPPRESS and returns, so a defender that had merely *heard* somebody never reached the
     * objective check and never went for the bomb — five S&D rounds in a row ended in a
     * detonation with zero defuses attempted. Contact is passed in, and the priority gate
     * inside decides: a defuse at 0.95 outranks the firefight, a "go stand on the flag we
     * already hold" at 0.35 does not.
     */
    if (this.tryObjective(bot, hasTarget)) return;

    if (hasTarget && this.decideAgainstTarget(bot, tier, seeing, hurt)) return;
    if (this.tryInvestigate(bot)) return;

    this.pickPatrolGoal(bot);
    this.transition(bot, 'PATROL');
  }

  /** Ask for a path when the goal has moved, the path has run out, or the bot is stuck. */
  requestPath(bot: Bot): void {
    if (!bot.health.alive) return;
    const nav = this.deps.nav;

    if (this.goal === 'NONE') {
      if (bot.path.count > 0) bot.path.clear();
      return;
    }

    const goalCell = nav.nearestCell(this.goalX, this.goalY, this.goalZ);
    if (goalCell < 0) {
      this.goal = 'NONE';
      this.pathFailures++;
      return;
    }
    this.goalCell = goalCell;

    const needsPath = bot.path.count === 0 || bot.path.goalIndex !== goalCell || bot.path.complete;
    if (!needsPath) return;

    const startCell = nav.nearestCell(bot.px, bot.py, bot.pz);
    if (startCell < 0) {
      this.pathFailures++;
      return;
    }
    // Standing in the goal's own cell is arriving, and there is no route to ask for. The one a
    // search would hand back is this cell, retired on the next tick and asked for again at
    // every decision for as long as the goal was held. A patrol keeps its goal and rotates it.
    if (startCell === goalCell) {
      this.deps.pathfinder.cancel(bot);
      bot.path.clear();
      if (this.goal !== 'PATROL') this.setGoalNone();
      return;
    }
    this.replans++;
    this.deps.pathfinder.request(bot, startCell, goalCell);
  }

  /**
   * Turn the current state into one command. Every tick.
   *
   * `cmd` is the bot's own reusable record; the fields written here are exactly the ones
   * `Input.sample` writes for the player, and nothing else is touched.
   *
   * The order the six steps run in is the behaviour: the look decides `cmd.yaw`, the strafe
   * and the cover walk are added to the wish in world space, and only then is the wish
   * resolved against that yaw — so a bot sidesteps relative to where it is now looking.
   */
  steer(bot: Bot, cmd: MutableInputCommand, roster: readonly Bot[]): void {
    this.stateTime += DT;
    this.deps.tally.noteTick(this.state, bot.path.active);
    const tier = bot.tier;
    const bb = bot.blackboard;
    const combat = bot.combat;

    cmd.moveX = 0;
    cmd.moveZ = 0;
    cmd.buttons = 0;

    if (this.state === 'DEAD') {
      cmd.yaw = combat.aimYaw;
      cmd.pitch = combat.aimPitch;
      return;
    }

    this.armFreshContact(bot);

    this.updateStuck(bot);

    // ---- where to look ---------------------------------------------------
    this.wishX = 0;
    this.wishZ = 0;
    const hasPath = bot.path.active;
    if (hasPath) {
      // `followPath` leaves the wish direction in the module scratch, zeroed if it ran out.
      this.followPath(bot);
      this.wishX = pathWishX;
      this.wishZ = pathWishZ;
    }
    const climbing = this.updateClimbTicks(bot, hasPath);
    this.aimForState(bot, tier, climbing, hasPath);

    cmd.yaw = combat.aimYaw;
    cmd.pitch = combat.aimPitch;

    // ---- combat movement --------------------------------------------------
    this.addStrafeWish(bot, tier);

    // ---- cover behaviour --------------------------------------------------
    let crouch = this.addCoverWish(bot, tier, hasPath);
    if (this.state === 'RELOAD' && !bb.hasLos) crouch = true;

    // ---- separation -------------------------------------------------------
    this.addSeparationWish(bot, roster);

    // ---- world direction into a command ----------------------------------
    this.writeMoveFromWish(cmd);

    // ---- buttons ----------------------------------------------------------
    let buttons = 0;
    if (crouch) buttons |= Btn.Crouch;

    /**
     * The mantle press (M8).
     *
     * Pressed on a cadence rather than held, because `PlayerController` triggers a mantle on
     * the jump *press* edge — a held button climbs once and then does nothing at all, which
     * is precisely how a bot ends up jogging into a container for the rest of the match. The
     * bot keeps walking into the ledge between presses, so each attempt starts from a
     * slightly different approach and a bad angle corrects itself.
     */
    if (climbing && bot.grounded && this.climbTicks % CLIMB_PRESS_PERIOD === 1) {
      buttons |= Btn.Jump;
    }

    const sprinting = this.updateSprint(bot, cmd, climbing, crouch);
    if (sprinting) buttons |= Btn.Sprint;
    buttons |= this.takeSlidePress(bot, crouch, climbing);

    this.updateTrigger(bot, tier);
    if (combat.wantsFire) buttons |= Btn.Fire;
    if (combat.wantsAds && !sprinting) buttons |= Btn.Ads;

    // A slot press and a reload press never share a tick: the swap cancels a running reload by
    // itself, and pressing both leaves the tie to the weapon system to break.
    const slot = this.takeSlotPress();
    if (slot !== 0) buttons |= slot;
    else if (this.takeReloadPress(bot)) buttons |= Btn.Reload;

    cmd.buttons = buttons;
    this.crouchHeld = (buttons & Btn.Crouch) !== 0;
  }

  onPathFailed(): void {
    this.pathFailures++;
    if (this.goal !== 'PATROL') this.setGoalNone();
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /** Give every fresh contact one deliberately inaccurate opening burst (S2). */
  private armFreshContact(bot: Bot): void {
    const bb = bot.blackboard;
    if (!bb.freshContact) return;
    if (!isFiringState(this.state) && this.state !== 'SEEK_COVER') return;
    bot.combat.onContact(bot.tier, bot.rng);
    bb.freshContact = false;
  }

  /**
   * The ammo decision, which outranks everything except dying.
   *
   * Two doors to RELOAD: a reload already running owns the bot until it finishes, and a
   * magazine that is dry — or low with a moment to spare — asks for one. A bot that can be
   * seen tries to get behind something first and only reloads in the open if there is
   * nowhere to go.
   */
  /**
   * The weapon in the bot's hands, at place 1 of the decision order (S5b).
   *
   * A rifle that runs dry in front of somebody is the single most common way a bot died: it
   * walked to cover or reloaded in the open while being shot at. Now it draws the pistol, fights
   * with it, reloads it out of sight, and goes back to the rifle when the fight lets it.
   *
   * Nothing happens mid-swap, or while a killstreak weapon is in the hands — that one is the
   * streak, not a loadout slot.
   */
  private tryWeaponSwap(bot: Bot, seeing: boolean): SwapChoice {
    if (bot.swapping || bot.weapons.streakWeaponHeld) return 'NONE';
    return bot.onSidearm ? this.swapFromSidearm(bot, seeing) : this.drawSidearm(bot, seeing);
  }

  /** Rifle in hand: dry, in a close fight, with a loaded pistol to draw. */
  private drawSidearm(bot: Bot, seeing: boolean): SwapChoice {
    const close = seeing && bot.blackboard.lastKnownRange <= SIDEARM_DRAW_RANGE;
    if (bot.primaryMag > 0 || !close || bot.sidearmMag <= 0) return 'NONE';
    this.slotPress = 2;
    return 'DONE';
  }

  /**
   * Pistol in hand: fight with it, reload it out of sight, or put the rifle back.
   *
   * The order is the point. Rounds and a target mean keep shooting, which is why this returns
   * `FIGHT` rather than `NONE`: the reload check below would otherwise send a bot with a
   * half-empty pistol to cover in the middle of a gunfight it is winning.
   */
  private swapFromSidearm(bot: Bot, seeing: boolean): SwapChoice {
    const bb = bot.blackboard;
    if (bot.sidearmMag > 0 && seeing) return 'FIGHT';
    const unseen = !seeing ? bb.sinceLos : 0;
    // The active definition is the pistol's here, so this is the pistol's own magazine size.
    const half = bot.weapons.definition.magSize * 0.5;
    if (!bot.reloading && unseen > SIDEARM_RELOAD_AFTER && bot.sidearmMag < half && bot.sidearmReserve > 0) {
      this.wantsReloadPress = true;
      this.transition(bot, 'RELOAD');
      return 'DONE';
    }
    const done = bot.sidearmMag <= 0 || unseen > SIDEARM_HOLSTER_AFTER;
    if (bot.reloading || !done || bot.primaryMag + bot.primaryReserve <= 0) return 'NONE';
    this.slotPress = 1;
    return 'DONE';
  }

  private tryReload(bot: Bot, seeing: boolean): boolean {
    // A reload in progress owns the bot until it finishes.
    if (bot.reloading) {
      this.transition(bot, 'RELOAD');
      return true;
    }

    const dry = bot.magazine <= 0;
    const lowThreshold = Math.max(1, Math.floor(bot.weapons.definition.magSize * LOW_MAGAZINE_FRACTION));
    const low = bot.magazine <= lowThreshold && bot.reserve > 0;
    if (!((dry || (low && !seeing)) && bot.reserve > 0)) return false;

    if (seeing && this.trySeekCover(bot)) return true;
    this.wantsReloadPress = true;
    this.transition(bot, 'RELOAD');
    return true;
  }

  /**
   * A badly hurt bot that can see who hurt it leaves a job worth less than a bomb for cover (S3).
   *
   * The priority is the previous decision's, a quarter of a second old, on purpose: asking the mode
   * again would call `assign` twice in one decision. No cover in range and the bot carries on.
   */
  private tryYieldObjective(bot: Bot, hurt: boolean, seeing: boolean, hasTarget: boolean): boolean {
    const priority = this.objectivePriority;
    if (!hurt || !seeing || !hasTarget || priority <= 0 || priority >= SURVIVAL_YIELDS_AT) return false;
    return this.trySeekCover(bot);
  }

  /** Counters that tick once per decision, stepped before any early return can freeze them. */
  private stepDecisionCounters(): void {
    if (this.holdCooldown > 0) this.holdCooldown--;
    if (this.coverCooldown > 0) this.coverCooldown--;
  }

  /**
   * A bot working a slot it can shoot from stays in it (S5).
   *
   * Without this the scores are re-rolled four times a second and a bot that has just reached
   * cover walks straight back out of it. Four seconds while it is still on its way, eight once
   * it is there, and it leaves early for the three things that make the slot worthless: no
   * target left, nothing to shoot, and a threat that has come round the side of the cover.
   *
   * A job at `SURVIVAL_YIELDS_AT` or above outranks the commitment — a bomb does not wait eight
   * seconds. The priority is the previous decision's, as everywhere else.
   */
  private holdsFiringCover(bot: Bot): boolean {
    if (this.state !== 'SEEK_COVER' || !this.firingCover) return false;
    if (this.objectivePriority >= SURVIVAL_YIELDS_AT) return false;
    const bb = bot.blackboard;
    if (!bb.hasKnownTarget || bot.magazine <= 0) return false;
    if (this.stateTime >= (bot.path.active ? FIRING_COMMIT_WALK : FIRING_COMMIT_HELD)) return false;
    return this.deps.cover.protects(
      this.coverSlot,
      bb.lastKnownX,
      bb.lastKnownY,
      bb.lastKnownZ,
      this.deps.perception,
    );
  }

  /**
   * Take a slot that can be fought from, as the COVER action (S5).
   *
   * The difference from `trySeekCover`, which hides, is `selectFiring`: a lean-out that can see
   * the threat, six metres of distance, and a slot near where the weapon wants to fight. Found
   * or not, a wait follows, because the search is the costly part of the decision.
   */
  private tryFiringCover(bot: Bot): boolean {
    if (!isLegalBotTransition(this.state, 'SEEK_COVER')) return false;
    const bb = bot.blackboard;
    if (!bb.hasKnownTarget) return false;
    const query = this.firingQuery;
    query.botId = bot.entityId;
    query.x = bot.px;
    query.y = bot.py;
    query.z = bot.pz;
    query.tx = bb.lastKnownX;
    query.ty = bb.lastKnownY;
    query.tz = bb.lastKnownZ;
    query.maxRange = FIRING_COVER_RANGE;
    query.preferredRange = bot.weaponProfile.preferredRange;
    const slot = this.deps.cover.selectFiring(query, this.deps.perception);
    const point = slot < 0 ? undefined : this.deps.cover.slots[slot];
    if (point === undefined) {
      this.coverCooldown = COVER_RETRY;
      return false;
    }
    this.deps.cover.claim(slot, bot.entityId);
    this.coverSlot = slot;
    this.setGoal('COVER', point.x, point.y, point.z);
    this.transition(bot, 'SEEK_COVER');
    this.firingCover = true;
    this.coverCooldown = COVER_COOLDOWN;
    return true;
  }

  /**
   * Outnumbered on the way to a capture: fight from where it is instead of walking on (S3b).
   *
   * Uses the previous decision's job, as `tryYieldObjective` does. A hold is a decision the bot
   * really spent somewhere else, so the count, the tally and the budget move only after
   * `decideAgainstTarget` has decided something: when it decides nothing there is no hold, the
   * objective runs as before, and nothing is counted or spent.
   *
   * A hold lasts at most `HOLD_MAX` decisions; then the bot goes anyway, and `HOLD_COOLDOWN`
   * decisions pass before it may hold again. A situation that stops asking for a hold takes the
   * count with it, so one episode never spends the next one's budget.
   */
  private tryHoldBack(bot: Bot, tier: TierConfig, seeing: boolean, hurt: boolean): boolean {
    if (!this.shouldHoldBack(bot)) {
      this.holdCount = 0;
      return false;
    }
    if (this.holdCount >= HOLD_MAX) {
      this.holdCount = 0;
      this.holdCooldown = HOLD_COOLDOWN;
      this.deps.tally.noteHoldTimeout();
      return false;
    }
    if (!this.decideAgainstTarget(bot, tier, seeing, hurt)) return false;
    this.holdCount++;
    if (this.holdCount === 1) this.deps.tally.noteHold();
    return true;
  }

  /**
   * More enemies in view than the bot plus its team-mates within `HOLD_RADIUS`, on the way to a
   * capture it is not yet standing on (S3b). Plant, defuse, the bomb and dog tags never hold.
   *
   * The situation and nothing else: whether a hold happened, and what it costs, is `tryHoldBack`'s.
   */
  private shouldHoldBack(bot: Bot): boolean {
    const bb = bot.blackboard;
    if (!bb.hasKnownTarget || bb.sinceLos >= HOLD_MEMORY) return false;
    if (this.objectiveAct !== 'capture' || this.objectiveInside || this.holdCooldown !== 0) return false;
    // A capture at `SURVIVAL_YIELDS_AT` and above is a flag being flipped right now: Domination
    // contests a zone at 0.95, which means both teams are standing in it, so a team-mate is
    // already fighting there and holding back would leave him outnumbered rather than keep the
    // bot out of a losing fight. One threshold with S3: below it a bot may look after itself,
    // at it and above it the job decides the round and the bot goes.
    if (this.objectivePriority >= SURVIVAL_YIELDS_AT) return false;
    const foes = Math.max(1, bb.visibleEnemies);
    const friends = 1 + this.deps.alliesNear(bot, HOLD_RADIUS);
    return foes > friends;
  }

  /**
   * Walk to the cell the squad picked, if it picked one and the bot can spare the time (S7).
   *
   * It sits above the bot's own flank commitment on purpose: an order outranks a manoeuvre the
   * bot started by itself, which is the whole difference between a squad and five men who each
   * had an idea. It sits below ammunition and the firing-cover commitment, because a man with
   * an empty magazine obeys nobody and a man already shooting from cover is doing the job.
   *
   * Three ways it declines. Badly hurt, or on a plant or a defuse (D3): survival and the round
   * outrank the plan. At the cell: the order is handed back and the bot fights from where it
   * stands, which is what it walked there for. And with the enemy already in view while the bot
   * is still wandering, it enters contact first, because walking across a man you can see to
   * reach a corner is the one thing that looks worse than not flanking at all.
   */
  private tryFlankOrder(bot: Bot, hurt: boolean, seeing: boolean): boolean {
    const order = this.order;
    if (order === null || order.role !== 'FLANK' || order.cell < 0 || hurt) return false;
    if (this.objectivePriority >= SURVIVAL_YIELDS_AT) return false;

    const nav = this.deps.nav;
    const cell = order.cell;
    const gap = Math.hypot(
      nav.pointX(cell) - bot.px,
      nav.pointZ(cell) - bot.pz,
    );
    if (gap <= ORDER_ARRIVED) {
      this.deps.releaseOrder(bot.entityId);
      this.deps.tally.noteSquadArrived(seeing);
      return false;
    }

    const wandering =
      this.state === 'IDLE' || this.state === 'PATROL' || this.state === 'INVESTIGATE';
    if (wandering) {
      if (seeing) return false;
      this.setGoalAtCell('INVESTIGATE', cell);
      this.transition(bot, 'INVESTIGATE');
      return true;
    }
    if (!isLegalBotTransition(this.state, 'FLANK')) return false;
    this.setGoalAtCell('FLANK', cell);
    this.transition(bot, 'FLANK');
    return true;
  }

  /** True while this bot is the one holding a man's attention for somebody else (S7). */
  private holdsBaseOrder(): boolean {
    const order = this.order;
    return order !== null && order.role === 'BASE';
  }

  /** A flank under way for less than `FLANK_COMMIT_SECONDS`, by a bot that is not badly hurt. */
  private isFlankCommitted(bot: Bot, hurt: boolean): boolean {
    return (
      this.state === 'FLANK' && bot.path.active && this.stateTime < FLANK_COMMIT_SECONDS && !hurt
    );
  }

  /**
   * Take the job the mode is offering, if it is worth taking (M7).
   *
   * The whole of "bots play the objective" is this method plus the priorities the mode
   * assigns. Three rules:
   *
   *  - A bot **in contact** only breaks off for a priority at or above
   *    `OBJECTIVE_IGNORE_BELOW`. That is what stops a defender abandoning a gunfight to stand
   *    on a flag it is already next to, and what lets a ticking bomb pull people off one.
   *  - A bot **already inside** the target's radius reports arrival every decision, which is
   *    how a plant or a defuse advances, and holds position rather than re-pathing on the spot.
   *  - Otherwise it paths there and the existing travel machinery does the rest. `OBJECTIVE`
   *    is a real state so the debug panel can say which flag each bot is walking to.
   */
  private tryObjective(bot: Bot, inContact: boolean): boolean {
    // Two providers: the mode's, and whatever streaks have put on the ground. Highest
    // priority wins, so a care package can outrank a flag the bot was idly holding.
    const modeProvider = this.deps.objectives();
    const streakProvider = this.deps.streakObjectives();
    const fromMode = modeProvider?.assign(bot) ?? null;
    const fromStreak = streakProvider?.assign(bot) ?? null;
    let provider = modeProvider;
    let target: ObjectiveTarget | null = fromMode;
    if (fromStreak !== null && (fromMode === null || fromStreak.priority > fromMode.priority)) {
      provider = streakProvider;
      target = fromStreak;
    }
    if (provider === null || target === null) {
      this.objectivePriority = 0;
      this.objectiveAct = '';
      this.objectiveInside = false;
      this.objectiveId = '';
      this.objectiveLabel = '';
      this.objectiveAction = '';
      return false;
    }

    this.objectivePriority = target.priority;
    this.objectiveAct = target.action;
    const reach = target.radius + 1;
    this.objectiveInside = Math.hypot(target.x - bot.px, target.z - bot.pz) <= reach;
    this.objectiveId = target.id;
    this.objectiveLabel = target.label;
    this.objectiveAction = target.action;

    if (inContact && target.priority < OBJECTIVE_IGNORE_BELOW) return false;

    const dx = target.x - bot.px;
    const dz = target.z - bot.pz;
    if (dx * dx + dz * dz <= target.radius * target.radius && Math.abs(target.y - bot.py) < 3) {
      // Standing on it. Tell the mode, and stop asking the pathfinder for a route to here.
      provider.onArrived(bot, target);
      this.setGoalNone();
      this.transition(bot, 'OBJECTIVE');
      return true;
    }

    const cell = this.deps.nav.nearestCell(target.x, target.y, target.z);
    if (cell < 0) return false;
    this.setGoalAtCell('OBJECTIVE', cell);
    this.transition(bot, 'OBJECTIVE');
    return true;
  }

  /** What to do about a target, seen or merely believed in. True when it decided something. */
  private decideAgainstTarget(bot: Bot, tier: TierConfig, seeing: boolean, hurt: boolean): boolean {
    if (hurt && this.trySeekCover(bot)) return true;
    // States that do not shoot may not enter the tactical ones, so the first move out of them is
    // a contact, not a manoeuvre (S1).
    if (this.state === 'IDLE' || this.state === 'PATROL' || this.state === 'INVESTIGATE') {
      return this.enterContact(bot, seeing);
    }
    if (seeing) {
      this.decideVisibleTarget(bot, tier);
      return true;
    }
    return this.decideLostTarget(bot, tier);
  }

  /**
   * A target in sight: close, give ground, go around, or stand and shoot.
   *
   * Scored, not rolled (S4): every option is scored from the situation and tried best first; one
   * that cannot be carried out (no cell, no legal edge) is marked and the next is tried. HOLD ends
   * the search, which is why this always decides something and returns nothing: ENGAGE is the floor.
   */
  private decideVisibleTarget(bot: Bot, tier: TierConfig): void {
    this.stepDecisionNoise(bot);
    this.fillTacticalInput(bot, tier);
    scoreActions(this.tacticalInput, this.scores, this.decisionNoise);
    this.tried.fill(0);
    for (let attempt = 0; attempt < TACTICAL_ACTIONS.length; attempt++) {
      const pick = bestAction(this.scores, this.tried);
      if (pick < 0 || pick === ACTION_HOLD) break;
      if (this.tryTacticalAction(bot, pick)) {
        this.action = TACTICAL_ACTIONS[pick] ?? 'HOLD';
        return;
      }
      this.tried[pick] = 1;
    }
    this.action = 'HOLD';
    this.setGoalNone();
    this.transition(bot, 'ENGAGE');
  }

  /**
   * The per-bot noise on the scores (S4): five fresh values every fourth decision with a target in
   * sight, always all five and in action order, so the draw count never depends on the situation.
   */
  private stepDecisionNoise(bot: Bot): void {
    if (this.noiseAge === 0) {
      const noise = this.tacticalInput.noise;
      for (let i = 0; i < noise.length; i++) noise[i] = bot.rng.float() * DECISION_NOISE;
    }
    this.noiseAge = (this.noiseAge + 1) % NOISE_PERIOD;
  }

  /** The situation, as the scores read it (S4). */
  private fillTacticalInput(bot: Bot, tier: TierConfig): void {
    const bb = bot.blackboard;
    const profile = bot.weaponProfile;
    const input = this.tacticalInput;
    input.range = bb.lastKnownRange;
    // Where the bot wants to be standing is a property of the weapon, not of the tier
    // (M7). A shotgun or an SMG closes hard; a sniper or an LMG holds the distance it
    // already has and gives ground when a target gets inside its comfortable range.
    input.preferredRange = profile.preferredRange;
    input.minComfortRange = profile.minComfortRange;
    const nerve = pushNerve(this.deps.standing(bot.team));
    input.push = clamp01(tier.pushAggression * nerve * profile.pushScale * this.deps.pushScale());
    input.flankChance = tier.flankChance;
    input.wound = 1 - bot.healthFraction;
    input.outnumbered = bb.visibleEnemies >= 2;
    input.underFire = bb.sinceDamage < UNDER_FIRE_SECONDS;
    input.coverReady = this.coverCooldown === 0;
    input.onSidearm = bot.onSidearm;
    input.holdsBase = this.holdsBaseOrder();
    input.current = this.action;
  }

  /** Carry out one scored action; false when it could not be (S4). COVER arrives with S5. */
  private tryTacticalAction(bot: Bot, pick: number): boolean {
    switch (pick) {
      case ACTION_PUSH:
        return this.tryPush(bot);
      case ACTION_FALL_BACK:
        return this.tryFallBack(bot, bot.weaponProfile.preferredRange);
      case ACTION_FLANK:
        return this.tryFlank(bot);
      case ACTION_COVER:
        return this.tryFiringCover(bot);
      default:
        return false;
    }
  }

  /**
   * The first move of a bot that does not shoot, against a target it knows of (S1).
   *
   * Seen: fight. Lost a moment ago, by a bot that was already looking: shoot at the spot. Else walk
   * to where it was last seen, unless the bot is standing there, in which case there is nothing
   * to decide and the caller goes on to investigate or patrol.
   */
  private enterContact(bot: Bot, seeing: boolean): boolean {
    const bb = bot.blackboard;
    if (seeing) {
      this.setGoalNone();
      this.transition(bot, 'ENGAGE');
      return true;
    }
    if (this.state === 'INVESTIGATE' && this.isFreshLoss(bb)) {
      this.setGoalNone();
      this.transition(bot, 'SUPPRESS');
      return true;
    }
    if (Math.hypot(bb.lastKnownX - bot.px, bb.lastKnownZ - bot.pz) <= GOAL_RADIUS) return false;
    const cell = this.deps.nav.nearestCell(bb.lastKnownX, bb.lastKnownFeetY, bb.lastKnownZ);
    if (cell < 0) return false;
    this.setGoalAtCell('INVESTIGATE', cell);
    this.transition(bot, 'INVESTIGATE');
    return true;
  }

  /**
   * A target lost so recently, and so surely, that shooting at where it was is worth a beat.
   *
   * The window is the only thing a BASE order changes about shooting: four seconds instead of
   * 1.4, so the man holding the enemy keeps firing at the doorway long enough for the flank to
   * get round it. The code that decides to suppress is untouched (S7).
   */
  private isFreshLoss(bb: BotBlackboard): boolean {
    const seconds = this.holdsBaseOrder() ? BASE_LOSS_SECONDS : FRESH_LOSS_SECONDS;
    return bb.sinceLos < seconds && bb.confidence > FRESH_LOSS_CONFIDENCE;
  }

  /** Believed but not seen. Shoot at the last known position for a beat, then move. */
  private decideLostTarget(bot: Bot, tier: TierConfig): boolean {
    const bb = bot.blackboard;
    if (this.isFreshLoss(bb)) {
      this.setGoalNone();
      this.transition(bot, 'SUPPRESS');
      return true;
    }
    if (bot.rng.chance(tier.flankChance) && this.tryFlank(bot)) return true;
    return this.tryPush(bot);
  }

  /** Walk to a heard or half-seen position, unless the bot is already standing on it. */
  private tryInvestigate(bot: Bot): boolean {
    const bb = bot.blackboard;
    if (!bb.investigateValid) return false;

    const dist = Math.hypot(bb.investigateX - bot.px, bb.investigateZ - bot.pz);
    if (dist > GOAL_RADIUS) {
      this.setGoal('INVESTIGATE', bb.investigateX, bb.investigateY, bb.investigateZ);
      this.transition(bot, 'INVESTIGATE');
      return true;
    }
    // Arrived and found nothing. That is the point of hearing being imprecise.
    bb.investigateValid = false;
    return false;
  }

  // -- goal selection --------------------------------------------------------

  private trySeekCover(bot: Bot): boolean {
    if (!isLegalBotTransition(this.state, 'SEEK_COVER')) return false;
    const bb = bot.blackboard;
    if (!bb.hasKnownTarget) return false;
    if (this.keepsCover(bot)) return true;
    const slot = this.deps.cover.select(
      bot.entityId,
      bot.px,
      bot.py,
      bot.pz,
      bb.lastKnownX,
      bb.lastKnownY,
      bb.lastKnownZ,
      20,
      this.deps.perception,
    );
    if (slot < 0) return false;
    const point = this.deps.cover.slots[slot];
    if (point === undefined) return false;
    this.deps.cover.claim(slot, bot.entityId);
    this.coverSlot = slot;
    this.setGoal('COVER', point.x, point.y, point.z);
    // Every claim starts the approach afresh: a value left over from the slot before would
    // read as a bot that has already stopped closing, and churn would be back (S5c-B repair).
    this.coverApproach = Math.hypot(point.x - bot.px, point.z - bot.pz);
    this.transition(bot, 'SEEK_COVER');
    return true;
  }

  /**
   * The cover a bot already holds, kept while it is still getting there (S5c-B repair).
   *
   * Four ways to lose it: the state left SEEK_COVER, the threat came round to where the slot no
   * longer hides the bot, eight seconds went by, or the bot stopped closing on it. The last one
   * is the important one — it is what keeps a bot that cannot reach its slot from standing there
   * insisting, and it answers a decision sooner than the stuck detector would.
   */
  private keepsCover(bot: Bot): boolean {
    if (this.state !== 'SEEK_COVER' || this.goal !== 'COVER' || this.coverSlot < 0) return false;
    if (this.stateTime >= COVER_KEEP_SECONDS) return false;
    const gap = Math.hypot(this.goalX - bot.px, this.goalZ - bot.pz);
    if (gap > GOAL_RADIUS && gap > this.coverApproach - COVER_CLOSING_STEP) return false;
    const bb = bot.blackboard;
    if (
      !this.deps.cover.protects(this.coverSlot, bb.lastKnownX, bb.lastKnownY, bb.lastKnownZ, this.deps.perception)
    ) {
      return false;
    }
    this.coverApproach = Math.min(this.coverApproach, gap);
    return true;
  }

  private tryPush(bot: Bot): boolean {
    if (!isLegalBotTransition(this.state, 'PUSH')) return false;
    const bb = bot.blackboard;
    if (!bb.hasKnownTarget) return false;
    const cell = this.deps.nav.nearestCell(bb.lastKnownX, bb.lastKnownFeetY, bb.lastKnownZ);
    if (cell < 0) return false;
    this.setGoalAtCell('PUSH', cell);
    this.transition(bot, 'PUSH');
    return true;
  }

  /**
   * Give ground: path to a cell roughly opposite the target, out at the weapon's preferred
   * range (M7).
   *
   * The mirror of `tryPush`, and the reason a sniper caught in a doorway does something
   * other than lose. Bearings are swept the way the flank does, so a bot backed against a
   * wall with nowhere to retreat falls through and fights where it stands rather than
   * freezing against a failed path request.
   */
  private tryFallBack(bot: Bot, preferredRange: number): boolean {
    if (!isLegalBotTransition(this.state, 'PUSH')) return false;
    const bb = bot.blackboard;
    if (!bb.hasKnownTarget) return false;
    const nav = this.deps.nav;
    const awayX = bot.px - bb.lastKnownX;
    const awayZ = bot.pz - bb.lastKnownZ;
    const base = Math.atan2(awayZ, awayX);
    // Enough ground to be worth the walk, but not so much that the bot leaves the fight.
    const radius = clamp(preferredRange - bb.lastKnownRange, 4, 14);

    for (const sweep of [0, 30, -30, 60, -60]) {
      const angle = base + sweep * DEG2RAD;
      const x = bot.px + simCos(angle) * radius;
      const z = bot.pz + simSin(angle) * radius;
      const cell = nav.cellAtY(x, bot.py, z);
      if (cell < 0) continue;
      this.setGoalAtCell('PUSH', cell);
      this.transition(bot, 'PUSH');
      return true;
    }
    return false;
  }

  /**
   * A wide route to the target's side.
   *
   * Sampled rather than solved: four bearings around the target at flanking range, first
   * one the navmesh accepts wins. A flank that takes 2 ms to compute is not a flank.
   */
  private tryFlank(bot: Bot): boolean {
    if (!isLegalBotTransition(this.state, 'FLANK')) return false;
    const bb = bot.blackboard;
    if (!bb.hasKnownTarget) return false;
    const toBotX = bot.px - bb.lastKnownX;
    const toBotZ = bot.pz - bb.lastKnownZ;
    const base = Math.atan2(toBotZ, toBotX);
    const radius = clamp(bb.lastKnownRange * 0.7, 5, 13);
    const side = bot.rng.chance(0.5) ? 1 : -1;

    for (const sweep of [70, 100, 45, 130]) {
      const angle = base + side * sweep * DEG2RAD;
      const x = bb.lastKnownX + simCos(angle) * radius;
      const z = bb.lastKnownZ + simSin(angle) * radius;
      const cell = this.flankCellAt(bot, x, z);
      if (cell < 0) continue;
      this.setGoalAtCell('FLANK', cell);
      this.transition(bot, 'FLANK');
      return true;
    }
    return false;
  }

  /**
   * The cell a flank bearing lands on: the bot's own level, or the deck above it.
   *
   * The flank is around the target — and, on a map with a deck, sometimes *above* it.
   *
   * `cellAtY` at the bot's own height is the level route; probing `HIGH_FLANK_PROBE`
   * above finds the catwalk where there is one. Taking it less than half the time keeps
   * the manoeuvre from becoming a tell, and a bot that finds no deck simply flanks on the
   * flat as it always did.
   */
  private flankCellAt(bot: Bot, x: number, z: number): number {
    const nav = this.deps.nav;
    const level = nav.cellAtY(x, bot.py, z);
    const above = nav.cellAtY(x, bot.py + HIGH_FLANK_PROBE, z);
    const highRoute =
      above >= 0 &&
      above !== level &&
      nav.heightAt(above) > bot.py + HIGH_FLANK_MIN_RISE &&
      bot.rng.chance(HIGH_FLANK_CHANCE);
    return highRoute ? above : level;
  }

  private pickPatrolGoal(bot: Bot): void {
    if (this.goal === 'PATROL' && bot.path.active) return;
    const cells = this.deps.patrolCells;
    if (cells.length === 0) return;
    const nav = this.deps.nav;

    // Walk the sampled list from a per-bot offset and take the first point that is a
    // reasonable distance away, so patrols cross the map instead of shuffling in place.
    for (let attempt = 0; attempt < 8; attempt++) {
      this.patrolCursor = (this.patrolCursor + 1 + bot.rng.int(0, 7)) % cells.length;
      const cell = cells[this.patrolCursor] ?? -1;
      if (cell < 0) continue;
      const x = nav.pointX(cell);
      const z = nav.pointZ(cell);
      if (Math.hypot(x - bot.px, z - bot.pz) < 7) continue;
      this.setGoal('PATROL', x, nav.heightAt(cell), z);
      return;
    }
  }

  /**
   * Set the goal to a navmesh cell: its centre in plan, its own surface in height.
   *
   * Four of the five goal pickers end this way, and the raw position they were handed is
   * never the goal — a flag two metres inside a wall is a path request that fails.
   */
  private setGoalAtCell(kind: GoalKind, cell: number): void {
    const nav = this.deps.nav;
    this.setGoal(kind, nav.pointX(cell), nav.heightAt(cell), nav.pointZ(cell));
  }

  private setGoal(kind: GoalKind, x: number, y: number, z: number): void {
    this.goal = kind;
    this.goalX = x;
    this.goalY = y;
    this.goalZ = z;
  }

  private setGoalNone(): void {
    this.goal = 'NONE';
    this.goalCell = -1;
  }

  private transition(bot: Bot, next: BotState): void {
    if (this.state === next) return;
    if (!isLegalBotTransition(this.state, next)) {
      this.deps.tally.noteRejected();
      return;
    }
    if (this.state === 'SEEK_COVER' && next !== 'SEEK_COVER') {
      this.deps.cover.release(bot.entityId);
      this.coverSlot = -1;
      this.peeking = false;
      this.firingCover = false;
    }
    bot.noteStateChange(this.state, next);
    this.state = next;
    this.stateTime = 0;
  }

  // -- steering helpers ------------------------------------------------------

  /**
   * Abandon a path the bot is not making progress along.
   *
   * This is the difference between acceptance criterion 4 passing and failing. A bot
   * wedged on a corner has a perfectly good path and a wish direction pointing into a
   * wall; nothing in the follower notices, because from its point of view the waypoint is
   * still over there. Only wall-clock progress can tell.
   */
  private updateStuck(bot: Bot): void {
    if (!bot.path.active) {
      this.stuckTimer = 0;
      this.stuckMarkX = bot.px;
      this.stuckMarkZ = bot.pz;
      return;
    }
    this.stuckTimer += DT;
    if (this.stuckTimer < STUCK_WINDOW) return;
    const moved = Math.hypot(bot.px - this.stuckMarkX, bot.pz - this.stuckMarkZ);
    this.stuckTimer = 0;
    this.stuckMarkX = bot.px;
    this.stuckMarkZ = bot.pz;
    if (moved >= STUCK_DISTANCE) return;

    this.stuckEvents++;
    this.deps.tally.noteStuck(this.deps.frozen(), this.state);
    // Drop the path and rotate the goal: asking for the same route again would wedge
    // against the same corner. A patrol picks somewhere else; a tactical goal is retried
    // from scratch next evaluation.
    bot.path.clear();
    if (this.goal === 'PATROL') this.pickPatrolGoal(bot);
    else this.setGoalNone();
  }

  /** Advance the path cursor and write the wish direction. False when the path is done. */
  private followPath(bot: Bot): boolean {
    const path = bot.path;
    pathWishUp = 0;
    while (path.cursor < path.count) {
      const wx = path.x[path.cursor] ?? bot.px;
      const wz = path.z[path.cursor] ?? bot.pz;
      const dx = wx - bot.px;
      const dz = wz - bot.pz;
      const dist = Math.hypot(dx, dz);
      const last = path.cursor === path.count - 1;
      // A waypoint above the bot's feet is only *reached* when the bot is actually up
      // there. Without the height test the plan-distance check retires a mantle waypoint
      // the moment the bot walks into the wall below it, and the bot then trots off
      // toward the next one having never climbed anything.
      const rise = (path.y[path.cursor] ?? bot.py) - bot.py;
      const arrived = dist <= (last ? GOAL_RADIUS : WAYPOINT_RADIUS) && rise <= CLIMB_ARRIVED_RISE;
      if (arrived) {
        path.cursor++;
        continue;
      }
      pathWishX = dx / dist;
      pathWishZ = dz / dist;
      pathWishUp = rise;
      pathWishDist = dist;
      return true;
    }
    pathWishX = 0;
    pathWishZ = 0;
    pathWishDist = Infinity;
    return false;
  }

  /**
   * Is a mantle pending, and how long has this one been pending for (M8)?
   *
   * A mantle is pending when the waypoint is above the feet and within arm's reach.
   * `NavBake` only ever emits a climb link where the destination provably fits a standing
   * capsule, so what is left for the brain is the two things the bake cannot know: whether
   * the bot has actually arrived at the foot of the ledge, and whether it is *facing* it —
   * `Mantle.detectMantle` probes along `sim.yaw`, so a bot looking sideways at a container
   * will never find it.
   */
  private updateClimbTicks(bot: Bot, hasPath: boolean): boolean {
    const climbing = hasPath && pathWishUp > CLIMB_ARRIVED_RISE && pathWishDist <= CLIMB_PRESS_RANGE;
    if (climbing) {
      if (this.climbTicks === 0) this.climbStartY = bot.py;
      this.climbTicks++;
      return true;
    }
    // Count the climb where it lands, not where it was attempted: `climbsCompleted` is
    // the number the Depot verticality read-out reports, so it has to mean a bot that
    // actually got up there rather than one that pressed jump at a wall.
    if (this.climbTicks > 0 && bot.py - this.climbStartY > CLIMB_ARRIVED_RISE) this.climbsCompleted++;
    this.climbTicks = 0;
    return false;
  }

  /**
   * Where the bot looks this tick, in one ordered chain of six cases.
   *
   * The order is the priority: a climb takes the aim, then a firefight, then the last look
   * back from a cover run, then the way the bot is walking, then a noise, and a bot with
   * none of those scans slowly on the spot.
   */
  private aimForState(bot: Bot, tier: TierConfig, climbing: boolean, hasPath: boolean): void {
    const bb = bot.blackboard;
    const combat = bot.combat;
    if (climbing) {
      // Square up on the ledge. This takes the aim for the half-second the climb costs,
      // which is the trade: a bot cannot mantle and hold an angle at the same time, and
      // neither can a player.
      combat.lookToward(tier, Math.atan2(-pathWishX, -pathWishZ), 0);
    } else if (isFiringState(this.state) && bb.hasKnownTarget) {
      combat.updateAim(tier, bb, bot.px, bot.py + bot.eyeHeight, bot.pz, bot.rng);
    } else if (this.state === 'SEEK_COVER' && !hasPath && bb.hasKnownTarget) {
      combat.updateAim(tier, bb, bot.px, bot.py + bot.eyeHeight, bot.pz, bot.rng);
    } else if (isTravellingState(this.state) && (this.wishX !== 0 || this.wishZ !== 0)) {
      // Look where you are going, plus a slow sweep so a patrolling bot scans.
      this.lookSweep += DT;
      const sweep = this.state === 'PATROL' ? simSin(this.lookSweep * 0.7) * 26 * DEG2RAD : 0;
      combat.lookToward(tier, Math.atan2(-this.wishX, -this.wishZ) + sweep, 0);
    } else if (bb.investigateValid) {
      const dx = bb.investigateX - bot.px;
      const dz = bb.investigateZ - bot.pz;
      combat.lookToward(tier, Math.atan2(-dx, -dz), 0);
    } else {
      this.lookSweep += DT;
      combat.lookToward(tier, combat.aimYaw + simSin(this.lookSweep * 0.5) * 0.4 * DT, 0);
    }
  }

  /** Sidestep while shooting, and turn around rather than strafe off an edge. */
  private addStrafeWish(bot: Bot, tier: TierConfig): void {
    if (this.state !== 'ENGAGE' && this.state !== 'SUPPRESS') return;
    this.updateStrafe(bot, tier.strafeBias, tier.strafePeriod);
    if (!this.strafing) return;

    const yaw = bot.combat.aimYaw;
    const rx = simCos(yaw) * this.strafeSide;
    const rz = -simSin(yaw) * this.strafeSide;
    if (this.canStep(bot, rx, rz)) {
      this.wishX += rx;
      this.wishZ += rz;
    } else {
      this.strafeSide = -this.strafeSide;
    }
  }

  /**
   * Work the cover point the bot has arrived at. True when it should be crouching.
   *
   * Peeking steps out to the side the slot offers; between peeks the bot settles back onto
   * the point and drops behind it if the cover is low.
   */
  private addCoverWish(bot: Bot, tier: TierConfig, hasPath: boolean): boolean {
    if (this.state !== 'SEEK_COVER' || hasPath || this.coverSlot < 0) return false;
    const slot = this.deps.cover.slots[this.coverSlot];
    if (slot === undefined) return false;

    this.updatePeek(tier.peekRate, tier.peekDuration);
    if (this.peeking) {
      const px = this.deps.cover.peekOffsetX(this.coverSlot, this.strafeSide);
      const pz = this.deps.cover.peekOffsetZ(this.coverSlot, this.strafeSide);
      if (this.canStep(bot, px, pz)) {
        this.wishX += px;
        this.wishZ += pz;
      } else {
        this.strafeSide = -this.strafeSide;
      }
      return false;
    }

    // Settle back onto the cover point and drop behind it.
    const dx = slot.x - bot.px;
    const dz = slot.z - bot.pz;
    const len = Math.hypot(dx, dz);
    if (len > 0.28) {
      this.wishX += dx / len;
      this.wishZ += dz / len;
    }
    return slot.height === 'low';
  }

  /** Teammates closer than `SEPARATION_RADIUS` push each other apart. */
  private addSeparationWish(bot: Bot, roster: readonly Bot[]): void {
    for (const other of roster) {
      if (other === bot || !other.health.alive) continue;
      const dx = bot.px - other.px;
      const dz = bot.pz - other.pz;
      const d = Math.hypot(dx, dz);
      if (d >= SEPARATION_RADIUS || d < 1e-3) continue;
      const push = (SEPARATION_RADIUS - d) / SEPARATION_RADIUS;
      this.wishX += (dx / d) * push * 0.9;
      this.wishZ += (dz / d) * push * 0.9;
    }
  }

  /** Resolve the world-space wish against the bot's own facing into `moveX/moveZ`. */
  private writeMoveFromWish(cmd: MutableInputCommand): void {
    const len = Math.hypot(this.wishX, this.wishZ);
    if (len <= 1e-4) return;
    const inv = 1 / Math.max(len, 1);
    const nx = this.wishX * inv;
    const nz = this.wishZ * inv;
    const yaw = cmd.yaw;
    const fx = -simSin(yaw);
    const fz = -simCos(yaw);
    const rx = simCos(yaw);
    const rz = -simSin(yaw);
    // Inverse of PlayerController's wish basis, so `moveX/moveZ` mean what they mean
    // for a human holding the same direction.
    cmd.moveZ = nx * fx + nz * fz;
    cmd.moveX = nx * rx + nz * rz;
  }

  /**
   * Sprint only where a human would: running somewhere, facing that way, not shooting.
   * Never while climbing: an auto-vault fires on a sprint into a ledge and would take a
   * 0.8 m step the moment the bot wanted the 1.4 m one above it.
   *
   * The forward-stick test is the one condition with hysteresis, and it is the only one that
   * needed it: every other term here is a fact about the bot's situation that does not
   * flicker at a boundary, while `moveZ` is a continuous steering output sampled against a
   * line. See `SPRINT_ENTER_MOVE_Z`.
   *
   * The three counters are the measurement S7 reads, and they are taken here rather than at
   * the call site so that the populations and the edges can never disagree.
   */
  private updateSprint(bot: Bot, cmd: MutableInputCommand, climbing: boolean, crouch: boolean): boolean {
    const travelling = isTravellingState(this.state);
    const forwardEnough = cmd.moveZ > (this.sprinting ? SPRINT_KEEP_MOVE_Z : SPRINT_ENTER_MOVE_Z);
    const sprintWorthy =
      travelling &&
      !climbing &&
      !isFiringState(this.state) &&
      forwardEnough &&
      bot.grounded &&
      !crouch &&
      bot.path.remainingDistance(bot.px, bot.pz) > 3.5;
    if (travelling && !climbing) this.travelTicks++;
    if (sprintWorthy) this.sprintTicks++;
    if (sprintWorthy !== this.sprinting) {
      this.sprintFlips++;
      if (sprintWorthy) this.sprintStarts++;
    }
    this.sprinting = sprintWorthy;
    return sprintWorthy;
  }

  /** Hand the trigger what it needs: a range, and whether this state shoots at all. */
  private updateTrigger(bot: Bot, tier: TierConfig): void {
    const bb = bot.blackboard;
    const distance = bb.hasKnownTarget ? bb.lastKnownRange : Infinity;
    const shooting = isFiringState(this.state) || (this.state === 'SEEK_COVER' && this.peeking);
    bot.combat.updateTrigger(
      tier,
      bot.weaponProfile,
      bb,
      bot.rng,
      bot.magazine,
      bot.canFire,
      distance,
      shooting && bb.hasKnownTarget && (bb.hasLos || this.state === 'SUPPRESS'),
    );
  }

  /**
   * The slide into cover (S5b): crouch and sprint together, once, on the last few metres.
   *
   * `PlayerController` starts a slide on the crouch *press* while sprinting, so this is an edge
   * and never a hold — the same reason the mantle is pressed on a cadence. Everything else about
   * the slide is the controller's: `canStartSlide` has the speed floor and the 1.2 s cool-down,
   * and a press it refuses costs the bot nothing.
   *
   * It also counts the slides the body actually starts, which is the only honest place to count
   * them from: a press is a request, and the controller is what answers it.
   */
  private takeSlidePress(bot: Bot, crouch: boolean, climbing: boolean): number {
    if (bot.sliding && !this.slideWasActive) this.deps.tally.noteSlide();
    this.slideWasActive = bot.sliding;
    return this.wantsSlide(bot, crouch, climbing) ? Btn.Crouch | Btn.Sprint : 0;
  }

  /** On the last leg of a run to cover, at a sprint, with a reason to hurry. */
  private wantsSlide(bot: Bot, crouch: boolean, climbing: boolean): boolean {
    if (this.state !== 'SEEK_COVER' || crouch || this.crouchHeld || climbing) return false;
    if (!bot.slideReady) return false;
    const path = bot.path;
    if (!path.active || path.cursor !== path.count - 1) return false;
    const bb = bot.blackboard;
    if (bb.sinceDamage >= UNDER_FIRE_SECONDS && !bb.hasLos) return false;
    const gap = Math.hypot((path.x[path.cursor] ?? 0) - bot.px, (path.z[path.cursor] ?? 0) - bot.pz);
    return gap >= SLIDE_NEAR && gap <= SLIDE_FAR;
  }

  /** The swap press is an edge too: `Inventory.requestSwap` runs on the press, not the hold. */
  private takeSlotPress(): number {
    if (this.slotPress === 0) return 0;
    const button = this.slotPress === 2 ? Btn.Slot2 : Btn.Slot1;
    this.slotPress = 0;
    return button;
  }

  /** The reload press is an edge, so it is held for exactly one tick. */
  private takeReloadPress(bot: Bot): boolean {
    if (this.wantsReloadPress && !bot.reloading && !this.pressedReload) {
      this.pressedReload = true;
      return true;
    }
    if (bot.reloading || !this.wantsReloadPress) {
      this.wantsReloadPress = false;
      this.pressedReload = false;
    }
    return false;
  }

  private updateStrafe(bot: Bot, bias: number, period: number): void {
    this.strafeTimer -= DT;
    if (this.strafeTimer <= 0) {
      this.strafeTimer = period * bot.rng.range(0.7, 1.3);
      this.strafing = bot.rng.chance(bias);
      if (bot.rng.chance(0.5)) this.strafeSide = -this.strafeSide;
    }
  }

  /**
   * The peek cadence, and which way the lean starts.
   *
   * A peek begins on the side the slot was chosen for. `selectFiring` accepts a slot when
   * **one** of its two sides has a line to the threat, and until this repair the bot then
   * leaned whichever way it was strafing — so half the time it broke cover on the blind side,
   * saw nothing, and went back in. The side the index remembers is the side that had the line;
   * zero means it had none to give (cover looked over the top, or a slot `select` handed out
   * without asking), and then the strafe side stands as before.
   *
   * Once per slot, not once per peek: when the recorded side turns out to be a step into a wall
   * or off a catwalk, `addCoverWish` flips away from it, and seeding again every second would
   * walk the bot back into the same wall for as long as it held the slot. Measured — it cost
   * Domination a fifth more stuck bots before this line was here.
   */
  private updatePeek(rate: number, duration: number): void {
    this.peekTimer -= DT;
    if (this.peekTimer > 0) return;
    this.peeking = !this.peeking;
    this.peekTimer = this.peeking ? duration : 1 / Math.max(rate, 0.05);
    if (!this.peeking || this.peekSeededSlot === this.coverSlot) return;
    const found = this.deps.cover.peekSide(this.coverSlot);
    if (found === 0) return;
    this.peekSeededSlot = this.coverSlot;
    this.strafeSide = found;
  }

  /** Would a step of `STRAFE_PROBE` in this direction leave the navmesh? */
  private canStep(bot: Bot, dx: number, dz: number): boolean {
    const nav = this.deps.nav;
    const cell = nav.cellAtY(bot.px + dx * STRAFE_PROBE, bot.py, bot.pz + dz * STRAFE_PROBE);
    if (cell < 0) return false;
    // Refuse a step that is also a fall: the pit lip and a catwalk edge are both walkable
    // on one side and four metres of air on the other.
    return Math.abs(nav.heightAt(cell) - bot.py) < 0.5;
  }
  //#endregion
}
//#endregion
