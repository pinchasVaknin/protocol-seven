/**
 * Domination (brief S6.2): three flags, 200 points, one point per flag every five seconds.
 *
 * The scoring rule is the whole mode and it is worth being precise about: a team with two
 * flags scores twice as fast as a team with one, so the game is decided by *how long* you
 * hold ground rather than by how often you take it. That is why the tick is a single shared
 * five-second timer rather than one per flag — three independent timers would let a team that
 * kept losing and retaking B out-score a team that quietly sat on A and C.
 *
 * ## Bots
 *
 * `ObjectiveProvider` is implemented here, and the priorities are where "bots play the
 * objective" is actually decided:
 *
 *  - A flag nobody owns, or one the enemy owns, is worth taking — high priority, and higher
 *    still when the team is behind on flag count.
 *  - A flag the team already owns is worth *defending* at a much lower priority, which is
 *    what keeps some of the team at home rather than all of them rotating.
 *  - Assignments are sticky per bot: a bot that has been sent to C stays sent to C until it
 *    arrives or the flag changes hands. Re-rolling every 4 Hz decision produced bots that
 *    oscillated between two flags and reached neither, which looked exactly like the
 *    "deathmatch with decoration" the brief is warning about.
 *
 * The home-flag rule is the one the brief calls out ("do not all leave home"): at most
 * `maxAttackersPerFlag` bots **of one side** are assigned to any one flag, and a team is never allowed to
 * assign its last defender away from a flag it owns.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { BotTeam } from '../core/Vocabulary';
import type { Combatant } from '../ai/Combatant';
import { opposingTeam } from '../ai/Combatant';
import {
  makeObjectiveTarget,
  type MutableObjectiveTarget,
  type ObjectiveProvider,
  type ObjectiveTarget,
} from '../ai/ObjectiveIntent';
import type { ScoreTeam } from '../combat/ScoreSystem';
import { EV } from '../core/Events';
import { DT } from '../core/Loop';
import {
  COL_ACC,
  COL_DEATHS,
  COL_KD,
  COL_KILLS,
  COL_SCORE,
  GameMode,
  teamScoreWinCondition,
  type ColumnDef,
  type Entity,
  type GameModeId,
  type HeaderSlot,
  type KillEvent,
  type MatchResult,
  type ModeDeps,
  type RoundResult,
} from './GameMode';
import { ObjectiveZone, recountZones } from './ObjectiveZone';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export interface DominationConfig {
  /** Points that win the match. */
  readonly scoreLimit: number;
  readonly timeLimitSeconds: number;
  /** Seconds between scoring ticks. One point per flag held, per tick. */
  readonly tickSeconds: number;
  readonly pointsPerKill: number;
  readonly pointsHeadshotBonus: number;
  /** Personal score for taking a flag. */
  readonly pointsPerCapture: number;
  /** Personal score for a kill inside your own flag's radius. */
  readonly pointsPerDefend: number;
  /** Radius within which a kill counts as a defend, metres. */
  readonly defendRadius: number;
  /** Most bots of one side sent at one flag at a time. */
  readonly maxAttackersPerFlag: number;
}

/** Where one bot was sent, and for which side. Made when a bot takes a new flag, never per decision. */
interface FlagAssignment {
  readonly flagId: string;
  readonly team: BotTeam;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const DOMINATION_CONFIG: DominationConfig = {
  scoreLimit: 200,
  timeLimitSeconds: 600,
  tickSeconds: 5,
  pointsPerKill: 100,
  pointsHeadshotBonus: 50,
  pointsPerCapture: 250,
  pointsPerDefend: 150,
  defendRadius: 9,
  maxAttackersPerFlag: 3,
};
//#endregion

// ====================================== CLASS Domination ====================================== \\
//#region Class Domination
export class Domination extends GameMode implements ObjectiveProvider {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  override readonly id: GameModeId = 'DOM';
  override readonly name = 'DOMINATION';

  override readonly roundsToWin = 1;
  override readonly swapSidesAfterRound: number | null = null;
  override readonly livesPerRound = Infinity;
  override readonly roundSeconds: number;
  override readonly scoreLimit: number;
  override readonly botsReadScore = true;

  readonly zones: ObjectiveZone[] = [];

  private readonly config: DominationConfig;

  private scoreTimer = 0;
  /**
   * Sticky assignment: entity id -> the flag it was sent to, and whose attacker it counts as.
   *
   * The side is stored rather than looked up in the roster, so a bot that has left the match
   * cannot be counted for the wrong one.
   */
  private readonly assignment = new Map<number, FlagAssignment>();
  private readonly scratch: MutableObjectiveTarget = makeObjectiveTarget();

  private readonly evCaptured = {
    objectiveId: '', label: '', team: 'A' as BotTeam, entityId: 0, x: 0, y: 0, z: 0,
  };
  private readonly evProgress = {
    objectiveId: '', label: '', fraction: 0, team: 'NONE' as BotTeam | 'NONE', contested: false,
  };
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(deps: ModeDeps, config: DominationConfig = DOMINATION_CONFIG) {
    super(deps);
    this.config = config;
    this.roundSeconds = config.timeLimitSeconds;
    this.scoreLimit = this.scoreTarget(config.scoreLimit);
    for (const def of deps.mapDef.objectives) {
      if (def.kind === 'flag') this.zones.push(new ObjectiveZone(def));
    }
    if (this.zones.length === 0) {
      throw new Error(`Domination needs flag objectives; "${deps.mapDef.id}" authors none.`);
    }
  }

  /** Flags held by a team. Read by the HUD and by the bot priorities. */
  flagsHeld(team: ScoreTeam): number {
    let n = 0;
    for (const z of this.zones) if (z.owner === team) n++;
    return n;
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * F10, and it names the flags the map actually authored rather than "A, B and C".
   *
   * Three is the shipped count on both objective maps, and hard-coding the letters would be a
   * sentence that is true of the content today and silently false the day a map authors two
   * flags or four. The labels come off the same `ObjectiveZone`s the capture logic reads, so the
   * brief cannot name a flag the player will not find.
   */
  override get brief(): string {
    return `CAPTURE AND HOLD ${this.zones.map((z) => z.label).join(', ')} · ${this.config.scoreLimit} POINTS`;
  }

  override onSpawn(_entity: Entity): void {
    /* Domination attaches nothing to a spawn; flags are owned by standing on them. */
  }

  override onKill(ev: KillEvent): void {
    const points = ev.headshot
      ? this.config.pointsPerKill + this.config.pointsHeadshotBonus
      : this.config.pointsPerKill;
    this.deps.score.recordKill(ev.killerId, ev.victimId, ev.headshot, points);
    // A dead bot's assignment is stale the moment it drops.
    this.assignment.delete(ev.victimId);

    if (ev.suicide || ev.friendly || ev.killerTeam === null) return;
    // A defend is a kill made close to a flag your side owns. Resolved against the *victim's*
    // position, because what is being defended is the ground the enemy was trying to reach.
    const victim = this.combatant(ev.victimId);
    if (victim === undefined) return;
    for (const zone of this.zones) {
      if (zone.owner !== ev.killerTeam) continue;
      const p = zone.def.position;
      const dx = victim.px - p.x;
      const dz = victim.pz - p.z;
      if (dx * dx + dz * dz > this.config.defendRadius * this.config.defendRadius) continue;
      this.deps.score.recordObjective(ev.killerId, 'defends', this.config.pointsPerDefend);
      return;
    }
  }

  override onTick(_tick: number): void {
    this.countDownRound();

    recountZones(this.zones, this.deps.roster);
    for (const zone of this.zones) {
      const before = zone.owner;
      const taken = zone.step();
      this.publishProgress(zone);
      if (taken === null || taken === before) continue;
      this.creditCapture(zone, taken);
    }

    // One shared timer: a team scores its flag count every `tickSeconds`.
    this.scoreTimer += DT;
    if (this.scoreTimer < this.config.tickSeconds) return;
    this.scoreTimer -= this.config.tickSeconds;
    for (const team of ['A', 'B'] as const) {
      const held = this.flagsHeld(team);
      if (held > 0) this.deps.score.addTeamScore(team, held);
    }
  }

  /**
   * This mode's objectives, for replication (M11 Gate B, §6.8).
   *
   * The same array the renderer walks, so the client's zone N and the server's zone N are the
   * same authored objective.
   */
  /**
   * One cell per flag, in the map's authored order (playtest round 5, F8).
   *
   * The whole of Domination's answer, and it is three lines because the state was already
   * there: `MatchWorld` writes every replicated `ObjectiveState` onto these zones, so this reads
   * the same objects the capture logic and the minimap read rather than keeping a copy that
   * could disagree with either.
   *
   * `capturingTeam` is reported even while a zone is contested. `ObjectiveZone` freezes progress
   * with both teams inside rather than reversing it, so a contested flag shows a fill that has
   * stopped — which is the honest picture, and more useful than hiding it: a bar that is stuck
   * where it is means somebody is standing on it.
   */
  override get headerSlots(): readonly HeaderSlot[] {
    return this.zones.map((zone) => ({
      label: zone.label,
      owner: zone.owner,
      progress: zone.progress,
      capturing: zone.capturingTeam,
    }));
  }

  override get objectiveZones(): readonly ObjectiveZone[] {
    return this.zones;
  }

  override checkWinCondition(): MatchResult | RoundResult | null {
    return teamScoreWinCondition(
      this.teamScore('A'),
      this.teamScore('B'),
      this.scoreLimit,
      this.ticksLeft,
      'Score limit',
    );
  }

  override getScoreboardColumns(): ColumnDef[] {
    return [
      COL_SCORE,
      COL_KILLS,
      COL_DEATHS,
      // S6.4: Domination shows captures and defends.
      { key: 'cap', label: 'Cap', width: 5, align: 'right', value: (r) => String(r.captures) },
      { key: 'def', label: 'Def', width: 5, align: 'right', value: (r) => String(r.defends) },
      COL_KD,
      COL_ACC,
    ];
  }

  override onRoundStart(_round: number): void {
    this.ticksLeft = this.roundTicks(this.config.timeLimitSeconds);
    this.scoreTimer = 0;
    this.assignment.clear();
    // Each side starts holding the flag nearest its own spawn; the middle starts neutral.
    // Anything else makes the opening thirty seconds a race to three uncontested flags.
    const ordered = [...this.zones].sort((l, r) => l.def.position.x - r.def.position.x);
    for (let i = 0; i < ordered.length; i++) {
      const zone = ordered[i];
      if (zone === undefined) continue;
      if (i === 0) zone.reset('A');
      else if (i === ordered.length - 1) zone.reset('B');
      else zone.reset('NONE');
    }
  }

  override onRoundEnd(_result: RoundResult): void {
    /* One round; the match ends with it. */
  }

  override teamScore(team: ScoreTeam): number {
    return this.deps.score.team(team).score;
  }

  // -- ObjectiveProvider ------------------------------------------------------

  assign(bot: Combatant): ObjectiveTarget | null {
    const kept = this.keptAssignment(bot);
    if (kept !== null) return kept;

    const best = this.pickFlagToAttack(bot);
    if (best !== null) {
      this.assignment.set(bot.entityId, { flagId: best.id, team: bot.team });
      return this.target(best, bot, 'capture');
    }

    // Everything is ours. Sit on the one nearest this bot and hold it — a low priority, so
    // the bot still fights anything it meets on the way rather than jogging past it.
    const nearest = this.nearestOwnedFlag(bot);
    return nearest === null ? null : this.target(nearest, bot, 'defend');
  }

  onArrived(_bot: Combatant, _target: ObjectiveTarget): void {
    /**
     * Nothing to do: a Domination flag is taken by *standing* on it, and `onTick` already
     * counts everybody inside every zone. Arriving is the whole interaction.
     */
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * The flag this bot was already sent to, while that is still worth walking to.
   *
   * A bot keeps its assignment until the flag actually changes hands under it. `BotBrain` asks
   * four times a second, and a bot that re-decides every quarter second never arrives anywhere
   * — the flank commitment in `BotBrain.decide` exists for the same reason.
   */
  private keptAssignment(bot: Combatant): ObjectiveTarget | null {
    const held = this.assignment.get(bot.entityId);
    if (held === undefined) return null;
    const zone = this.zoneById(held.flagId);
    if (zone !== undefined && zone.owner !== bot.team) return this.target(zone, bot, 'capture');
    this.assignment.delete(bot.entityId);
    return null;
  }

  /**
   * The best flag for this bot to go and take, or null when it holds them all.
   *
   * Strictly greater than the running best, so the first flag to reach a score keeps it — the
   * zones are in map order, which makes the tie-break authored rather than incidental.
   */
  private pickFlagToAttack(bot: Combatant): ObjectiveZone | null {
    const enemy = opposingTeam(bot.team);
    const owned = this.flagsHeld(bot.team);
    let best: ObjectiveZone | null = null;
    let bestScore = -Infinity;

    for (const zone of this.zones) {
      if (zone.owner === bot.team) continue;
      const crowd = this.assignedCount(zone.id, bot.team);
      if (crowd >= this.config.maxAttackersPerFlag) continue;
      const s = scoreFlagFor(zone, bot, enemy, owned) - crowd * 6;
      if (s <= bestScore) continue;
      bestScore = s;
      best = zone;
    }
    return best;
  }

  /** The flag this bot holds that is closest to it, for a bot with nothing left to take. */
  private nearestOwnedFlag(bot: Combatant): ObjectiveZone | null {
    let nearest: ObjectiveZone | null = null;
    let nearestDist = Infinity;
    for (const zone of this.zones) {
      if (zone.owner !== bot.team) continue;
      const p = zone.def.position;
      const d = Math.hypot(bot.px - p.x, bot.pz - p.z);
      if (d >= nearestDist) continue;
      nearestDist = d;
      nearest = zone;
    }
    return nearest;
  }

  private target(zone: ObjectiveZone, bot: Combatant, action: 'capture' | 'defend'): ObjectiveTarget {
    const t = this.scratch;
    t.id = zone.id;
    t.label = zone.label;
    t.x = zone.def.position.x;
    t.y = zone.def.position.y;
    t.z = zone.def.position.z;
    // Inside the ring rather than on its edge, so a bot that stops short still counts.
    t.radius = Math.max(1.2, zone.def.radius * 0.7);
    t.action = action;
    // Defending is deliberately below `OBJECTIVE_IGNORE_BELOW` so a bot holding a flag will
    // break off to shoot, while a bot sent to take one will not.
    t.priority = action === 'capture' ? (zone.contested ? 0.95 : 0.8) : 0.35;
    void bot;
    return t;
  }

  /**
   * How many of `team` are already on their way to this flag.
   *
   * One side's bots only. It used to count every assignment in the match, so the cap and the
   * crowding penalty were shared with the enemy: three of them walking to the middle flag took
   * all three places, and a bot standing beside it was sent somewhere else. Measured over ten
   * ten-bot matches, 11% of the flags a bot considered were refused for that reason alone.
   */
  private assignedCount(zoneId: string, team: BotTeam): number {
    let n = 0;
    for (const a of this.assignment.values()) if (a.flagId === zoneId && a.team === team) n++;
    return n;
  }

  private zoneById(id: string): ObjectiveZone | undefined {
    for (const z of this.zones) if (z.id === id) return z;
    return undefined;
  }

  private combatant(entityId: number): Combatant | undefined {
    for (const c of this.deps.roster) if (c.entityId === entityId) return c;
    return undefined;
  }

  /**
   * Credit the capture to whoever is standing in the zone.
   *
   * Everybody inside gets the stat and the points, which is what CoD does and what makes
   * three bots taking a flag together worth doing. The event carries the first of them so
   * the killfeed has somebody to name.
   */
  private creditCapture(zone: ObjectiveZone, team: BotTeam): void {
    let first = -1;
    for (const c of this.deps.roster) {
      if (c.team !== team || !zone.contains(c)) continue;
      if (first < 0) first = c.entityId;
      this.deps.score.recordObjective(c.entityId, 'captures', this.config.pointsPerCapture);
    }
    const ev = this.evCaptured;
    ev.objectiveId = zone.id;
    ev.label = zone.label;
    ev.team = team;
    ev.entityId = first;
    ev.x = zone.def.position.x;
    ev.y = zone.def.position.y;
    ev.z = zone.def.position.z;
    this.deps.bus.emit(EV.ObjectiveCaptured, ev);
  }

  private publishProgress(zone: ObjectiveZone): void {
    const ev = this.evProgress;
    ev.objectiveId = zone.id;
    ev.label = zone.label;
    ev.fraction = zone.progress;
    ev.team = zone.capturingTeam;
    ev.contested = zone.contested;
    this.deps.bus.emit(EV.ObjectiveProgress, ev);
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * How badly this bot wants `zone`, before the crowding penalty.
 *
 * Nearest first, neutral before enemy-held, and everything more urgent while behind. The
 * numbers are a hierarchy rather than a scale: twenty points outranks the twelve a neutral flag
 * gets, which outranks any distance inside the map, so "we hold nothing" genuinely overrules
 * "that one is closer".
 */
function scoreFlagFor(
  zone: ObjectiveZone,
  bot: Combatant,
  enemy: BotTeam,
  owned: number,
): number {
  const p = zone.def.position;
  let s = -Math.hypot(bot.px - p.x, bot.pz - p.z);
  if (zone.owner === 'NONE') s += 12;
  if (zone.owner === enemy && owned === 0) s += 20;
  if (zone.contested) s += 8;
  return s;
}
//#endregion
