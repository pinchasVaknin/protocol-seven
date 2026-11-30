/**
 * What one bot tells the others, late and not quite right (bot AI plan, S6b).
 *
 * A squad that shares sightings perfectly is a squad with one pair of eyes and five bodies, and
 * it reads as telepathy from the other end of the map: you break line of sight with one man and
 * four more walk straight to you. So a callout is deliberately worse than the sighting behind
 * it. It takes between half a second and a second and a half to arrive depending on who is
 * speaking, it names a point a metre or three from where the man actually was, one in ten never
 * arrives at all, and what the listener gets is **a place to go and look** — never a target.
 *
 * That last part is the whole distinction between hearing and seeing, and it is one line:
 * `noteInvestigate`. A listener who already has a man of his own hears nothing, because a
 * caller who could redirect somebody mid-fight would be worth more than the fight.
 *
 * The delay and the error are the **speaker's**, not the listener's: a recruit is the one who
 * calls late and gets the corner wrong, and what that buys is a squad whose sharpness you can
 * hear. The table lives here rather than in `TierConfig` because it is about talking, not about
 * shooting, and S7 sends its orders through the same two functions.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { Rng } from '../core/Rng';
import type { BotTeam, BotTier } from '../core/Vocabulary';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** One message in flight: a point, and who it is for. Rewritten in place, never replaced. */
interface CalloutRecord {
  /** The bot it is for, or -1 for a free slot. */
  listenerId: number;
  team: BotTeam;
  x: number;
  y: number;
  z: number;
  dueTick: number;
}

/**
 * What a callout needs of a bot, as a speaker and as a listener. `Bot` satisfies it.
 *
 * Read-only but for the one write that is the point of the stage: a heard position goes in as
 * something to investigate and nothing else.
 */
export interface CalloutBot {
  readonly entityId: number;
  readonly team: BotTeam;
  readonly px: number;
  readonly py: number;
  readonly pz: number;
  readonly health: { readonly alive: boolean };
  readonly tierName: BotTier;
  readonly blackboard: {
    readonly hasLos: boolean;
    readonly losHeld: number;
    readonly hasKnownTarget: boolean;
    readonly lastKnownX: number;
    readonly lastKnownFeetY: number;
    readonly lastKnownZ: number;
    noteInvestigate(x: number, y: number, z: number): void;
  };
}

export interface CalloutDeps {
  readonly seed: number;
  readonly tally: {
    noteCalloutSent(): void;
    noteCalloutLost(): void;
    noteCalloutDropped(): void;
    noteCalloutUsed(): void;
  };
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Messages that can be in flight at once. Ten bots at four listeners each, with slack. */
const POOL_SIZE = 64;

/** Ticks between rounds of calling, and how long one bot stays quiet after it has called. */
const CALL_PERIOD = 15;
const SPEAK_COOLDOWN = 90;

/** How far a shout carries, in metres, and how long a man has to be in view to be worth one. */
const SPEAK_RADIUS = 30;
const LOS_HELD_SECONDS = 0.5;

/** One call in ten is never heard. Not a failure: it is what keeps the squad from being a hive. */
const LOST_CHANCE = 0.1;

/**
 * How late the call is and how wrong the point is, by the **speaker's** tier.
 *
 * A veteran calls in six tenths of a second and puts you within a metre; a recruit takes over a
 * second and a half and may be three metres out, which on most maps is the wrong side of a
 * crate. The two tables are the whole difference between a squad that sounds professional and
 * one that sounds like it is guessing.
 */
const DELAY_TICKS: Readonly<Record<BotTier, number>> = {
  RECRUIT: 96,
  REGULAR: 72,
  HARDENED: 54,
  VETERAN: 36,
};
const POSITION_ERROR: Readonly<Record<BotTier, number>> = {
  RECRUIT: 3.0,
  REGULAR: 2.2,
  HARDENED: 1.5,
  VETERAN: 1.0,
};

/** Salt on the match seed, so callouts never draw in step with anything else (R4). */
const SEED_SALT = 0x5ca1ab1e;
//#endregion

// ======================================= CLASS Callouts ======================================= \\
//#region Class Callouts
export class Callouts {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly deps: CalloutDeps;
  private readonly rng: Rng;

  /** The pool, built once. A record with `listenerId` -1 is free. */
  private readonly pool: CalloutRecord[] = [];

  /** The tick each bot last called on, so one bot does not narrate the whole fight. */
  private readonly lastSpoke = new Map<number, number>();
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(deps: CalloutDeps) {
    this.deps = deps;
    this.rng = new Rng(deps.seed ^ SEED_SALT);
    for (let i = 0; i < POOL_SIZE; i++) {
      this.pool.push({ listenerId: -1, team: 'A', x: 0, y: 0, z: 0, dueTick: 0 });
    }
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * One tick of talking: deliver whatever has arrived, and once every `CALL_PERIOD` ticks, call.
   *
   * Delivery runs every tick because a due tick is whatever the speaker's tier made it, and a
   * message that waited 54 ticks should not wait 15 more for a round number.
   */
  step(tick: number, bots: readonly CalloutBot[]): void {
    this.deliver(tick, bots);
    if (tick % CALL_PERIOD === 0) this.speak(tick, bots);
  }

  /** Ticks before a call by this tier arrives. Public because S7 sends its orders through it. */
  delayFor(tier: BotTier): number {
    return DELAY_TICKS[tier];
  }

  /** Metres of error a call by this tier carries on each axis. */
  errorFor(tier: BotTier): number {
    return POSITION_ERROR[tier];
  }

  /** One draw: whether this message is one of the ten per cent nobody hears. */
  lost(): boolean {
    return this.rng.chance(LOST_CHANCE);
  }

  /**
   * One axis of a tier's position error, drawn here (S7).
   *
   * A squad order is a thing somebody says, so it is late and wrong in exactly the way a shout
   * is: S7 moves its flank cells with this, from this sequence, and there stays one generator
   * in the game to reason about rather than two that drift apart (R4).
   */
  jitter(tier: BotTier): number {
    return this.rng.spread() * this.errorFor(tier);
  }

  /** Messages in flight, for the read-out. */
  get pending(): number {
    let n = 0;
    for (let i = 0; i < this.pool.length; i++) if ((this.pool[i]?.listenerId ?? -1) >= 0) n++;
    return n;
  }

  /** A new match: nothing in flight, nobody owing anybody a call. */
  reset(): void {
    for (let i = 0; i < this.pool.length; i++) {
      const record = this.pool[i];
      if (record !== undefined) record.listenerId = -1;
    }
    this.lastSpoke.clear();
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * Everything whose tick has come, whether or not it can still be used.
   *
   * A message is taken out of the pool the moment it is due even when it is dropped on arrival —
   * the listener died, left, or found his own man meanwhile. Holding it would be holding a slot
   * for news that is already old.
   */
  private deliver(tick: number, bots: readonly CalloutBot[]): void {
    for (let i = 0; i < this.pool.length; i++) {
      const record = this.pool[i];
      if (record === undefined || record.listenerId < 0 || record.dueTick > tick) continue;
      const listener = this.botById(bots, record.listenerId);
      record.listenerId = -1;
      if (listener === null || !listener.health.alive) continue;
      if (listener.blackboard.hasKnownTarget) continue;
      listener.blackboard.noteInvestigate(record.x, record.y, record.z);
      this.deps.tally.noteCalloutUsed();
    }
  }

  /** One round of calling, in index order so the draws fall in a fixed order (R4). */
  private speak(tick: number, bots: readonly CalloutBot[]): void {
    for (let i = 0; i < bots.length; i++) {
      const speaker = bots[i];
      if (speaker === undefined || !this.canSpeak(speaker, tick)) continue;
      let called = false;
      for (let j = 0; j < bots.length; j++) {
        const listener = bots[j];
        if (listener === undefined || !this.canHear(speaker, listener)) continue;
        this.send(tick, speaker, listener);
        called = true;
      }
      // Only a call that went to somebody starts the cooldown: a man alone in a corridor has
      // not told anybody anything.
      if (called) this.lastSpoke.set(speaker.entityId, tick);
    }
  }

  /** A bot with somebody in view long enough to be worth saying out loud. */
  private canSpeak(speaker: CalloutBot, tick: number): boolean {
    if (!speaker.health.alive) return false;
    const belief = speaker.blackboard;
    if (!belief.hasLos || belief.losHeld < LOS_HELD_SECONDS) return false;
    const last = this.lastSpoke.get(speaker.entityId);
    return last === undefined || tick - last >= SPEAK_COOLDOWN;
  }

  /** A team-mate near enough to hear it. Whether he can use it is answered on arrival. */
  private canHear(speaker: CalloutBot, listener: CalloutBot): boolean {
    if (listener.entityId === speaker.entityId || listener.team !== speaker.team) return false;
    if (!listener.health.alive) return false;
    return Math.hypot(listener.px - speaker.px, listener.pz - speaker.pz) <= SPEAK_RADIUS;
  }

  /**
   * One message: the draw that may lose it, the error on the point, and a slot to wait in.
   *
   * The two error draws happen before the slot is looked for, so the sequence of draws depends
   * on the roster and nothing else — a full pool changes what is sent, never what is drawn (R4).
   */
  private send(tick: number, speaker: CalloutBot, listener: CalloutBot): void {
    this.deps.tally.noteCalloutSent();
    if (this.lost()) {
      this.deps.tally.noteCalloutLost();
      return;
    }
    const error = this.errorFor(speaker.tierName);
    const belief = speaker.blackboard;
    const x = belief.lastKnownX + this.rng.spread() * error;
    const z = belief.lastKnownZ + this.rng.spread() * error;

    const record = this.freeRecord();
    if (record === null) {
      this.deps.tally.noteCalloutDropped();
      return;
    }
    record.listenerId = listener.entityId;
    record.team = listener.team;
    record.x = x;
    // Feet height, not the eyes the sighting was taken at: this point is resolved to a navmesh
    // cell, and eye height on a map with a catwalk resolves to the deck above the man.
    record.y = belief.lastKnownFeetY;
    record.z = z;
    record.dueTick = tick + this.delayFor(speaker.tierName);
  }

  private freeRecord(): CalloutRecord | null {
    for (let i = 0; i < this.pool.length; i++) {
      const record = this.pool[i];
      if (record !== undefined && record.listenerId < 0) return record;
    }
    return null;
  }

  private botById(bots: readonly CalloutBot[], entityId: number): CalloutBot | null {
    for (let i = 0; i < bots.length; i++) {
      const bot = bots[i];
      if (bot !== undefined && bot.entityId === entityId) return bot;
    }
    return null;
  }
  //#endregion
}
//#endregion
