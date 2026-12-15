/**
 * Everything that turns a pile of AI classes into a firefight.
 *
 * It owns the structures that are per-*match* rather than per-bot — the navmesh, the cover
 * index, the pathfinder, perception, the spawn selector, the scheduler — and it owns the
 * roster, which is bots *and* the player: they go in the same array because spawn safety
 * and perception have no business knowing which one is human.
 *
 * It is also the only subscriber that translates world events into AI input. Gunfire and
 * footsteps become entries in the noise field; damage becomes a flinch, a threat direction
 * and a reason to look somewhere; a kill becomes a fall in the direction the round was
 * travelling and a respawn timer. Nothing in `ai/` reaches out for any of that — it arrives.
 *
 * Entity ids start at `BOT_ID_BASE` so they can never collide with the player (0) or M2's
 * range dummies (1-6).
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { BotTeam, BotTier } from '../core/Vocabulary';
import type { DamageSystem } from '../combat/DamageSystem';
import { logger } from '../core/Log';
import { EV, type GameBus, type GameEvents } from '../core/Events';
import { DT } from '../core/Loop';
import { Rng } from '../core/Rng';
import type { HealthConfig } from '../player/Health';
import type { MovementConfig } from '../player/MovementConfig';
import type { ViewmodelConfig } from '../weapons/ViewmodelConfig';
import { cloneWeaponDef, requireWeapon, type WeaponDef } from '../weapons/WeaponDefs';
import type { CollisionWorld } from '../world/CollisionWorld';
import {
  bakeNavmesh,
  NAV_DEFAULT_LAYERS,
  samplePatrolCells,
  type NavBakeOptions,
  type NavGrid,
} from '../world/Navmesh';
import type { MapDef } from '../world/maps/types';
import { AiScheduler, type SchedulerConfig } from './AiScheduler';
import { Bot } from './Bot';
import { drawBotWeapon } from './BotArsenal';
import type { BrainDeps } from './BotBrain';
import type { Combatant } from './Combatant';
import { CoverIndex, derivedCapFor } from './Cover';
import type { ObjectiveProvider } from './ObjectiveIntent';
import { BOT_TIERS, type PerceptionConfig, type TierTable } from './DifficultyTiers';
import { Callouts } from './Callouts';
import { NoiseKind, Perception } from './Perception';
import { SquadCoordinator } from './SquadCoordinator';
import { bakedExposureFor, type BakedExposure } from './BakedExposure';
import { MapAnalysis } from './MapAnalysis';
import { Pathfinder } from './Pathing';
import { dealTiers, seatToVacate } from './RosterDeal';
import { hitsFrom, shotsFrom } from '../combat/ShotAccounting';
import { makeSpawnChoice, SpawnSelector, type SpawnChoice } from './SpawnSelector';
import { simCos } from '../core/SimMath';
import { TacticalTally, type TacticalSummary } from './TacticalTally';
import { Disposable } from '../core/Disposable';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/**
 * Whether somebody may come back, and a note when they do (M4).
 *
 * Implemented by `MatchFlow`. It is the one gate for bots and the player alike, so "no
 * respawns once the match is over" is a single rule rather than two that can drift — and it
 * is what stops a bot respawning behind the post-match summary screen.
 */
export interface RespawnPolicy {
  allowed(entityId: number): boolean;
  noted(entityId: number): void;
}

export interface BotDirectorDeps {
  readonly world: CollisionWorld;
  readonly mapDef: MapDef;
  readonly bus: GameBus;
  readonly damage: DamageSystem;
  readonly movement: MovementConfig;
  readonly healthConfig: HealthConfig;
  readonly viewmodelConfig: ViewmodelConfig;
  readonly tiers: TierTable;
  readonly perceptionConfig: PerceptionConfig;
  readonly scheduler: SchedulerConfig;
  /** The local player, so perception and spawn safety see it like anything else. */
  readonly player: Combatant;
  readonly seed: number;
  /**
   * A navmesh baked elsewhere, or undefined to bake one here (M11, S4.19).
   *
   * The bake is the expensive half of building a match — it is a flood fill over every cell of
   * the map — and S4.19 requires it to happen once at server boot rather than on the path a
   * player experiences as a seamless transition.
   *
   * A `NavGrid` is safe to share: every array on it is `readonly` and filled during the bake,
   * and the two things that search it — `Pathfinder` and `SpawnSelector` — allocate their own
   * per-instance scratch rather than writing back into the grid. The mutable half of the AI's
   * spatial state is the **cover reservations**, and `CoverIndex` is constructed per director
   * below, so two instances never contend for the same piece of cover.
   *
   * Undefined keeps M3's behaviour exactly, which is what the browser and the single-player
   * path still want: one match, one bake, nothing to cache it in.
   */
  readonly nav?: NavGrid;
  /**
   * Work the map out while the match runs (bot AI plan, S5c). Default true.
   *
   * The menu fight passes false: a backdrop must not pay for analysis nothing looks at.
   */
  readonly analyse?: boolean;
  /**
   * Exposure worked out ahead of time, in place of the analysis's first pass.
   *
   * Undefined takes the table's entry for this map, which is what every match wants. Null
   * takes none, so the pass is worked out live: that is how `scripts/bake-analysis.test.mjs`
   * produces the table in the first place, and how it checks it is still true.
   */
  readonly bakedExposure?: BakedExposure | null;
  /**
   * Issue every bot this weapon instead of drawing from its tier's pool. Harness only.
   *
   * Playtest round 5 B5 asks for a run *"with a roster forced to shotguns"*, and a statistic
   * about pellets measured on a roster that is one shotgun in eight is a statistic about
   * carbines. It changes no balance number: `drawBotWeapon` already returns any of these, and
   * this only removes the draw. Undefined everywhere but `--bot-weapon`.
   */
  readonly botWeaponId?: string;
}

export interface NavStats {
  cells: number;
  walkable: number;
  pruned: number;
  links: number;
  /** Columns carrying two walkable surfaces. Non-zero means the map is multi-level. */
  stacked: number;
  bakeMs: number;
  patrolPoints: number;
  coverPoints: number;
  coverRejected: number;
  spawnCandidates: number;
  /** M8. Surfaces per column this map baked. */
  layers: number;
  /** M8. Of `links`, how many need a mantle. The Depot verticality number. */
  climbLinks: number;
  /** M8. `walkable` as a fraction of the columns inside `navBounds`, 0..1. */
  coverage: number;
}

interface TierReport {
  bots: number;
  shotsFired: number;
  shotsHit: number;
  hitRate: number;
  kills: number;
  deaths: number;
}

export interface BotReport {
  bots: number;
  nav: NavStats;
  ai: {
    lastMs: number;
    p50Ms: number;
    p99Ms: number;
    worstMs: number;
    meanMs: number;
    samples: number;
  };
  astar: {
    worstNodesPerTick: number;
    deferred: number;
    budgetExhaustedTicks: number;
    completed: number;
    failed: number;
  };
  spawns: {
    selections: number;
    safe: number;
    hidden: number;
    leastBad: number;
    coneViolations: number;
    visibleViolations: number;
    minEnemyDistance: number;
  };
  perTier: Record<string, TierReport>;
  /** The same tally, split by side (playtest round 5, B4). A tier absent from a side is absent. */
  perTeamTier: Record<BotTeam, Record<string, TierReport>>;
  stuckEvents: number;
  pathFailures: number;
  /**
   * What the bots did, as raw counts (bot AI plan, S0). Counts only, never a ratio, so a harness
   * can sum matches and divide once. `freshContacts` and `firstBursts` are the two halves of
   * the first-burst rule's coverage.
   */
  tactics: TacticalSummary & { freshContacts: number; firstBursts: number };
  /**
   * How the roster moved, rather than how well it shot (M13).
   *
   * `sprintFlips` over `travelTicks` is the sprint decision's dither rate, which is the number
   * the Schmitt trigger in `BotBrain` exists to hold down; `sprintTicks` over `travelTicks` is
   * the share of travel spent at sprint speed, which is what says whether holding the dither
   * down cost the roster its pace or bought it some.
   */
  locomotion: {
    sprintFlips: number;
    sprintStarts: number;
    sprintTicks: number;
    travelTicks: number;
    climbs: number;
  };
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const log = logger('BotDirector');

export const BOT_ID_BASE = 100;

/**
 * How many bots one match may ever create, including mid-match replacements.
 *
 * Entity ids go on the wire as a byte and 255 is the `NO_ENTITY` sentinel, so ids must stay
 * under it. `BOT_ID_BASE + 150` is 250, which leaves the sentinel alone and is an order of
 * magnitude past what a real match reaches. `addOne` refuses past it rather than wrapping,
 * because a wrapped id is a body that inherits another's rig history and, on every client,
 * its mesh.
 */
const MAX_BOT_INDEX = 150;

/**
 * Seconds between dying and coming back. Comfortably longer than the fall animation.
 *
 * Exported from M10: a networked human respawns on the server, and it must be the *same*
 * number a bot uses or the two halves of the roster come back on different clocks. This is
 * S3's "config is shared and singular" applied to the one timer that used to be private
 * because only bots could die on a server.
 */
export const RESPAWN_SECONDS = 4.5;

/** Navmesh resolution, metres. S6.5 asks for ~0.5. */
const NAV_CELL = 0.5;

/** Spacing of sampled patrol destinations, metres. */
/**
 * Which tick of each 30 a team's squad coordinator runs on (S6).
 *
 * Two different ticks so the two teams never think in the same tick, and neither lands on a
 * tick where the analysis is doing its own work.
 */
const SQUAD_PERIOD = 30;
const SQUAD_TICK_A = 7;
const SQUAD_TICK_B = 22;

/**
 * Rays of map analysis per tick (S5c-A), and so one route search per tick, on a map small
 * enough to afford it.
 *
 * Counts, never milliseconds: the same work on a fast machine and a slow one.
 */
const ANALYSIS_BUDGET = 600;

/**
 * The most colliders a map can have and still be given the full `ANALYSIS_BUDGET`.
 *
 * Foundry has 110, Depot 134, Dunes 173, so all three keep exactly the rate they were tuned at
 * (600 rays cost 0.6-0.8 ms there, and the analysis is done 9-11 s into a match).
 */
const ANALYSIS_FULL_RATE_COLLIDERS = 175;

/** The least a huge map is held to, so the analysis still finishes inside a match. */
const ANALYSIS_BUDGET_FLOOR = 60;

/**
 * Rays of map analysis a tick may cast on a map with `colliders` colliders.
 *
 * Still a count, so a seeded match is reproducible and the analysis computes exactly what it
 * did before: only the tick it finishes on moves. What the count is *for* is a cost that
 * stays flat from one map to the next. A ray costs more on a denser map (about 1.2 us on
 * Foundry, 5 us on Crownstone's 2,472 colliders, so roughly the square root of the collider
 * count) and a large map also needs eight times as many of them (1.05 million against
 * 131,000), so at 600 a tick Crownstone's analysis cost 3.1 ms a tick for 25 s on a fast
 * machine, and 40-90 ms a tick on the free instance, against a 16.7 ms tick. The server
 * skipped 15-43 ticks every half second for a minute (production log, 2026-12-15 14:42).
 *
 * Scaling by the square root holds the cost near the 0.8 ms the small maps pay. The price is
 * time: Crownstone's analysis finishes in minutes rather than in 36 s, and the bots play as
 * they did before S5c until it does.
 */
export function analysisBudgetFor(colliders: number): number {
  if (colliders <= ANALYSIS_FULL_RATE_COLLIDERS) return ANALYSIS_BUDGET;
  const scaled = Math.round(ANALYSIS_BUDGET * Math.sqrt(ANALYSIS_FULL_RATE_COLLIDERS / colliders));
  return Math.max(ANALYSIS_BUDGET_FLOOR, scaled);
}

/**
 * Ticks before the analysis starts (S5c-A).
 *
 * Not politeness: the first call into the collision world's segment test is the one that pays
 * for compiling it, and 600 of them on tick 1 measured 6 ms on Foundry — against 0.9 ms for the
 * same tick with the analysis off, and 0.8 ms for the same 600 rays once the path is warm.
 * Perception warms it within half a second by itself.
 */
const ANALYSIS_WARMUP_TICKS = 30;

const PATROL_SPACING = 7;

/**
 * M8. How far a bot will deliberately step off, on a map that bakes climb links.
 *
 * 2.8 m is a container roof to the yard, which is the descent Depot's whole vertical
 * vocabulary needs. It is deliberately under Foundry's 4 m catwalk: that edge stays
 * unlinked, so the M4 rule that bots do not walk off the deck survives untouched.
 */
const NAV_DROP_HEIGHT = 2.8;

/**
 * The bake options a map is navmeshed with (M11, S4.19).
 *
 * Lifted out of `BotDirector`'s constructor so that the boot-time bake and any local bake
 * produce the **same graph**. A second copy of this option list is the kind of drift that
 * would present as bots pathing correctly in warmup and walking into walls in a live match,
 * with nothing in either code path looking wrong.
 */
export function navBakeOptionsFor(mapDef: MapDef, movement: MovementConfig): NavBakeOptions {
  return {
    cellSize: NAV_CELL,
    capsuleRadius: movement.capsuleRadius,
    standHeight: movement.standHeight,
    stepHeight: movement.stepHeight,
    // Ground snap is what a bot can walk down without it reading as a fall.
    maxDrop: movement.groundSnapDist,
    // M8. Opt-in per map, and the two halves arrive together: the same ledge window `Mantle`
    // uses for climbing up, and a bounded step-off for coming back down. A map that does not
    // ask for them bakes exactly the graph M3 baked.
    mantleHeight: mapDef.navClimb === true ? movement.mantleMaxHeight : 0,
    dropHeight: mapDef.navClimb === true ? NAV_DROP_HEIGHT : 0,
    minGroundY: simCos(movement.maxSlopeDeg * (Math.PI / 180)),
    seeds: mapDef.spawns.map((s) => s.position),
    layers: mapDef.navLayers ?? NAV_DEFAULT_LAYERS,
    asBody: mapDef.navBody === true,
  };
}

const NAMES = [
  'VULTURE',
  'RIPTIDE',
  'HALYARD',
  'CINDER',
  'MARLOW',
  'PENNANT',
  'OSPREY',
  'KESTREL',
  'BRAMBLE',
  'DOVETAIL',
  'ANVIL',
  'LATCH',
];

const evBotSpawn = {
  entityId: 0,
  team: 'A' as BotTeam,
  tier: 'REGULAR' as BotTier,
  x: 0,
  y: 0,
  z: 0,
  yaw: 0,
  nearestEnemy: 0,
};
//#endregion

// ===================================== CLASS BotDirector ====================================== \\
//#region Class BotDirector
export class BotDirector extends Disposable {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  /**
   * Set by `Match` once the mode exists. Null means "always allowed", which is what the M3
   * harness and the bot-only soak want: they have no match flow to ask.
   */
  respawnPolicy: RespawnPolicy | null = null;

  /**
   * Whose footsteps never reach the noise field (M6: the Dead Silence perk).
   *
   * Null means "everybody is audible", which is what every M3-M5 measurement was taken
   * against. It is a predicate rather than a set because the answer is a property of a
   * loadout the AI package has no business knowing about — `ai/` asks "can I hear this
   * entity", and `Match` answers.
   */
  silentFootsteps: ((entityId: number) => boolean) | null = null;

  /**
   * What the mode wants bots doing (M7). Null in a mode with no objectives.
   *
   * Set by `Match` once the mode exists. Same inversion as `silentFootsteps`: `ai/` asks a
   * question and something outside it answers, so nothing in this package imports a mode.
   */
  objectives: ObjectiveProvider | null = null;

  /**
   * A second provider, for objectives that are not the mode's (M7).
   *
   * A care package is contestable in *every* mode, including Team Deathmatch, so it cannot be
   * the mode's business. `BotBrain` asks both and takes whichever offers the higher priority,
   * which is what lets a crate pull a bot off a flag it was only casually defending.
   */
  streakObjectives: ObjectiveProvider | null = null;

  /**
   * True when every other combatant is an enemy regardless of side (M7, Free-for-All).
   *
   * FFA keeps the two-team substrate — see `modes/FreeForAll.ts` — and flips this so spawn
   * safety scores against all seven opponents rather than the four on the other side.
   */
  private ffa = false;

  /**
   * Whether this mode lets the squad give orders (S7). Set by the host from the mode entry.
   *
   * The same inversion as `silentFootsteps` and the objectives: `ai/` asks a question and
   * something outside it answers, so nothing in this package has to know what a mode is.
   */
  squadCommands = true;

  /**
   * Multiplier on every tier's `pushAggression` for this match (M7).
   *
   * Search & Destroy sets it to 0.35: with one life, running at somebody is a losing move,
   * and the brief asks for the FSM's push aggression to "drop sharply". A scale rather than a
   * second tier table, so a Veteran in S&D is the same Veteran playing more carefully.
   */
  pushAggressionScale = 1;

  /** How far ahead each side is, -1 to 1. The host points it at the mode's score. */
  standing: (team: BotTeam) => number = () => 0;

  /**
   * Nobody moves or shoots (post-M8 playtest).
   *
   * Set by `Match` for the duration of the 3-2-1 and the between-rounds hold. Bots keep
   * *thinking* — perception, the tactical decision and pathing all still run, so the moment
   * the round goes live they act on a world they have been watching rather than waking up
   * blind — but `Bot.advance` neuters the movement axes and the trigger before the command
   * reaches the controller. Freezing only the human would be worse than not freezing at all.
   */
  inputFrozen = false;

  readonly nav: NavGrid;
  readonly perception: Perception;
  /** The squad's mind (S6). It decides; for now nothing acts on what it decides. */
  readonly squad: SquadCoordinator;
  /** What the bots tell each other, late and not quite right (S6b). */
  readonly callouts: Callouts;
  readonly pathfinder: Pathfinder;
  readonly cover: CoverIndex;
  readonly spawns: SpawnSelector;
  readonly scheduler: AiScheduler;
  readonly bots: Bot[] = [];
  readonly roster: Combatant[] = [];
  readonly navStats: NavStats;
  /** What the bots have worked out about this map (S5c-A), or null when `analyse` is false. */
  readonly analysis: MapAnalysis | null;

  /** Rays of that analysis cast each tick, set once from how dense this map is. */
  private readonly analysisBudget: number;
  private readonly deps: BotDirectorDeps;
  private readonly brainDeps: BrainDeps;
  private readonly tally = new TacticalTally();
  private readonly byId = new Map<number, Bot>();
  private readonly rng: Rng;
  private readonly choice: SpawnChoice = makeSpawnChoice();
  private tick = 0;

  /**
   * The next bot index to mint. Monotonic within a match; reset only by `populate`.
   *
   * Deliberately **not** derived from `bots.length`, which falls when `removeOne` takes a bot off
   * for a joining human — deriving from it would hand the next bot an id somebody is still using,
   * inheriting another body's rig history, its cover reservation, and on every client its mesh
   * and its interpolation buffer.
   */
  private nextIndex = 0;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(deps: BotDirectorDeps) {
    super();
    this.deps = deps;
    this.rng = new Rng(deps.seed);

    this.nav =
      deps.nav ??
      bakeNavmesh(deps.world, deps.mapDef.navBounds, navBakeOptionsFor(deps.mapDef, deps.movement));

    const patrolCells = samplePatrolCells(this.nav, PATROL_SPACING);
    this.perception = new Perception(deps.world);
    this.pathfinder = new Pathfinder(this.nav, deps.movement.stepHeight, deps.movement.groundSnapDist);
    this.cover = new CoverIndex(deps.mapDef.coverPoints, this.nav,
      derivedCapFor(this.nav, deps.mapDef.coverSpread === true));
    this.spawns = new SpawnSelector(
      deps.mapDef.spawns,
      this.nav,
      this.rng,
      this.perception,
      deps.perceptionConfig,
    );
    this.scheduler = new AiScheduler(deps.scheduler);
    this.callouts = new Callouts({ seed: deps.seed, tally: this.tally });
    this.squad = this.makeSquad();

    this.analysisBudget = analysisBudgetFor(deps.world.colliders.count);
    this.analysis = this.makeAnalysis(patrolCells);
    this.brainDeps = this.makeBrainDeps(patrolCells);

    this.roster.push(deps.player);

    this.navStats = {
      cells: this.nav.stats.cells,
      walkable: this.nav.stats.walkable,
      pruned: this.nav.stats.pruned,
      links: this.nav.stats.links,
      stacked: this.nav.stats.stacked,
      bakeMs: this.nav.stats.bakeMs,
      patrolPoints: patrolCells.length,
      coverPoints: this.cover.count,
      coverRejected: this.cover.rejected,
      spawnCandidates: this.spawns.candidateCount,
      layers: this.nav.layers,
      climbLinks: this.nav.stats.climbLinks,
      // Against *columns*, not nodes: a map whose upper layers are mostly empty air would
      // otherwise report a coverage that fell as it gained levels, which is backwards.
      coverage: this.nav.columnCount > 0 ? this.nav.stats.walkable / this.nav.columnCount : 0,
    };

    this.subscribe();
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * Free-for-All (M7). Propagated to perception and spawn safety, which are the two systems
   * that decide who counts as an enemy.
   */
  get freeForAll(): boolean {
    return this.ffa;
  }

  set freeForAll(on: boolean) {
    this.ffa = on;
    this.perception.freeForAll = on;
    this.spawns.freeForAll = on;
  }

  /** The sim tick the director last simulated, for read-outs that count down to one (S6). */
  get tickIndex(): number {
    return this.tick;
  }

  get botCount(): number {
    return this.bots.length;
  }

  get(entityId: number): Bot | undefined {
    return this.byId.get(entityId);
  }

  /**
   * Build the roster.
   *
   * `teamA` and `teamB` are bot counts, not body counts — a side is short a bot exactly when
   * something else holds that seat, which in a solo match is the player.
   *
   * **The two sides are dealt from `RosterDeal.dealTiers`, not from a cursor** (playtest round
   * 5, B4). This used to be one cursor that filled team A to completion and then started team
   * B, which made a tier's side a pure function of its index in `tierMix`: Foundry puts
   * `VETERAN` at index 4 and a solo 5v5 deals four bots to A, so it was team B's first bot in
   * every match ever played. `dealTiers` reads the mix from the same place for both sides and
   * gives the short side the stronger half; see that file for the decision and for why a
   * seed-varied deal would have fixed nothing in solo.
   *
   * **Each bot draws its own weapon** (M7 hotfix). Until M7 they all shared one def cloned
   * from the player's primary, so picking a sniper in Create-a-Class armed the entire map
   * with snipers. `drawBotWeapon` draws per tier from the director's seeded `Rng`, so the
   * roster is varied, reproducible, and completely independent of the player's class.
   */
  populate(teamA: number, teamB: number, tierMix: readonly BotTier[]): void {
    this.clear();
    this.nextIndex = 0;
    const deal = dealTiers(teamA, teamB, tierMix);
    for (const tier of deal.a) this.createBot('A', tier);
    for (const tier of deal.b) this.createBot('B', tier);
  }

  /** The tiers on one side, in creation order. The roster's own answer to "what is this side". */
  tiersOn(team: BotTeam): BotTier[] {
    const out: BotTier[] = [];
    for (const bot of this.bots) if (bot.team === team) out.push(bot.tierName);
    return out;
  }

  /**
   * Mint one more bot mid-match — the inverse of `removeOne`, for a player leaving.
   *
   * Null past `MAX_BOT_INDEX` rather than wrapping. A caller that gets null has a side one body
   * down, which is a visible imbalance; a wrapped id is two bodies on one entity, which is not.
   */
  addOne(team: BotTeam, tier: BotTier): Bot | null {
    if (this.nextIndex >= MAX_BOT_INDEX) return null;
    return this.createBot(team, tier);
  }

  /**
   * Take one bot off `team` to make room for a human. Null if that side has none.
   *
   * **The weakest on that side, and among equals the newest** — `RosterDeal.seatToVacate`, the
   * same ordering the deal leaves a short side's surplus out by. It used to be the newest
   * outright, which on Foundry and Dunes is the VETERAN: the first human on a live side replaced
   * its best bot in every match (playtest 2026-09-28).
   *
   * Releases everything a bot holds **in `shared/`** — roster slot, id map, `DamageSystem`
   * registration, cover reservation. It cannot release the one thing the bot holds in `server/`,
   * its `Rewind` history, because this package is forbidden to import a server-only structure —
   * so route removal through `ServerMatch.removeBotForSeat`, never this directly.
   */
  removeOne(team: BotTeam): Bot | null {
    const side = this.bots.filter((b) => b.team === team);
    const bot = side[seatToVacate(side.map((b) => b.tierName))];
    if (bot === undefined) return null;
    this.bots.splice(this.bots.indexOf(bot), 1);
    const at = this.roster.indexOf(bot);
    if (at >= 0) this.roster.splice(at, 1);
    this.byId.delete(bot.entityId);
    this.deps.damage.unregister(bot.entityId);
    this.cover.release(bot.entityId);
    this.squad.release(bot.entityId);
    return bot;
  }


  clear(): void {
    for (const bot of this.bots) {
      this.deps.damage.unregister(bot.entityId);
    }
    this.bots.length = 0;
    this.byId.clear();
    this.roster.length = 0;
    this.roster.push(this.deps.player);
    this.cover.releaseAll();
    this.squad.reset();
    this.callouts.reset();
    this.perception.noise.reset();
  }

  setAllTiers(tier: BotTier): void {
    for (const bot of this.bots) bot.tierName = tier;
  }

  /** Live retune from the debug panel. */
  applyHealthConfig(cfg: HealthConfig): void {
    for (const bot of this.bots) bot.health.setConfig(cfg);
  }

  /**
   * Arm every bot with one weapon, overriding the per-tier draw.
   *
   * A measurement lever, not part of normal play. From M7 each bot draws its own weapon
   * (`BotArsenal`), which is right for a match and wrong for a controlled experiment: M3's
   * per-tier hit-rate table only means something if the tiers are holding the same gun.
   * `BotHarness` and the arsenal panel call this to flatten the roster before measuring.
   */
  applyWeaponDef(def: WeaponDef): void {
    for (const bot of this.bots) bot.weapons.setDefinition(def);
  }

  /**
   * One sim tick for every bot.
   *
   * The order matters: perception, then the tactical decision that reads it, then the path
   * request that reads that, then steering, which runs for every bot every tick. A bot
   * whose decision landed this tick acts on it this tick.
   */
  simulate(tick: number, nowMs: number): void {
    this.tick = tick;
    const bots = this.bots;
    const scheduler = this.scheduler;
    scheduler.beginTick(tick, bots.length);

    // Before the brains read their blackboards, so a message that has arrived is news this
     // tick rather than next one (S6b). Free for all has nobody to tell.
    if (!this.ffa) this.callouts.step(tick, bots);

    const interval = scheduler.perceptionInterval;
    for (let i = 0; i < bots.length; i++) {
      const bot = bots[i];
      if (bot === undefined) continue;
      bot.beginTick();

      if (!bot.health.alive) {
        this.tryRespawn(bot);
        continue;
      }

      if (scheduler.perceptionDue(i)) this.sense(bot, interval);
      if (scheduler.tacticalDue(i)) bot.brain.decide(bot);
      if (scheduler.pathDue(i)) bot.brain.requestPath(bot);
      bot.advance(tick, nowMs, bots, this.inputFrozen);
    }

    this.stepSquad(tick);
    this.tallyTick(tick);
    scheduler.runPathBudget(this.pathfinder);
    this.stepAnalysis();
    scheduler.endTick();
  }

  /** Pick a spawn for anybody on `team`, including the player. Never fails. */
  selectSpawn(team: BotTeam, selfId: number, out: SpawnChoice): boolean {
    return this.spawns.select(team, this.roster, selfId, this.tick, out);
  }

  /**
   * Put every bot back on a spawn, alive, whatever state they were in (post-M8 playtest).
   *
   * The start of a Search & Destroy round, and nothing else. It deliberately bypasses the
   * respawn gate rather than asking it: with `livesPerRound = 1` the gate's answer is
   * permanently "no", which is correct for a *death* mid-round and exactly wrong for the
   * round boundary — a round that could not put its players back would be a round nobody can
   * play. That is the same reason the very first spawn of a match is not gated either.
   *
   * Living bots are respawned too, not just dead ones. "Hard reset to the original spawn
   * points" is the requirement, and a survivor left standing where the last round ended is
   * the half of it that would still be broken.
   */
  respawnAll(): void {
    for (const bot of this.bots) this.spawnBot(bot);
  }

  override dispose(): void {
    super.dispose();
    this.clear();
  }

  /** Everything acceptance criteria 3, 5 and 6 ask for, in one object. */
  report(): BotReport {
    this.scheduler.recompute();
    const perTier: Record<string, TierReport> = {};
    const perTeamTier: Record<BotTeam, Record<string, TierReport>> = { A: {}, B: {} };
    this.tallyTierReports(perTier, perTeamTier);

    return {
      bots: this.bots.length,
      nav: this.navStats,
      ai: this.aiReport(),
      astar: this.astarReport(),
      spawns: { ...this.spawns.stats },
      perTier,
      perTeamTier,
      stuckEvents: this.bots.reduce((n, b) => n + b.brain.stuckEvents, 0),
      pathFailures: this.bots.reduce((n, b) => n + b.brain.pathFailures, 0),
      tactics: this.tacticsReport(),
      locomotion: this.locomotionReport(),
    };
  }

  /**
   * Zero every figure the report sums, so a measurement covers one window.
   *
   * `climbsCompleted` belongs here with the rest: it is reported in the same locomotion block
   * as the four sprint counters, and a block whose numbers cover different windows cannot be
   * read against itself. It was the one counter this loop missed.
   */
  resetCounters(): void {
    this.scheduler.reset();
    this.pathfinder.resetCounters();
    this.spawns.resetStats();
    this.perception.resetStats();
    this.tally.reset();
    for (const bot of this.bots) {
      bot.combat.firstBursts = 0;
      bot.shotsFired = 0;
      bot.shotsHit = 0;
      bot.kills = 0;
      bot.deaths = 0;
      bot.damageDealt = 0;
      bot.brain.stuckEvents = 0;
      bot.brain.pathFailures = 0;
      bot.brain.replans = 0;
      bot.brain.sprintFlips = 0;
      bot.brain.sprintStarts = 0;
      bot.brain.sprintTicks = 0;
      bot.brain.travelTicks = 0;
      bot.brain.climbsCompleted = 0;
    }
  }

  /** Simulated seconds elapsed since the director started. Derived from ticks. */
  get simSeconds(): number {
    return this.tick * DT;
  }

  /** The tick the director last simulated. Read by the spawn visualisation. */
  get currentTick(): number {
    return this.tick;
  }

  /** Sprint speed from the shared movement config, for the lane-timing measurement. */
  get sprintSpeed(): number {
    return this.deps.movement.sprintSpeed;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * One bot, built and seated. The body of the old inline `populate` loop, extracted.
   *
   * The id comes from `nextIndex` and nothing else, and incrementing it here is what makes that
   * true on every path — `populate` and `addOne` mint through the same three lines.
   */
  private createBot(team: BotTeam, tier: BotTier): Bot {
    const index = this.nextIndex;
    const bot = new Bot(
      {
        entityId: BOT_ID_BASE + index,
        displayName: NAMES[index % NAMES.length] ?? `BOT ${index}`,
        team,
        tier,
        seed: (this.deps.seed ^ (0x9e37_79b9 * (index + 1))) | 0,
      },
      {
        world: this.deps.world,
        bus: this.deps.bus,
        damage: this.deps.damage,
        movement: this.deps.movement,
        healthConfig: this.deps.healthConfig,
        weaponDef:
          this.deps.botWeaponId === undefined
            ? drawBotWeapon(tier, this.rng)
            : cloneWeaponDef(requireWeapon(this.deps.botWeaponId)),
        viewmodelConfig: this.deps.viewmodelConfig,
        tiers: this.deps.tiers,
        perceptionConfig: this.deps.perceptionConfig,
        brain: this.brainDeps,
      },
    );
    this.bots.push(bot);
    this.roster.push(bot);
    this.byId.set(bot.entityId, bot);
    this.deps.damage.register(bot);
    this.spawnBot(bot);
    this.nextIndex++;
    return bot;
  }

  private spawnBot(bot: Bot): void {
    if (!this.selectSpawn(bot.team, bot.entityId, this.choice)) {
      log.warn(`no spawn candidate for team ${bot.team}; navmesh may be empty.`);
      return;
    }
    bot.spawn(this.choice.x, this.choice.y + 0.05, this.choice.z, this.choice.yaw);
    // A bot that comes back is a bot with no orders: whatever it was told, that fight is over.
    this.squad.release(bot.entityId);
    this.respawnPolicy?.noted(bot.entityId);
    evBotSpawn.entityId = bot.entityId;
    evBotSpawn.team = bot.team;
    evBotSpawn.tier = bot.tierName;
    evBotSpawn.x = this.choice.x;
    evBotSpawn.y = this.choice.y;
    evBotSpawn.z = this.choice.z;
    evBotSpawn.yaw = this.choice.yaw;
    evBotSpawn.nearestEnemy = this.choice.nearestEnemy;
    this.deps.bus.emit(EV.BotSpawned, evBotSpawn);
  }

  /**
   * Put a dead bot back, if the mode allows it and the fall has had time to play.
   *
   * The gate is asked rather than assumed: with `livesPerRound = 1` its answer is permanently
   * "no", which is correct for a death mid-round. `respawnAll` is the round boundary and
   * deliberately does not come through here.
   */
  private tryRespawn(bot: Bot): void {
    const mayReturn = this.respawnPolicy?.allowed(bot.entityId) ?? true;
    if (mayReturn && bot.respawnTimer <= 0 && bot.deadTime > 1.2) this.spawnBot(bot);
  }

  /** One perception sample for one bot, at the scheduler's own interval. */
  private sense(bot: Bot, interval: number): void {
    this.perception.sense(
      bot,
      bot.blackboard,
      this.roster,
      this.deps.perceptionConfig,
      bot.tier,
      bot.rng,
      interval,
    );
  }

  /**
   * The only place world events become AI input.
   *
   * Each handler is a named method rather than a closure body, because every one of them
   * carries a rule that is easy to lose in a wall of subscriptions — Dead Silence, the
   * landing threshold, "a frag is not a round fired", the direction a fall takes.
   */
  private subscribe(): void {
    const bus = this.deps.bus;

    // ---- hearing (S6.3) --------------------------------------------------
    this.own(bus.on(EV.WeaponFired, (p) => this.onWeaponFired(p)));
    this.own(bus.on(EV.PlayerFootstep, (p) => this.onFootstep(p)));
    this.own(bus.on(EV.PlayerLanded, (p) => this.onLanded(p)));

    // ---- damage ----------------------------------------------------------
    this.own(bus.on(EV.DamageDealt, (p) => this.onDamageDealt(p)));
    this.own(bus.on(EV.EntityKilled, (p) => this.onEntityKilled(p)));
  }

  private onWeaponFired(p: GameEvents[typeof EV.WeaponFired]): void {
    // Rays, not pulls, and both halves from this one event (round 5, B5). The acceptance
    // hit-rate per tier is this divided by itself, so it was a shotgun bot away from
    // reading over 100% — see `combat/ShotAccounting`.
    const shooter = this.byId.get(p.sourceId);
    if (shooter !== undefined) {
      shooter.shotsFired += shotsFrom(p);
      shooter.shotsHit += hitsFrom(p);
    }
    this.perception.noise.emit(NoiseKind.Gunfire, p.sourceId, this.teamOf(p.sourceId), p.x, p.y, p.z);
  }

  private onFootstep(p: GameEvents[typeof EV.PlayerFootstep]): void {
    // Crouch-walking is silent by design: S6.3 gives footsteps a 12 m radius and
    // qualifies it with "non-crouch", which is the whole reason to ever crouch-walk.
    if (p.quiet) return;
    // Dead Silence (M6, S6.4). The step still sounds for the *player* — it is the
    // enemy's hearing that is cut, so the perk is felt by them and not by you.
    if (this.silentFootsteps?.(p.entityId) === true) return;
    this.perception.noise.emit(
      NoiseKind.Footstep,
      p.entityId,
      this.teamOf(p.entityId),
      p.x,
      p.y,
      p.z,
    );
  }

  private onLanded(p: GameEvents[typeof EV.PlayerLanded]): void {
    if (p.impactSpeed < 4) return;
    this.perception.noise.emit(
      NoiseKind.Landing,
      p.entityId,
      this.teamOf(p.entityId),
      p.x,
      p.y,
      p.z,
    );
  }

  private onDamageDealt(p: GameEvents[typeof EV.DamageDealt]): void {
    const shooter = this.byId.get(p.sourceId);
    // Damage only: a bot's frag is not a round it fired. Counted here it made the tier
    // hit-rate a number about grenades.
    if (shooter !== undefined) shooter.damageDealt += p.amount;
    const victim = this.byId.get(p.targetId);
    if (victim === undefined || p.lethal) return;
    const source = this.combatant(p.sourceId);
    const fromX = source?.px ?? p.x;
    const fromZ = source?.pz ?? p.z;
    // Direction the round was travelling, for the flinch.
    const dx = p.x - fromX;
    const dz = p.z - fromZ;
    victim.onHurt(fromX, fromZ, dx, dz, p.amount);
  }

  private onEntityKilled(p: GameEvents[typeof EV.EntityKilled]): void {
    const killer = this.byId.get(p.sourceId);
    if (killer !== undefined) killer.kills++;
    this.forgetKilledTarget(p.targetId, p.sourceId);
    const victim = this.byId.get(p.targetId);
    if (victim === undefined) return;
    // Before `onKilled`, which overwrites the state the tally files the death under.
    this.tally.noteDeath(victim, this.bots, this.exposureAt(victim));
    this.squad.release(p.targetId);
    const source = this.combatant(p.sourceId);
    const dx = source === undefined ? 0 : victim.px - source.px;
    const dz = source === undefined ? 1 : victim.pz - source.pz;
    victim.onKilled(dx, dz, RESPAWN_SECONDS);
  }

  /**
   * How exposed the ground a bot is standing on is, or -1 when nothing can say (S5c-C).
   *
   * The tally files the figure only when it has one, so a match played with the analysis off
   * reports no exposure rather than a floor of zeroes that would read as perfect cover.
   */
  private exposureAt(bot: Bot): number {
    const analysis = this.analysis;
    if (analysis === null || !analysis.ready) return -1;
    const cell = this.nav.cellAtY(bot.px, bot.py, bot.pz);
    return cell < 0 ? -1 : (analysis.exposure[cell] ?? -1);
  }

  /**
   * Living, participating team-mates of `bot` within `radius` in plan (bot AI plan, S3b).
   *
   * The roster, so a human counts as a friend standing nearby (D5). Team-mates only: an enemy's
   * position is never read. Nobody is a team-mate in Free-for-All.
   */
  private alliesNear(bot: Bot, radius: number): number {
    if (this.ffa) return 0;
    const roster = this.roster;
    const r2 = radius * radius;
    let count = 0;
    for (let i = 0; i < roster.length; i++) {
      const c = roster[i];
      if (c === undefined || c === bot || c.team !== bot.team) continue;
      if (!c.participating || !c.health.alive) continue;
      const dx = c.px - bot.px;
      const dz = c.pz - bot.pz;
      if (dx * dx + dz * dz <= r2) count++;
    }
    return count;
  }

  /**
   * The map analysis, or null in a match nobody looks at (S5c-A).
   *
   * Its own `Pathfinder` comes from a factory rather than the director's: the 300 route searches
   * it runs must not queue behind the bots' own, and must not be costed like theirs either.
   */
  private makeAnalysis(patrolCells: Int32Array): MapAnalysis | null {
    const deps = this.deps;
    if (deps.analyse === false) return null;
    return new MapAnalysis(
      this.nav,
      this.perception,
      patrolCells,
      (nav) => new Pathfinder(nav, deps.movement.stepHeight, deps.movement.groundSnapDist),
      deps.seed,
      this.cover,
      deps.mapDef.coverSpread === true,
      deps.bakedExposure === undefined ? bakedExposureFor(deps.mapDef.id) : deps.bakedExposure,
    );
  }

  /**
   * The squad's mind, handed the three things it may read and nothing else (S6).
   *
   * Built here rather than inline in the constructor for the same reason `makeBrainDeps` is:
   * what a layer is allowed to see is worth stating in one place.
   */
  private makeSquad(): SquadCoordinator {
    return new SquadCoordinator({
      nav: this.nav,
      perception: this.perception,
      tally: this.tally,
      post: this.callouts,
    });
  }

  /**
   * One team's squad orders, on its own tick of every thirty (S6).
   *
   * Inside the timed block, because the coordinator's rays are an AI cost like any other. Free
   * for all has no squad to coordinate: every other man is an enemy, so there is no "us". A
   * mode may also decline the whole layer — Search & Destroy does (S7).
   */
  private stepSquad(tick: number): void {
    if (this.ffa || !this.squadCommands) return;
    const phase = tick % SQUAD_PERIOD;
    if (phase === SQUAD_TICK_A) this.squad.update(tick, 'A', this.bots);
    else if (phase === SQUAD_TICK_B) this.squad.update(tick, 'B', this.bots);
  }

  /**
   * One tick's worth of map analysis, inside the block the scheduler times (S5c-A).
   *
   * Budgeted in ray counts rather than milliseconds, so the work is the same on every machine
   * and a seeded match stays reproducible. The count is set per map (`analysisBudgetFor`): it
   * ends about ten seconds in on the small maps, later on a dense one, and costs nothing
   * after that.
   */
  private stepAnalysis(): void {
    const analysis = this.analysis;
    if (analysis === null || analysis.ready || this.tick < ANALYSIS_WARMUP_TICKS) return;
    analysis.step(this.analysisBudget);
    // The tick it finishes, and only then, routes start paying for open ground (S5c-C).
    if (analysis.ready) this.pathfinder.setCosts(analysis.exposure, analysis.traffic);
  }

  /**
   * A kill ends the belief in it for whoever saw it happen (S1): the killer, and any bot with the
   * body in sight. A bot that only remembered the target keeps remembering until its memory runs out.
   */
  private forgetKilledTarget(victimId: number, killerId: number): void {
    for (const bot of this.bots) {
      const bb = bot.blackboard;
      if (bb.targetId !== victimId) continue;
      if (bot.entityId === killerId || bb.hasLos) bb.forgetTarget();
    }
  }

  private combatant(entityId: number): Combatant | undefined {
    for (const c of this.roster) {
      if (c.entityId === entityId) return c;
    }
    return undefined;
  }

  /**
   * Team of whoever made a noise. Range dummies and anything else unaccounted for get
   * 'NONE', so both sides hear them — which is right: a dummy is not on anybody's side.
   */
  private teamOf(entityId: number): BotTeam | 'NONE' {
    const bot = this.byId.get(entityId);
    if (bot !== undefined) return bot.team;
    // Anyone else on the roster: the local player seat, and from M10 every connected human.
    // Resolving through the roster rather than naming `deps.player` is what makes a remote
    // player's footsteps audible to bots on the right side — before this, a human other than
    // seat zero made noise attributed to 'NONE' and both teams heard it as neutral.
    const other = this.combatant(entityId);
    if (other !== undefined) return other.team;
    return 'NONE';
  }

  /**
   * Both tier tables, off one pass over the roster.
   *
   * The per-team one is playtest round 5's B4: *"REGULAR bots went 40-38"* is a number that
   * cannot answer the question B4 asked, which was never about a tier — it was about a
   * *side*. A tier that is only ever dealt to one team looks perfectly ordinary in a table
   * with no team column, which is how a VETERAN going 36-5 for the opposition reads as
   * balance rather than as a deal.
   */
  private tallyTierReports(
    perTier: Record<string, TierReport>,
    perTeamTier: Record<BotTeam, Record<string, TierReport>>,
  ): void {
    for (const tier of BOT_TIERS) {
      const both = emptyTierReport();
      const sides: Record<BotTeam, TierReport> = { A: emptyTierReport(), B: emptyTierReport() };
      for (const bot of this.bots) {
        if (bot.tierName !== tier) continue;
        addBotToTierReport(both, bot);
        addBotToTierReport(sides[bot.team], bot);
      }
      if (both.bots === 0) continue;
      both.hitRate = hitRateOf(both);
      perTier[tier] = both;
      for (const team of ['A', 'B'] as const) {
        const side = sides[team];
        if (side.bots === 0) continue;
        side.hitRate = hitRateOf(side);
        perTeamTier[team][tier] = side;
      }
    }
  }

  /**
   * The tally's per-tick measurements, after every bot has stepped (bot AI plan, S0).
   *
   * Reads only: how many living bots hold a target that is already dead, and, twice a second, the
   * team-wide figures. Nothing here writes to a bot or draws a random number.
   */
  private tallyTick(tick: number): void {
    const bots = this.bots;
    for (let i = 0; i < bots.length; i++) {
      const bot = bots[i];
      if (bot === undefined || !bot.health.alive || !bot.blackboard.hasKnownTarget) continue;
      const target = this.byId.get(bot.blackboard.targetId);
      this.tally.noteKnownTarget(target !== undefined && !target.health.alive);
    }
    if (tick % 30 === 0) this.tally.sampleTeams(bots, this.roster);
  }

  /** Everything one bot's brain is handed, built once the nav, pathfinder and cover exist. */
  private makeBrainDeps(patrolCells: BrainDeps['patrolCells']): BrainDeps {
    return {
      nav: this.nav,
      pathfinder: this.pathfinder,
      cover: this.cover,
      perception: this.perception,
      patrolCells,
      objectives: () => this.objectives,
      streakObjectives: () => this.streakObjectives,
      pushScale: () => this.pushAggressionScale,
      standing: (team) => this.standing(team),
      tally: this.tally,
      frozen: () => this.inputFrozen,
      alliesNear: (bot, radius) => this.alliesNear(bot, radius),
      // The tick is the director's business, not the brain's: an order in the post is simply
      // not there yet as far as a bot is concerned (S7).
      orderFor: (entityId) => this.squad.orderNow(entityId, this.tick),
      releaseOrder: (entityId) => this.squad.release(entityId),
    };
  }

  /** The tally's counts plus the two halves of the first-burst rule, for `report`. */
  private tacticsReport(): BotReport['tactics'] {
    return {
      ...this.tally.summary(),
      freshContacts: this.perception.stats.freshContacts,
      firstBursts: this.bots.reduce((n, b) => n + b.combat.firstBursts, 0),
    };
  }

  /** The scheduler's own cost, which is what says whether the AI fits in a tick. */
  private aiReport(): BotReport['ai'] {
    return {
      lastMs: this.scheduler.lastMs,
      p50Ms: this.scheduler.p50Ms,
      p99Ms: this.scheduler.p99Ms,
      worstMs: this.scheduler.worstMs,
      meanMs: this.scheduler.meanMs,
      samples: this.scheduler.sampleCount,
    };
  }

  private astarReport(): BotReport['astar'] {
    return {
      worstNodesPerTick: this.pathfinder.worstNodesPerTick,
      deferred: this.pathfinder.deferredRequests,
      budgetExhaustedTicks: this.pathfinder.budgetExhaustedTicks,
      completed: this.pathfinder.searchesCompleted,
      failed: this.pathfinder.searchesFailed,
    };
  }

  /**
   * How the roster moved, rather than how well it shot (M13).
   *
   * Summed over the roster here so the four counters and the climb total come off one pass
   * and cannot describe different populations.
   */
  private locomotionReport(): BotReport['locomotion'] {
    const out = { sprintFlips: 0, sprintStarts: 0, sprintTicks: 0, travelTicks: 0, climbs: 0 };
    for (const bot of this.bots) {
      const brain = bot.brain;
      out.sprintFlips += brain.sprintFlips;
      out.sprintStarts += brain.sprintStarts;
      out.sprintTicks += brain.sprintTicks;
      out.travelTicks += brain.travelTicks;
      out.climbs += brain.climbsCompleted;
    }
    return out;
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function emptyTierReport(): TierReport {
  return { bots: 0, shotsFired: 0, shotsHit: 0, hitRate: 0, kills: 0, deaths: 0 };
}

/** One bot's figures folded into one row. Called once per row a bot belongs to. */
function addBotToTierReport(into: TierReport, bot: Bot): void {
  into.bots++;
  into.shotsFired += bot.shotsFired;
  into.shotsHit += bot.shotsHit;
  into.kills += bot.kills;
  into.deaths += bot.deaths;
}

/** Rays that connected over rays fired, and zero rather than a division by zero. */
function hitRateOf(row: TierReport): number {
  return row.shotsFired > 0 ? row.shotsHit / row.shotsFired : 0;
}
//#endregion
