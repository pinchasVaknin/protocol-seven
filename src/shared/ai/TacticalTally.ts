// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { BotState, BotTeam } from '../core/Vocabulary';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** What the tally reads of a bot. `Bot` satisfies it; a test can build one without a body. */
export interface TallyBot {
  readonly entityId: number;
  readonly team: BotTeam;
  readonly px: number;
  readonly pz: number;
  readonly health: { readonly alive: boolean };
  readonly blackboard: {
    readonly hasLos: boolean;
    readonly targetId: number;
    readonly hasKnownTarget: boolean;
    readonly investigateValid: boolean;
    readonly visibleEnemies: number;
  };
}

/** What the tally reads of a bot that has just died. */
export interface TallyVictim extends TallyBot {
  readonly brain: { readonly state: BotState };
  readonly path: { readonly active: boolean };
  readonly reloading: boolean;
  readonly magazine: number;
  /** The pistol was in its hands when it died (S5b). */
  readonly onSidearm: boolean;
}

/** Anyone a bot can target: a bot, or a human on the roster. */
export interface TallyBody {
  readonly entityId: number;
  readonly px: number;
  readonly pz: number;
}

/** The counters as plain numbers, ready for JSON. Every key is a raw count, never a ratio. */
export interface TacticalSummary {
  decisions: number;
  rejected: number;
  losDecisions: number;
  idleLosDecisions: number;
  hurtDecisions: number;
  hurtInCover: number;
  steerTicks: number;
  coverNoPathTicks: number;
  stateTicks: Record<string, number>;
  /** Live stuck events by the state the bot was in when it wedged (S5b). */
  stuckByState: Record<string, number>;
  stuckLive: number;
  stuckFrozen: number;
  knownTargetTicks: number;
  deadTargetTicks: number;
  seenTargets: number;
  multiTargets: number;
  crossTargets: number;
  closeSamples: number;
  closeBots: number;
  uninformed: number;
  livingSamples: number;
  deaths: number;
  deathsObjective: number;
  deathsObjOutnumbered: number;
  deathsReloadSeeing: number;
  deathsEmpty: number;
  deathsRunToCover: number;
  deathsInCover: number;
  holds: number;
  holdTimeouts: number;
  slides: number;
  deathsSidearm: number;
  deathExposureSum: number;
  deathExposureCount: number;
  squadOrders: number;
  squadFailures: number;
  squadRays: number;
  calloutsSent: number;
  calloutsLost: number;
  calloutsDropped: number;
  calloutsUsed: number;
  squadArrived: number;
  squadArrivedSeeing: number;
  squadManoeuvres: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** The eleven states in `BotStates.test.ts` order. Index into `TacticalTally.stateTicks`. */
export const TALLY_STATES = [
  'IDLE',
  'PATROL',
  'INVESTIGATE',
  'ENGAGE',
  'SUPPRESS',
  'RELOAD',
  'SEEK_COVER',
  'FLANK',
  'PUSH',
  'OBJECTIVE',
  'DEAD',
] as const satisfies readonly BotState[];

/** Most attackers on one target the cross measurement looks at. */
const MAX_ATTACKERS = 16;
/** Most bots `sampleTeams` walks. A match has ten; this is a bound, not a limit anyone meets. */
const MAX_BOTS = 64;
/** Two attackers this far apart, seen from the target, count as a crossfire. 45 degrees. */
const CROSS_ANGLE = Math.PI / 4;
/** A bot with a team-mate closer than this is "close", metres. */
const CLOSE_RADIUS = 3;
/** A team-mate this near who can see an enemy makes an unaware bot "uninformed", metres. */
const INFORMED_RADIUS = 30;
/** Team-mates this near count against an objective death, metres. */
const ALLY_RADIUS = 15;
const TWO_PI = Math.PI * 2;
//#endregion

// ==================================== CLASS TacticalTally ===================================== \\
//#region Class TacticalTally
/**
 * The measuring instrument (bot AI plan, S0).
 *
 * Counts what the bots do, so a change to the AI can be judged by a number rather than by a
 * feeling. It reads and never writes: no bot is touched, no `Rng` is drawn, and nothing here
 * can change a decision. That is the whole contract — the oracles must not move.
 *
 * It also reads where an enemy really is (the cross measurement and the death tally look a
 * target up on the roster). The plan's R6 allows that exception for exactly this class, because
 * the figures it counts are never fed back to a bot.
 */
export class TacticalTally {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  decisions = 0;
  rejected = 0;
  losDecisions = 0;
  idleLosDecisions = 0;
  hurtDecisions = 0;
  hurtInCover = 0;
  steerTicks = 0;
  coverNoPathTicks = 0;
  stuckLive = 0;
  stuckFrozen = 0;
  knownTargetTicks = 0;
  deadTargetTicks = 0;
  seenTargets = 0;
  multiTargets = 0;
  crossTargets = 0;
  closeSamples = 0;
  closeBots = 0;
  uninformed = 0;
  livingSamples = 0;
  deaths = 0;
  deathsObjective = 0;
  deathsObjOutnumbered = 0;
  deathsReloadSeeing = 0;
  deathsEmpty = 0;
  deathsRunToCover = 0;
  deathsInCover = 0;
  /** Holds that started: a bot outnumbered on the way to a capture stopped walking (S3b). */
  holds = 0;
  /** Holds that ran out after `HOLD_MAX` decisions and sent the bot in anyway (S3b). */
  holdTimeouts = 0;
  /** Slides the bodies actually started, counted on the tick they begin (S5b). */
  slides = 0;
  /** Deaths with the pistol in hand, the price of the sidearm rule (S5b). */
  deathsSidearm = 0;
  /**
   * Exposure of the ground bots died on, summed and counted separately (S5c-C).
   *
   * Two numbers rather than a mean, because the bench sums counters over matches and divides
   * once; a mean per match would weight a three-death match like a thirty-death one. Deaths
   * the map analysis could not price — it is off, or not finished yet — are counted in
   * neither, so the figure always describes the deaths it actually knows about.
   */
  deathExposureSum = 0;
  deathExposureCount = 0;
  /** Orders the squad coordinator issued, both halves of a manoeuvre counted (S6). */
  squadOrders = 0;
  /**
   * Contacts it gave up on, counted once each (S6, corrected in the repairs).
   *
   * The back-off is 60 ticks and a team thinks every 30, so an enemy nobody can be sent round
   * was counted again every other update: 12,467 against 2,964 orders on Foundry, which reads
   * as a layer that fails four times for every time it works. One per contact given up, and
   * the record is cleared when the squad does manage to organise around that enemy.
   */
  squadFailures = 0;
  /**
   * The most rays any single `update` spent, against its cap of 40 (S6).
   *
   * The worst rather than the total, because the cap is per call: a sum over ten matches says
   * nothing about whether one decision can spike a tick.
   */
  squadRays = 0;
  /**
   * Callouts sent, lost in the post, dropped for want of a slot, and acted on (S6b).
   *
   * `used` is the one worth watching: the prototype found only about a tenth of what gets said
   * is still worth anything by the time it arrives, because the listener has usually found
   * somebody of his own meanwhile. A high number here would mean the delay is too short.
   */
  calloutsSent = 0;
  calloutsLost = 0;
  calloutsDropped = 0;
  calloutsUsed = 0;
  /**
   * Flank orders walked to the end, and how many of those ended with the enemy in sight (S7).
   *
   * The ratio against `squadOrders` is the stage's own acceptance line: an order nobody ever
   * completes is a manoeuvre that exists only in the coordinator.
   */
  squadArrived = 0;
  squadArrivedSeeing = 0;
  /**
   * Manoeuvres put together: one per enemy the squad organised around (S7 repair).
   *
   * `squadOrders` counts the halves — a BASE and a FLANK each — which is what it says and not
   * what anybody wants to divide by. Against that denominator an arrival share cannot exceed
   * 0.50 however well the squad works, and S7's acceptance line of 0.42 read as a failure when
   * the manoeuvre was in fact completing about half the time. This is the number to divide by.
   */
  squadManoeuvres = 0;

  /** Bot-ticks per state, indexed like `TALLY_STATES`. */
  readonly stateTicks = new Float64Array(TALLY_STATES.length);
  /**
   * Live stuck events per state, indexed like `TALLY_STATES` (S5b).
   *
   * `stuckLive` says how often bots wedge; this says where, which is the difference between
   * tuning a threshold and finding out that one state is walking bots into corners.
   */
  readonly stuckByState = new Float64Array(TALLY_STATES.length);

  private readonly done = new Uint8Array(MAX_BOTS);
  private readonly bearing = new Float64Array(MAX_ATTACKERS);
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /** One `decide` on a living bot. `state` is the one it began in, before the decision. */
  noteDecision(state: BotState, hasLos: boolean, hurt: boolean): void {
    this.decisions++;
    if (hasLos) {
      this.losDecisions++;
      if (state === 'IDLE' || state === 'PATROL' || state === 'INVESTIGATE') this.idleLosDecisions++;
    }
    if (hurt) {
      this.hurtDecisions++;
      if (state === 'SEEK_COVER') this.hurtInCover++;
    }
  }

  /** A bot began holding back from a capture (S3b). */
  noteHold(): void {
    this.holds++;
  }

  /** A hold ran out and the bot went in anyway (S3b). */
  noteHoldTimeout(): void {
    this.holdTimeouts++;
  }

  /** A body began a slide (S5b). Counted once per slide, not per tick of one. */
  noteSlide(): void {
    this.slides++;
  }

  noteSquadOrder(): void {
    this.squadOrders++;
  }

  noteSquadFailure(): void {
    this.squadFailures++;
  }

  noteSquadRays(rays: number): void {
    if (rays > this.squadRays) this.squadRays = rays;
  }

  noteCalloutSent(): void {
    this.calloutsSent++;
  }

  noteCalloutLost(): void {
    this.calloutsLost++;
  }

  noteCalloutDropped(): void {
    this.calloutsDropped++;
  }

  noteCalloutUsed(): void {
    this.calloutsUsed++;
  }

  noteSquadArrived(seeing: boolean): void {
    this.squadArrived++;
    if (seeing) this.squadArrivedSeeing++;
  }

  noteSquadManoeuvre(): void {
    this.squadManoeuvres++;
  }

  /** One `transition` the legal table refused. */
  noteRejected(): void {
    this.rejected++;
  }

  /** One `steer` call. */
  noteTick(state: BotState, pathActive: boolean): void {
    this.steerTicks++;
    const at = TALLY_STATES.indexOf(state);
    this.stateTicks[at] = (this.stateTicks[at] ?? 0) + 1;
    if (state === 'SEEK_COVER' && !pathActive) this.coverNoPathTicks++;
  }

  /** A stuck event, split by whether the bot was allowed to move at all. */
  noteStuck(frozen: boolean, state: BotState): void {
    if (frozen) {
      this.stuckFrozen++;
      return;
    }
    this.stuckLive++;
    const at = TALLY_STATES.indexOf(state);
    if (at >= 0) this.stuckByState[at] = (this.stuckByState[at] ?? 0) + 1;
  }

  /** One living bot that believes in a target; `dead` when that target is a dead bot. */
  noteKnownTarget(dead: boolean): void {
    this.knownTargetTicks++;
    if (dead) this.deadTargetTicks++;
  }

  /**
   * A bot has just died. Call it before the bot's own `onKilled`, which overwrites its state.
   * `bots` is the roster of bots, for the team-mates standing near the victim.
   */
  noteDeath(victim: TallyVictim, bots: readonly TallyBot[], exposure = -1): void {
    this.deaths++;
    if (exposure >= 0) {
      this.deathExposureSum += exposure;
      this.deathExposureCount++;
    }
    const state = victim.brain.state;
    if (state === 'OBJECTIVE') {
      this.deathsObjective++;
      if (victim.blackboard.visibleEnemies > 1 + this.alliesWithin(victim, bots, ALLY_RADIUS)) {
        this.deathsObjOutnumbered++;
      }
    }
    if (victim.reloading && victim.blackboard.hasLos) this.deathsReloadSeeing++;
    if (victim.magazine <= 0) this.deathsEmpty++;
    if (victim.onSidearm) this.deathsSidearm++;
    if (state === 'SEEK_COVER') {
      if (victim.path.active) this.deathsRunToCover++;
      else this.deathsInCover++;
    }
  }

  /**
   * The team measurements, once per call (the director calls it every 30 ticks).
   *
   * Per side: how many targets are seen by two or more of its bots and how many of those are
   * seen from at least 45 degrees apart, how close its bots stand to each other, and how many
   * know nothing while a team-mate within 30 m can see an enemy. In Free-for-All the same two
   * nominal sides are used, which is what keeps the figures comparable with a team match.
   */
  sampleTeams(bots: readonly TallyBot[], roster: readonly TallyBody[]): void {
    this.sampleSide('A', bots, roster);
    this.sampleSide('B', bots, roster);
  }

  /**
   * The talking and the squad's own counters, split out of `summary` to keep that function
   * inside R9's line limit.
   *
   * A second object per report, which costs nothing where it is called: the report is built a
   * few times a match, never in a tick path.
   */
  private talkSummary(): Pick<
    TacticalSummary,
    | 'calloutsSent'
    | 'calloutsLost'
    | 'calloutsDropped'
    | 'calloutsUsed'
    | 'squadArrived'
    | 'squadArrivedSeeing'
    | 'squadManoeuvres'
  > {
    return {
      calloutsSent: this.calloutsSent,
      calloutsLost: this.calloutsLost,
      calloutsDropped: this.calloutsDropped,
      calloutsUsed: this.calloutsUsed,
      squadArrived: this.squadArrived,
      squadArrivedSeeing: this.squadArrivedSeeing,
      squadManoeuvres: this.squadManoeuvres,
    };
  }

  reset(): void {
    this.decisions = 0;
    this.rejected = 0;
    this.losDecisions = 0;
    this.idleLosDecisions = 0;
    this.hurtDecisions = 0;
    this.hurtInCover = 0;
    this.steerTicks = 0;
    this.coverNoPathTicks = 0;
    this.stuckLive = 0;
    this.stuckFrozen = 0;
    this.knownTargetTicks = 0;
    this.deadTargetTicks = 0;
    this.seenTargets = 0;
    this.multiTargets = 0;
    this.crossTargets = 0;
    this.closeSamples = 0;
    this.closeBots = 0;
    this.uninformed = 0;
    this.livingSamples = 0;
    this.deaths = 0;
    this.deathsObjective = 0;
    this.deathsObjOutnumbered = 0;
    this.deathsReloadSeeing = 0;
    this.deathsEmpty = 0;
    this.deathsRunToCover = 0;
    this.deathsInCover = 0;
    this.holds = 0;
    this.holdTimeouts = 0;
    this.slides = 0;
    this.deathsSidearm = 0;
    this.deathExposureSum = 0;
    this.deathExposureCount = 0;
    this.squadOrders = 0;
    this.squadFailures = 0;
    this.squadRays = 0;
    this.calloutsSent = 0;
    this.calloutsLost = 0;
    this.calloutsDropped = 0;
    this.calloutsUsed = 0;
    this.squadArrived = 0;
    this.squadArrivedSeeing = 0;
    this.squadManoeuvres = 0;
    this.stateTicks.fill(0);
    this.stuckByState.fill(0);
  }

  /** Plain numbers. Allocates; it is for the end-of-match report, never for a tick. */
  summary(): TacticalSummary {
    const stuckByState: Record<string, number> = {};
    const stateTicks: Record<string, number> = {};
    for (let i = 0; i < TALLY_STATES.length; i++) {
      stateTicks[TALLY_STATES[i] as string] = this.stateTicks[i] ?? 0;
      stuckByState[TALLY_STATES[i] as string] = this.stuckByState[i] ?? 0;
    }
    return {
      decisions: this.decisions,
      rejected: this.rejected,
      losDecisions: this.losDecisions,
      idleLosDecisions: this.idleLosDecisions,
      hurtDecisions: this.hurtDecisions,
      hurtInCover: this.hurtInCover,
      steerTicks: this.steerTicks,
      coverNoPathTicks: this.coverNoPathTicks,
      stateTicks,
      stuckByState,
      stuckLive: this.stuckLive,
      stuckFrozen: this.stuckFrozen,
      knownTargetTicks: this.knownTargetTicks,
      deadTargetTicks: this.deadTargetTicks,
      seenTargets: this.seenTargets,
      multiTargets: this.multiTargets,
      crossTargets: this.crossTargets,
      closeSamples: this.closeSamples,
      closeBots: this.closeBots,
      uninformed: this.uninformed,
      livingSamples: this.livingSamples,
      deaths: this.deaths,
      deathsObjective: this.deathsObjective,
      deathsObjOutnumbered: this.deathsObjOutnumbered,
      deathsReloadSeeing: this.deathsReloadSeeing,
      deathsEmpty: this.deathsEmpty,
      deathsRunToCover: this.deathsRunToCover,
      deathsInCover: this.deathsInCover,
      holds: this.holds,
      holdTimeouts: this.holdTimeouts,
      slides: this.slides,
      deathsSidearm: this.deathsSidearm,
      deathExposureSum: this.deathExposureSum,
      deathExposureCount: this.deathExposureCount,
      squadOrders: this.squadOrders,
      squadFailures: this.squadFailures,
      squadRays: this.squadRays,
      ...this.talkSummary(),
    };
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private sampleSide(team: BotTeam, bots: readonly TallyBot[], roster: readonly TallyBody[]): void {
    const n = Math.min(bots.length, MAX_BOTS);
    this.done.fill(0);
    for (let i = 0; i < n; i++) {
      const bot = bots[i];
      if (bot === undefined || bot.team !== team || !bot.health.alive) continue;
      this.sampleCloseness(bot, bots, n);
      this.sampleInformed(bot, bots, n);
      if (this.done[i] === 1 || !bot.blackboard.hasLos) continue;
      this.sampleTarget(i, team, bots, n, roster);
    }
  }

  /** Nearest living team-mate under 3 m, over the bots that have a living team-mate. */
  private sampleCloseness(bot: TallyBot, bots: readonly TallyBot[], n: number): void {
    let nearest = Infinity;
    for (let j = 0; j < n; j++) {
      const mate = bots[j];
      if (mate === undefined || mate === bot || mate.team !== bot.team || !mate.health.alive) continue;
      const d = Math.hypot(mate.px - bot.px, mate.pz - bot.pz);
      if (d < nearest) nearest = d;
    }
    if (nearest === Infinity) return;
    this.closeSamples++;
    if (nearest < CLOSE_RADIUS) this.closeBots++;
  }

  /** A living bot with no target and no noise to follow while a team-mate nearby can see. */
  private sampleInformed(bot: TallyBot, bots: readonly TallyBot[], n: number): void {
    this.livingSamples++;
    if (bot.blackboard.hasKnownTarget || bot.blackboard.investigateValid) return;
    for (let j = 0; j < n; j++) {
      const mate = bots[j];
      if (mate === undefined || mate === bot || mate.team !== bot.team || !mate.health.alive) continue;
      if (!mate.blackboard.hasLos) continue;
      if (Math.hypot(mate.px - bot.px, mate.pz - bot.pz) > INFORMED_RADIUS) continue;
      this.uninformed++;
      return;
    }
  }

  /** Gather every bot of `team` that sees the same target as bot `first`, and score the group. */
  private sampleTarget(
    first: number,
    team: BotTeam,
    bots: readonly TallyBot[],
    n: number,
    roster: readonly TallyBody[],
  ): void {
    const firstBot = bots[first];
    if (firstBot === undefined) return;
    const targetId = firstBot.blackboard.targetId;
    const target = this.find(roster, targetId);
    let count = 0;
    for (let j = first; j < n; j++) {
      const b = bots[j];
      if (b === undefined || b.team !== team || !b.health.alive) continue;
      if (!b.blackboard.hasLos || b.blackboard.targetId !== targetId) continue;
      this.done[j] = 1;
      if (target === undefined || count >= MAX_ATTACKERS) continue;
      this.bearing[count++] = Math.atan2(b.pz - target.pz, b.px - target.px);
    }
    if (target === undefined) return;
    this.seenTargets++;
    if (count < 2) return;
    this.multiTargets++;
    if (this.widestPair(count) >= CROSS_ANGLE) this.crossTargets++;
  }

  private widestPair(count: number): number {
    let widest = 0;
    for (let a = 0; a < count; a++) {
      for (let b = a + 1; b < count; b++) {
        let d = Math.abs((this.bearing[a] ?? 0) - (this.bearing[b] ?? 0));
        if (d > Math.PI) d = TWO_PI - d;
        if (d > widest) widest = d;
      }
    }
    return widest;
  }

  private find(roster: readonly TallyBody[], entityId: number): TallyBody | undefined {
    for (let i = 0; i < roster.length; i++) {
      const c = roster[i];
      if (c !== undefined && c.entityId === entityId) return c;
    }
    return undefined;
  }

  private alliesWithin(victim: TallyBot, bots: readonly TallyBot[], radius: number): number {
    let count = 0;
    for (let j = 0; j < bots.length; j++) {
      const mate = bots[j];
      if (mate === undefined || mate === victim || mate.team !== victim.team || !mate.health.alive) continue;
      if (Math.hypot(mate.px - victim.px, mate.pz - victim.pz) <= radius) count++;
    }
    return count;
  }
  //#endregion
}
//#endregion
