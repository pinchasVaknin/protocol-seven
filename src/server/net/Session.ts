/**
 * One client's protocol state (M10, S6.1).
 *
 * The lifecycle S6.1 asks for, in order: handshake, **protocol version check**, entity
 * assignment, initial full snapshot, then deltas — plus a clean disconnect and a timeout for
 * the unclean kind.
 *
 * ## Every path out of here is a close, never a throw
 *
 * S4.16 makes this a hard requirement rather than a style preference: *"Malformed input must
 * never crash the server. A crash is now a denial-of-service vector rather than a friend's
 * bug."* So this class has exactly one way to react to anything it does not like — count it,
 * and close the link with a short reason. There is no path from a decoded byte to an
 * exception, because `ByteReader` does not throw and `decodeHeader` returns `bad` rather
 * than raising.
 *
 * The client is told *that* it was refused and never *why* in any detail: a `RejectCode` and
 * a handful of words. Never a stack trace, never a field name, never a version number beyond
 * the one it already needs to know.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { nowMs } from '../../shared/core/Clock';
import type { ReplicatedScoreRow } from '../../shared/combat/ScoreSystem';
import type { MutableInputCommand } from '../../shared/core/InputCommand';
import { DT } from '../../shared/core/Loop';
import { logger } from '../../shared/core/Log';
import {
  decodeHeader,
  readCommand,
  writeBomb,
  writeBye,
  writeCheats,
  writeNotice,
  writeObjectives,
  writePong,
  writeTags,
  writeStreaks,
  writeScoreboard,
  writeProjectiles,
  writeStateHash,
  writePrepare,
  writeReject,
  writeSummary,
  writeVoteState,
  writeWelcome,
  type SummaryInfo,
  type VoteInfo,
  type WelcomeInfo,
} from '../../shared/net/Messages';
import { CheatState } from '../../shared/cheats/Cheats';
import { readIncomingName } from '../../shared/net/UrlFlags';
import type { LoadoutSlot } from '../../shared/meta/Loadouts';
import { NO_SKIN_INDEX, SKIN_IDS } from '../../shared/meta/Skins';
import {
  sanitiseNetLoadout,
  type NetLoadout,
  type ObjectiveState,
  type StreakView,
  type ProjectileState,
  type SmokeState,
} from '../../shared/net/Skirmish';
import type { BombInfo, TagInfo } from '../../shared/modes/GameMode';
import {
  BASELINE_HISTORY,
  BYE_IDLE,
  CLIENT_TIMEOUT_MS,
  HANDSHAKE_TIMEOUT_MS,
  IDLE_WARNING_MS,
  MAX_SERVER_FRAME_BYTES,
  PROTOCOL_VERSION,
  RejectCode,
  type RejectCodeId,
} from '../../shared/net/Protocol';
import { ByteReader, ByteWriter } from '../../shared/net/Wire';
import type { INetLink } from '../../shared/net/Transport';
import type { NetPlayer } from '../NetPlayer';
import {
  MESSAGE_BUDGETS,
  Reject,
  RejectCounters,
  TokenBucket,
  validateCommand,
  WARN_BUDGET,
  type BudgetedMessage,
  type RejectReason,
} from './Validation';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/**
 * `'live'` rather than `'playing'` (M11, handover Tier 2 §C).
 *
 * *"M10's `SessionState` is `'handshaking' | 'playing' | 'closed'`, and the timeout logic
 * assumes `NetClient`'s ping keeps a session alive — true only while the client is in a
 * match. A Skirmish/Warmup flow has exactly this shape: a connected client that is not yet
 * simulating."*
 *
 * The word is the fix. `'playing'` invited the reading that a session in this state is inside
 * a match, and the skirmish flow has a state — seated in the arena, voting, waiting on a
 * background build — where the connection is fully live and the player may not be shooting at
 * all. `'live'` means the connection is up and the seat is real, and says nothing about what
 * the player is doing with it.
 *
 * The timeout half of §C is not a problem here and it is worth saying why rather than
 * assuming it: this flow has no state without a `NetClient`. A player is seated in the warmup
 * arena from the moment the handshake completes, so the ping that keeps the session alive is
 * running from the first tick. That is exactly the shape M11's lobby did *not* have.
 */
export type SessionState = 'handshaking' | 'live' | 'closed';

/**
 * Why a connection ended (M11 Gate B, playtest round 4, F8).
 *
 * The same shape, and for the same reason, as `UnseatCause`: only the caller can tell the two
 * apart, and the consequence differs. A connection that was **lost** may be coming back and its
 * seat is held for the grace; one that **left** said so, with a `Bye` or by being refused, and
 * holding a seat against the player's own statement would put them back in the match they had
 * just quit if they pressed Play again inside thirty seconds.
 *
 * `'lost'` is the default on `close`, deliberately: the timeouts are the paths that reach it
 * without a caller thinking about it, and they are exactly the ones that mean "may be back".
 */
export type LeaveCause = 'left' | 'lost';

/**
 * What `onJoin` returns (M11, handover Tier 2 §D).
 *
 * The `afterIdentity` half is the ordering contract. See `SessionEvents.onJoin`.
 */
export interface JoinResult {
  readonly player: NetPlayer;
  /**
   * Work that must not happen until `Identity` has left the building.
   *
   * A reconnect reseats the session, and reseating sends a seat assignment. Done inside
   * `onHello`, that frame goes out *before* the `Welcome` whose reply it is, and the client's
   * very first frame after a `Hello` is an assignment it has no context for yet — so the
   * handshake drops it.
   *
   * The ordering becomes a property of this contract rather than of the order two functions
   * happen to be called in. `Session` calls it **last**, after the welcome frame has been sent
   * and the log line written.
   */
  readonly afterIdentity?: () => void;
}

export interface SessionEvents {
  /**
   * A validated `Hello`. Return the seat, or null to refuse with `ServerFull`.
   *
   * Anything this handler wants to *send* as a consequence belongs in `afterIdentity`, not in
   * the handler body — see `JoinResult.afterIdentity`.
   *
   * `claim` is what this connection says about a seat it held before (round 4, F8), already
   * length-checked by the decoder and **not** otherwise trusted: it is a lookup key, and the
   * only thing the handler may conclude from it is whichever reservation it happens to match.
   * Null on an ordinary first join, and null is not an error.
   */
  readonly onJoin: (session: Session, name: string, claim: Uint8Array | null) => JoinResult | null;
  readonly onLeave: (session: Session, reason: string, cause: LeaveCause) => void;
  /** The player's class, structurally decoded and not yet validated (Tier 1 #20). */
  readonly onLoadout: (session: Session, loadout: NetLoadout) => void;
  /** A vote for `option` in `phase`. Accepted, ignored or rejected entirely by the cycle. */
  readonly onVote: (session: Session, phase: number, option: number) => void;
  /** "My background build for `matchId` is done" (§6.5). */
  readonly onReady: (session: Session, matchId: number) => void;
  /** "Spend the streak I have earned" (§8.22). The instance decides whether they have. */
  readonly onStreakRequest: (session: Session, kind: number, x: number, z: number) => void;
  /**
   * "I typed this cheat code" (round 4, F14). The server decides, and always answers.
   *
   * The text is unparsed on purpose — see `MsgC.Cheat`. Length has already been bounded by the
   * decoder, and that is the only thing about it this layer is entitled to conclude.
   */
  readonly onCheatRequest: (session: Session, code: string) => void;
}

export interface SessionOptions {
  /**
   * Disconnect a seated player after this long without real input, ms; 0 or absent for never
   * (security audit S6). The server passes `IDLE_KICK_SECONDS`.
   */
  readonly idleKickMs?: number | undefined;
}

/**
 * A connection's identity, stable across migrations (M11).
 *
 * A plain incrementing number rather than a random token: it is never sent to a client, never
 * used for authentication, and only has to be unique within one process lifetime. It is
 * deliberately **not** an entity id — see `Session.playerId`.
 */
export type PlayerId = number;
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const log = logger('session');

/** A view turned by less than this between commands, radians, is a held view. */
const VIEW_STILL_RAD = 1e-3;

let nextPlayerId: PlayerId = 1;
//#endregion

// ======================================= CLASS Session ======================================== \\
//#region Class Session
export class Session {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly link: INetLink;

  readonly rejects = new RejectCounters();

  state: SessionState = 'handshaking';

  /**
   * The seat this connection owns **in its current instance**, once it has joined.
   *
   * Reassigned on every migration, because entity ids belong to a `ServerMatch` and two
   * instances hand them out independently. Nothing outside the router and `Migration` should
   * write this field: it is half of the *"exactly one instance on every tick"* invariant, and
   * the other half is `Router.instanceOf`.
   */
  player: NetPlayer | null = null;

  /**
   * A stable id for this connection, unchanged across migrations (M11).
   *
   * `entityId` cannot serve: it is per-instance and is reassigned by every move, so a log
   * line, a vote, a readiness report and a misprediction count would all be keyed to something
   * that means a different player five seconds later. This is the id the router, the vote
   * cycle and the migration log use.
   */
  readonly playerId: PlayerId;

  displayName = '';

  /**
   * The capability this connection presents to get its seat back (round 4, F8).
   *
   * Minted once, when the seat is granted, and sent on **every** seat assignment by
   * `sendSeat` — which is the only writer of the frame and therefore the only place it can be
   * forgotten. A caller-supplied token would be a field four call sites have to remember, and
   * the one that forgot would produce a client that silently cannot reconnect after a
   * migration.
   *
   * Not an identity and not a name: `playerId` is the identity, and it is deliberately never
   * sent to anybody. This is a bearer capability with a short life — see `ReconnectRegistry`
   * for who may redeem it and `RECONNECT_TOKEN_BYTES` for why it is unguessable.
   *
   * **Never logged.** Log lines name the `playerId`, which is meaningless to anyone who does
   * not already have the process's memory.
   */
  reconnectToken: Uint8Array | null = null;

  /**
   * What this connection has been granted by cheat code (playtest round 4, F14).
   *
   * **Held here; owned by the seat.** The distinction is the whole of the regression F14
   * shipped. The store lives on the session because that is what a code is typed on and what
   * survives long enough to answer with, but its *lifetime* is the seat: `MatchInstance.unseat`
   * clears it, so a migration ends every entitlement in it.
   *
   * The original reasoning put it beside `loadout` and `reconnectToken` as *"a fact about the
   * connection"*, and that is right for those two and wrong for this one. A loadout is
   * deliberately re-applied to the next seat; a reconnect token identifies the connection
   * itself. An entitlement is granted **against an entity in one instance** — the entity whose
   * `invulnerable` and `participating` read it — and a migration destroys that entity. So a
   * grant that crossed the boundary was a grant against nothing, and it crossed silently: god
   * mode in the arena is a no-op, because F7 spares every combatant in that room, so the only
   * place it means anything is the live match it followed the player into.
   *
   * It dies with the connection too, and that is deliberate rather than an omission. A reconnect
   * is a **new** connection with a fresh store, so a returning player comes back clean — the
   * reservation gives back the seat, the score and the side, and nothing else.
   *
   * The server is the sole author of every bit in here: `Cheat.Debug` is client-side and never
   * arrives, so this mask only ever holds `CHEAT_SIMULATION` bits.
   */
  readonly cheats = new CheatState();

  /**
   * The class this client last sent, already validated (Tier 1 #20).
   *
   * Held on the session rather than in the instance, because it must survive migration — it is
   * captured into the `MatchRequest` at migration time and applied *before* the player entity
   * exists in the live instance (§4.18, §6.6). A loadout that lived in the warmup instance
   * would have to be copied across the very boundary it exists to cross correctly.
   */
  loadout: LoadoutSlot | null = null;

  /**
   * The body this client declared at its `Hello` (M16, B6): a position in `SKIN_IDS`, or
   * `NO_SKIN_INDEX`. A fact about the connection, exactly as the loadout is, and held here for
   * the same reason — it has to survive migration and a reconnect, and both of those seat the
   * *session*. Clamped at the boundary (S4.16): an index past the table is a client with a
   * longer table than this server, which the version check already refused, so it reads as
   * "declared none" rather than as a refusal.
   */
  characterIndex: number = NO_SKIN_INDEX;

  /**
   * The match id this client has reported its background build complete for, or -1.
   *
   * Answers `READY_WAIT` (§6.5). Kept per session rather than per instance because the report
   * arrives while the player is still in warmup, about an instance they are not yet in.
   */
  readyForMatch = -1;

  /** When the `Prepare` went out, so the readiness time per client can be measured (§7). */
  prepareSentAtMs = 0;

  /** Round-trip estimate, ms. Smoothed; drives the rewind amount and the client's lead. */
  rttMs = 0;

  /** Jitter estimate: mean absolute deviation of the RTT samples, ms. */
  jitterMs = 0;

  /** Last snapshot id this client acknowledged. 0 means "nothing yet, send a full one". */
  ackedSnapshot = 0;

  /** Newest snapshot id sent. Written through `noteSnapshotSent`. */
  lastSnapshotId = 0;

  /** Commands dropped by validation, for the S7 metrics. */
  commandsRejected = 0;

  commandsAccepted = 0;

  /** Messages over their kind's budget — dropped, or held for later (security audit S3). */
  messagesThrottled = 0;

  /**
   * One budget per kind of message that does work (security audit 2026-10-04, S3).
   *
   * See `MESSAGE_BUDGETS` for the numbers. Per session, so one connection spending its budget
   * costs nobody else theirs.
   */
  private readonly budgets: Record<BudgetedMessage, TokenBucket> = {
    loadout: bucket(MESSAGE_BUDGETS.loadout),
    vote: bucket(MESSAGE_BUDGETS.vote),
    streak: bucket(MESSAGE_BUDGETS.streak),
    ready: bucket(MESSAGE_BUDGETS.ready),
    cheat: bucket(MESSAGE_BUDGETS.cheat),
  };

  /**
   * The newest class and vote that arrived over budget, applied when the budget allows.
   *
   * Held rather than dropped because both are *state*, and the last one is the one the player
   * meant. A dropped class would leave the client predicting with the class it chose while the
   * server simulated the one before — the divergence Tier 1 #20 exists to prevent — and a dropped
   * vote would count a choice the player had already changed. Holding the newest is free: a
   * newer one replaces it, so a flood costs one stored message, not a queue.
   */
  private heldLoadout: NetLoadout | null = null;

  private heldVote: { readonly phase: number; readonly option: number } | null = null;

  private readonly warnBudget = new TokenBucket(WARN_BUDGET.burst, WARN_BUDGET.perSecond);

  private warningsSuppressed = 0;

  private readonly openedMs: number;

  private readonly cmd: MutableInputCommand = blankCommand();

  private readonly reader = new ByteReader(new Uint8Array(0));

  private readonly out = new ByteWriter(MAX_SERVER_FRAME_BYTES);

  private rttSamples = 0;

  /**
   * When each of the last `BASELINE_HISTORY` snapshots went out, by id. The round trip.
   *
   * As deep as the encoder's baseline ring on purpose: an ack naming anything older than that
   * is already too old to delta against, so there is nothing to lose by not timing it either.
   * Id 0 is never issued, so it doubles as "empty".
   */
  private readonly sentIds = new Int32Array(BASELINE_HISTORY);

  private readonly sentAtMs = new Float64Array(BASELINE_HISTORY);

  private sentHead = 0;

  /**
   * When this player last did something a person does (security audit 2026-10-04, S6).
   *
   * Not `link.lastRecvMs`: a client sends a command every tick and a ping four times a second
   * whether or not anybody is at the keyboard, so the link is never quiet. What counts is a
   * command that moves, presses something or turns the view, and a class, a vote, a streak or a
   * code — the things only a person sends. A ping, a ready report and a standing-still command
   * do not.
   */
  private lastActivityMs: number;

  private idleWarned = false;

  /** The view angles of the last command seen, to tell a turned view from a held one. */
  private lastYaw = Number.NaN;

  private lastPitch = Number.NaN;

  private readonly idleKickMs: number;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(
    link: INetLink,
    private readonly events: SessionEvents,
    private readonly serverTick: () => number,
    options: SessionOptions = {},
  ) {
    this.link = link;
    this.openedMs = nowMs();
    this.lastActivityMs = this.openedMs;
    this.idleKickMs = options.idleKickMs ?? 0;
    this.playerId = nextPlayerId++;
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  get closed(): boolean {
    return this.state === 'closed' || this.link.state === 'closed';
  }

  /**
   * Drain the socket and apply everything on it.
   *
   * Called once per server tick, from the tick loop — never from an I/O callback. That is
   * what `INetLink.poll` being pull-shaped buys: commands land in the input buffer at a
   * defined point in the tick, and nothing can re-enter the simulation partway through it.
   */
  receive(): void {
    /**
     * `state`, not `closed` (playtest round 4, F8).
     *
     * The two differ in exactly one case and it is the one that matters: `closed` is true when
     * *either* this session or its link has gone, so a link that died since the last tick
     * returned here immediately and everything it had already delivered went unread. That
     * silently ate the `Bye` on every clean disconnect where the socket closed inside the same
     * event-loop batch — see the `close` handler in `WsServer`, which used to throw the frames
     * away as well.
     *
     * Reading them is safe and is the honest thing to do: they arrived. Nothing here can
     * produce a *send* on a dead link (`send` and `close` both check the link's own state), and
     * the ordering is already right — `receive` runs before `checkTimeout` in the same tick, so
     * a `Bye` decoded here closes the session as `'left'` before the link check can close it as
     * `'lost'`.
     */
    if (this.state === 'closed') return;
    this.link.poll((bytes) => this.handleFrame(bytes));
    this.releaseHeld();
  }

  /**
   * Close a connection that has stopped talking (S6.1).
   *
   * Two different deadlines, because they are two different failures: a connection that never
   * finishes its handshake is a probe or a broken client and is not owed ten seconds, while a
   * player mid-match deserves the full timeout before their body is taken away.
   */
  checkTimeout(): void {
    if (this.state === 'closed') return;

    /**
     * The link died without this session closing it — the pulled cable.
     *
     * This guard used to be `if (this.closed) return`, and `closed` is true when *either* this
     * session or its link has gone. So an abrupt drop returned here immediately and `close()`
     * was never reached, which meant `onLeave` was never called and every consequence of a
     * disconnect was skipped: the reconnect grace never held a seat for the one kind of
     * disconnect it exists to cover, the match kept addressing snapshots to a dead session, and
     * a player who dropped while waiting stayed counted as present.
     *
     * The clean disconnect never had the problem, because a `Bye` goes through `close()` on the
     * way in. That is why it survived M10 and Gate A: both tested the path that works.
     */
    if (this.link.state === 'closed') {
      // A fixed reason rather than the link's own: `INetLink` does not carry one, and widening
      // the shared transport interface to improve one log line is not the trade.
      this.close('connection lost');
      return;
    }

    const now = nowMs();
    if (this.state === 'handshaking' && now - this.openedMs > HANDSHAKE_TIMEOUT_MS) {
      this.close('handshake timeout', 'left');
      return;
    }
    if (now - this.link.lastRecvMs > CLIENT_TIMEOUT_MS) {
      this.close('timeout');
      return;
    }
    this.checkIdle(now);
  }

  /** Send a pre-encoded frame. Snapshots and event batches come through here. */
  send(bytes: Uint8Array): void {
    if (this.closed) return;
    this.link.send(bytes);
  }

  close(reason: string, cause: LeaveCause = 'lost'): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    if (this.link.state === 'open') {
      this.link.send(writeBye(this.out, true, reason));
      this.link.close(reason);
    }
    this.events.onLeave(this, reason, cause);
  }

  /**
   * The seat assignment: a `Welcome` on a join, a `Migrate` on a move (M11, §4.18).
   *
   * One method for both, because a client that is told about its seat differently depending on
   * how it got there is a client with two code paths where one of them is exercised rarely.
   * The `migrated` flag on the payload picks the message id.
   */
  sendSeat(info: WelcomeInfo): void {
    this.send(writeWelcome(this.out, info, this.reconnectToken));
  }

  /**
   * A class arrived in a shape the editor cannot produce, and was corrected (security audit
   * 2026-10-04, S1).
   *
   * Logged, never answered and never a disconnect: the corrected class is a working one, and
   * the player sees it in their hands. The line is for the operator — the client's own
   * sanitiser runs the same rules before it sends, so no shipped client reaches this, and a
   * line here names the connection that was modified.
   */
  noteCorrectedClass(corrected: readonly string[]): void {
    this.warn(
      `${this.displayName} (${this.link.remoteAddress}) sent a class no shipped client produces; ` +
        `corrected: ${corrected.join(' · ')}`,
    );
  }

  /**
   * A warning about something this connection did, within its budget (security audit S3).
   *
   * For every warning a client can provoke *without being disconnected* — a refused vote, a
   * streak it does not hold, a code on a server with cheats off. A line that closes the
   * connection is written once by construction and does not need this.
   *
   * Suppressed lines are counted and the count rides on the next line that is written, so the
   * log says how much it is not showing.
   */
  warn(text: string): void {
    if (!this.warnBudget.take(nowMs())) {
      this.warningsSuppressed++;
      return;
    }
    const suppressed = this.warningsSuppressed;
    this.warningsSuppressed = 0;
    log.warn(suppressed === 0 ? text : `${text} (+${suppressed} earlier warning(s) from this connection suppressed)`);
  }

  /** A short line for the player. Allocation failed, migration failed, the arena was rebuilt. */
  notice(text: string): void {
    this.send(writeNotice(this.out, text));
  }

  /**
   * The answer to a cheat code: what happened, and the whole mask afterwards (round 4, F14).
   *
   * Sent for a refusal exactly as for a grant. A cheat that is silent when refused is a bug that
   * gets reported twice — once as "the code does nothing" and again, later, as "cheats are
   * broken on the server" — and neither report says the true thing, which is that this operator
   * has them switched off.
   */
  sendCheats(outcome: number, mask: number): void {
    this.send(writeCheats(this.out, outcome, mask));
  }

  /**
   * The M11 server-to-client messages, each encoded with **this session's** writer.
   *
   * ## Why these live here rather than on the caller
   *
   * `ByteWriter.bytes()` returns a *view* into the writer's buffer, not a copy. A caller that
   * held one shared writer and encoded into it for every session would hand out several views
   * of the same memory, and the last encode would win — every earlier frame would go out
   * carrying the last one's bytes.
   *
   * It is not hypothetical. `Server` did exactly that, and the symptom was that the `Prepare`
   * starting each client's background build was overwritten by the 4 Hz vote broadcast that
   * followed it on the next tick. No client ever began building, every readiness handshake hit
   * its eight-second timeout, and the transition that the whole milestone exists to make
   * seamless fell back to a synchronous build with a visible hitch — with nothing in either
   * log saying why.
   *
   * One writer per session, owned by the session, makes that unrepresentable.
   */
  sendPrepare(matchId: number, mapId: string, modeId: string): void {
    this.send(writePrepare(this.out, matchId, mapId, modeId));
  }

  sendVoteState(info: VoteInfo): void {
    this.send(writeVoteState(this.out, info));
  }

  sendSummary(info: SummaryInfo): void {
    this.send(writeSummary(this.out, info));
  }

  sendObjectives(states: readonly ObjectiveState[]): void {
    this.send(writeObjectives(this.out, states));
  }

  sendTags(tags: readonly TagInfo[]): void {
    this.send(writeTags(this.out, tags));
  }

  sendBomb(info: BombInfo): void {
    this.send(writeBomb(this.out, info));
  }

  sendStreaks(view: StreakView): void {
    this.send(writeStreaks(this.out, view));
  }

  /** The board, whole (M13 Phase B). See `SeatChannels.sendScoreboard` for when. */
  sendScoreboard(serial: number, rows: readonly ReplicatedScoreRow[]): void {
    this.send(writeScoreboard(this.out, serial, rows));
  }

  sendProjectiles(projectiles: readonly ProjectileState[], smoke: readonly SmokeState[]): void {
    this.send(writeProjectiles(this.out, projectiles, smoke));
  }

  sendStateHash(tick: number, hash: number, sections: readonly number[]): void {
    this.send(writeStateHash(this.out, tick, hash, sections));
  }

  /**
   * This client's snapshot stream starts over: a new encoder, with no baseline (migration).
   *
   * The acks and the send times are reset together because they answer for the same ids. An
   * ack left over from the instance this player just left would ask the new encoder to delta
   * against a frame it never sent, and a send time left over would be matched by id and timed
   * against a snapshot from another match.
   */
  restartSnapshotStream(): void {
    this.ackedSnapshot = 0;
    this.lastSnapshotId = 0;
    this.sentIds.fill(0);
  }

  /**
   * A snapshot just went out. Remember when, so its ack can be timed (2026-10-18).
   *
   * The ids come from this client's own encoder and only ever move forward — the 16-bit wrap
   * included, which `isNewerSnapshot` reads as forward. An id that is *not* newer therefore
   * means a different encoder is writing them: a migration between instances hands this
   * session to a new one, whose ids start at 1 again. The entries from the old instance would
   * otherwise sit in the ring waiting to be matched by id and timed against a send that
   * happened in another match, so they go.
   */
  noteSnapshotSent(id: number): void {
    if (!isNewerSnapshot(id, this.lastSnapshotId)) this.sentIds.fill(0);
    this.lastSnapshotId = id;
    this.sentIds[this.sentHead] = id;
    this.sentAtMs[this.sentHead] = nowMs();
    this.sentHead = (this.sentHead + 1) % BASELINE_HISTORY;
  }

  /**
   * Fold one round-trip sample into the estimate.
   *
   * Exponential smoothing on the RTT and on the mean absolute deviation. The deviation is
   * what the client's jitter buffer is sized from and what the rewind uses as its margin, so
   * it is tracked rather than inferred — a link with 100 ms flat and one with 100 ms +/- 40 ms
   * need materially different amounts of buffer and would otherwise look identical.
   */
  noteRtt(sampleMs: number): void {
    if (!Number.isFinite(sampleMs) || sampleMs < 0 || sampleMs > 10_000) return;
    if (this.rttSamples === 0) {
      this.rttMs = sampleMs;
      this.jitterMs = 0;
    } else {
      const deviation = Math.abs(sampleMs - this.rttMs);
      this.jitterMs = this.jitterMs * 0.9 + deviation * 0.1;
      this.rttMs = this.rttMs * 0.9 + sampleMs * 0.1;
    }
    this.rttSamples++;
  }

  /** How far in the past this client is looking, in ticks. Drives the rewind (S4.13). */
  viewLagTicks(interpolationDelayMs: number): number {
    return Math.round((this.rttMs * 0.5 + interpolationDelayMs) / (DT * 1000));
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * Apply a held class or vote once its budget has refilled (S3).
   *
   * After the drain, so a held message is never applied ahead of a newer one that arrived in
   * the same tick — that one replaced it on the way in.
   */
  private releaseHeld(): void {
    if (this.state !== 'live') return;
    const now = nowMs();
    const loadout = this.heldLoadout;
    if (loadout !== null && this.budgets.loadout.take(now)) {
      this.heldLoadout = null;
      this.events.onLoadout(this, loadout);
    }
    const vote = this.heldVote;
    if (vote !== null && this.budgets.vote.take(now)) {
      this.heldVote = null;
      this.events.onVote(this, vote.phase, vote.option);
    }
  }

  /**
   * Free the seat of a player who has stopped playing (security audit 2026-10-04, S6).
   *
   * Warned once, `IDLE_WARNING_MS` before, with a notice; any real input clears the warning and
   * the clock. Then closed as `'left'` — the seat is not held for a reconnect, because nobody
   * lost a connection — with `BYE_IDLE` as the reason, which is the one `Bye` the client does not
   * dial back in after.
   */
  private checkIdle(now: number): void {
    if (this.state !== 'live' || this.idleKickMs <= 0) return;
    const idle = now - this.lastActivityMs;
    if (idle >= this.idleKickMs) {
      log.info(`${this.displayName} (${this.link.remoteAddress}) idle for ${Math.round(idle / 1000)}s — disconnecting.`);
      this.close(BYE_IDLE, 'left');
      return;
    }
    if (!this.idleWarned && idle >= this.idleKickMs - IDLE_WARNING_MS) {
      this.idleWarned = true;
      this.notice(`No input for a while — you will be disconnected in ${Math.round(IDLE_WARNING_MS / 1000)} seconds.`);
    }
  }

  private noteActivity(): void {
    this.lastActivityMs = nowMs();
    this.idleWarned = false;
  }

  /** Whether a command is a person playing: moving, pressing, or turning the view. */
  private isActive(cmd: MutableInputCommand): boolean {
    const turned =
      Number.isNaN(this.lastYaw) ||
      Math.abs(cmd.yaw - this.lastYaw) > VIEW_STILL_RAD ||
      Math.abs(cmd.pitch - this.lastPitch) > VIEW_STILL_RAD;
    this.lastYaw = cmd.yaw;
    this.lastPitch = cmd.pitch;
    return turned || cmd.moveX !== 0 || cmd.moveZ !== 0 || cmd.buttons !== 0;
  }

  // -- internals -------------------------------------------------------------

  private handleFrame(bytes: Uint8Array): void {
    this.reader.reuse(bytes);
    const msg = decodeHeader(this.reader);

    switch (msg.kind) {
      case 'hello':
        this.handleHello(msg.version, msg.name, msg.skinIndex, msg.loadout, msg.reconnectToken);
        return;
      case 'commands':
        this.handleCommands(msg.count, msg.snapshotAck);
        return;
      case 'ping':
        this.handlePing(msg.id, msg.clientMs);
        return;
      case 'bye':
        // A `Bye` is the player saying they are done. Nothing is held for them — see `LeaveCause`.
        this.close('client left', 'left');
        return;
      case 'loadout':
        this.onLoadoutFrame(msg.loadout);
        return;
      case 'vote':
        this.onVoteFrame(msg.phase, msg.option);
        return;
      case 'ready':
        this.onReadyFrame(msg.matchId);
        return;
      case 'streakRequest':
        this.onStreakFrame(msg.streakKind, msg.x, msg.z);
        return;
      case 'cheatRequest':
        this.onCheatFrame(msg.code);
        return;
      case 'bad':
        this.refuse(Reject.Malformed, 'malformed frame');
        return;
      default:
        // A server-to-client message arriving *at* the server. Either a confused client or
        // somebody poking the port; both are the same to us.
        this.refuse(Reject.OutOfOrder, 'unexpected message');
    }
  }

  /**
   * The question every seated message asks first, and the refusal if the answer is no.
   *
   * Seated clients only. A message arriving before a seat has nowhere to be applied, and
   * accepting it would mean holding attacker-controlled state for an unauthenticated
   * connection — small, but it is state, and the handshake timeout is five seconds.
   *
   * `label` builds the reason only on the refusing branch, and a refusal closes the connection,
   * so the string is built at most once per connection rather than per frame.
   */
  private seated(label: string): boolean {
    if (this.state === 'live') return true;
    this.refuse(Reject.OutOfOrder, `${label} before hello`);
    return false;
  }

  /** A class: state, so one over budget is **held** and applied when the budget refills. */
  private onLoadoutFrame(loadout: NetLoadout): void {
    if (!this.seated('loadout')) return;
    this.noteActivity();
    if (!this.budgets.loadout.take(nowMs())) {
      // The newest replaces anything already held — see `heldLoadout`.
      this.heldLoadout = loadout;
      this.overBudget('loadout');
      return;
    }
    this.heldLoadout = null;
    this.events.onLoadout(this, loadout);
  }

  /** A vote: state as well, and held for the same reason — the last one is the one meant. */
  private onVoteFrame(phase: number, option: number): void {
    if (!this.seated('vote')) return;
    this.noteActivity();
    if (!this.budgets.vote.take(nowMs())) {
      this.heldVote = { phase, option };
      this.overBudget('vote');
      return;
    }
    this.heldVote = null;
    this.events.onVote(this, phase, option);
  }

  /**
   * A readiness report. Not counted as activity on purpose: the client sends it on its own
   * schedule, so it says nothing about whether anybody is at the keyboard (S6).
   */
  private onReadyFrame(matchId: number): void {
    if (!this.seated('ready')) return;
    if (!this.budgets.ready.take(nowMs())) {
      this.overBudget('ready');
      return;
    }
    this.events.onReady(this, matchId);
  }

  /**
   * A streak request: a request rather than state, so one over budget is dropped and the player
   * presses again.
   *
   * Not validated here beyond the ordering. Whether this player has actually earned the streak
   * is a question about the simulation, and the instance is the only thing that can answer it —
   * see `Server.onStreakRequest`. §4.16's boundary validation is about *shape*, and the decoder
   * has already done that.
   */
  private onStreakFrame(kind: number, x: number, z: number): void {
    if (!this.seated('streak')) return;
    this.noteActivity();
    if (!this.budgets.streak.take(nowMs())) {
      this.overBudget('streak');
      return;
    }
    this.events.onStreakRequest(this, kind, x, z);
  }

  /**
   * A typed cheat code.
   *
   * Whether the code exists, whether this server honours it and whether there is a seat to apply
   * it to are all questions about the server's own state, so none of them is answered here.
   * §4.16's boundary validation is about *shape*, and the decoder has already bounded the only
   * thing with a shape. The cheat budget is what stops somebody typing codes at it in a loop —
   * every answer is a frame back, and a refusal a log line.
   */
  private onCheatFrame(code: string): void {
    if (!this.seated('cheat')) return;
    this.noteActivity();
    if (!this.budgets.cheat.take(nowMs())) {
      this.overBudget('cheat');
      return;
    }
    this.events.onCheatRequest(this, code);
  }

  private handleHello(
    version: number,
    name: string,
    skinIndex: number,
    loadout: NetLoadout | null,
    claim: Uint8Array | null,
  ): void {
    if (this.state !== 'handshaking') {
      this.refuse(Reject.OutOfOrder, 'duplicate hello');
      return;
    }

    // The version check is the very first thing, before a single gameplay byte is decoded.
    // S6.1: "Reject a version mismatch loudly — silent skew produces bugs that look like
    // physics bugs and cost days."
    if (version !== PROTOCOL_VERSION) {
      log.warn(
        `refusing ${this.link.remoteAddress}: protocol ${version}, server speaks ${PROTOCOL_VERSION}`,
      );
      this.rejectAtDoor(RejectCode.BadVersion, 'version mismatch');
      return;
    }

    /**
     * The suffix is stripped **before** the cap, which is the half that was backwards.
     *
     * This used to sanitise first — capping at twenty characters — and then ask whether the
     * result ended in `#rw`. For a callsign of eighteen characters or more the three characters
     * that answer the question were the three the cap had just removed, so `?rewinddebug=1`
     * was silently ignored. `readIncomingName` does both halves in the order that works, and it
     * is the same module the client appends from (round 5, B9).
     */
    const incoming = readIncomingName(name, 'OPERATOR');
    this.displayName = incoming.name;

    /**
     * The class, validated **before** the seat is asked for (Tier 1 #20).
     *
     * `onJoin` builds the entity, and the entity's constructor is what applies the perks. So
     * this has to be on the session by the time that call is made, or the seat is built without
     * it and every tick until the next spawn is a divergence.
     *
     * Never throws and never refuses the connection: an unreadable class from a client one
     * build out of step falls back to the server defaults, which is a working game.
     */
    const corrected: string[] = [];
    this.loadout = sanitiseNetLoadout(loadout, corrected);
    if (corrected.length > 0) this.noteCorrectedClass(corrected);
    // The body, before the seat for the same reason: `writePlayer` reads it off the entity.
    this.characterIndex = skinIndex < SKIN_IDS.length ? skinIndex : NO_SKIN_INDEX;

    const joined = this.events.onJoin(this, this.displayName, claim);
    if (joined === null) {
      this.rejectAtDoor(RejectCode.ServerFull, 'server full');
      return;
    }

    this.player = joined.player;
    this.state = 'live';
    log.info(
      `${this.displayName} (${this.link.remoteAddress}) joined as entity ${joined.player.entityId} ` +
        `on team ${joined.player.team}.`,
    );

    /**
     * Last, and the ordering is the contract (handover Tier 2 §D).
     *
     * By this line the seat assignment has been sent — `onJoin` sends it, because only the
     * caller knows which instance the player landed in — and the log line is written. Anything
     * that produces a *further* frame runs now, so it cannot overtake the assignment it is a
     * consequence of. This makes *"the seat assignment is the first frame after a `Hello`"* a
     * guarantee the server makes on every path rather than an assumption the client hopes for.
     */
    joined.afterIdentity?.();
  }

  /**
   * Refused at the handshake: a `Reject` with a code, then gone.
   *
   * Not `close()`, which sends a `Bye` — a client that has not been welcomed is owed the reason
   * it was turned away in the one frame it knows how to read, and `RejectCode` is that frame.
   * Both callers are in `handleHello` and both are `'left'`: the server refused this connection,
   * so there is no seat to hold for it (see `LeaveCause`).
   */
  private rejectAtDoor(code: RejectCodeId, reason: string): void {
    this.link.send(writeReject(this.out, code));
    this.state = 'closed';
    this.link.close(reason);
    this.events.onLeave(this, reason, 'left');
  }

  private handleCommands(count: number, snapshotAck: number): void {
    if (this.state !== 'live') {
      this.refuse(Reject.OutOfOrder, 'commands before hello');
      return;
    }
    const player = this.player;
    if (player === null) return;

    // A client acks the newest snapshot it has decoded. Monotonic in the id's wrapping
    // sense: an older ack arriving late must not walk the baseline backwards.
    //
    // Nor one for a snapshot this stream has not sent yet (2026-12-26). The commands in flight across
    // a migration still ack the old instance's ids, which are higher, and taking one meant every ack
    // of the new stream read as older: the match was sent whole, with nobody ever named as gone, for
    // as long as the player had spent in the warm-up.
    const sent = !isNewerSnapshot(snapshotAck, this.lastSnapshotId);
    if (snapshotAck !== 0 && sent && isNewerSnapshot(snapshotAck, this.ackedSnapshot)) {
      this.ackedSnapshot = snapshotAck;
      // Only on an ack that moved: a client repeating the same ack while its next snapshot is
      // in flight would otherwise inject a sample that grows by a frame each time.
      this.noteAckRtt(snapshotAck);
    }

    const tick = this.serverTick();
    for (let i = 0; i < count; i++) {
      readCommand(this.reader, this.cmd);
      if (this.reader.overran) {
        this.refuse(Reject.Malformed, 'truncated command batch');
        return;
      }
      const verdict = validateCommand(this.cmd, tick);
      if (verdict !== Reject.None) {
        this.rejects.note(verdict);
        this.commandsRejected++;
        // A single bad command is dropped, not fatal: a clamped move axis or a stale tick is
        // ordinary on a real link. Only structural damage to the frame closes the connection.
        continue;
      }
      if (this.isActive(this.cmd)) this.noteActivity();
      if (player.input.accept(this.cmd, tick)) this.commandsAccepted++;
    }
  }

  /**
   * The round trip of one snapshot, from the ack that named it (2026-10-18).
   *
   * The server does have a round trip of its own, and this is it: a snapshot leaves on one
   * tick and the ack for it comes back inside a command packet. What this replaced inferred
   * the RTT from the *gap between a client's pings* instead — the excess over the fixed 250 ms
   * interval — and on a stable link there is no excess, because a ping sent every 250 ms
   * arrives every 250 ms whatever the transit time is. The estimate therefore sat at zero on
   * exactly the connections it mattered most for, and `viewLagTicks` compensated for the
   * interpolation delay alone: lag compensation ran at 100 ms where it owed 100 + RTT/2, which
   * is the under-rewind S4.13 exists to prevent.
   *
   * The sample carries one known bias. A client acks the newest snapshot it has decoded on its
   * next command packet, and it sends those once per simulation step, so the ack waits up to
   * one tick — 0-16.7 ms, 8 ms on average. Half of that reaches the rewind, which rounds to
   * ticks: a quarter of one, consistently in the safe direction.
   */
  private noteAckRtt(id: number): void {
    for (let i = 0; i < BASELINE_HISTORY; i++) {
      if (this.sentIds[i] !== id) continue;
      this.noteRtt(nowMs() - (this.sentAtMs[i] ?? 0));
      return;
    }
  }

  private handlePing(id: number, clientMs: number): void {
    // The pong carries the client's own transmit stamp back so *it* can measure the trip, and
    // the server's clock and tick so it can place itself on the server's timeline. The
    // server's own estimate comes from `noteAckRtt`, not from the rhythm of these.
    this.send(writePong(this.out, id, clientMs, nowMs(), this.serverTick()));
  }

  /**
   * Note a rejection and decide whether it is fatal.
   *
   * Frame-level damage — bad magic, an unknown id, a truncated body — closes the connection,
   * because there is no way to resynchronise a binary stream once its framing is in doubt.
   * Field-level problems are handled inline above and only ever drop the one command.
   */
  private refuse(reason: RejectReason, text: string): void {
    this.rejects.note(reason);
    log.warn(`dropping ${this.link.remoteAddress}: ${text}`);
    // We threw them out; the seat is not held for a connection the server refused.
    this.close(text, 'left');
  }

  /** A message over its kind's budget: counted, and a warning within the warning budget. */
  private overBudget(kind: BudgetedMessage): void {
    this.rejects.note(Reject.RateLimit);
    this.messagesThrottled++;
    this.warn(`${this.displayName} (${this.link.remoteAddress}) is over the ${kind} message budget.`);
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function bucket(budget: { readonly burst: number; readonly perSecond: number }): TokenBucket {
  return new TokenBucket(budget.burst, budget.perSecond);
}

function blankCommand(): MutableInputCommand {
  return { seq: 0, tickIndex: 0, moveX: 0, moveZ: 0, yaw: 0, pitch: 0, buttons: 0, sampledAtMs: 0 };
}

/**
 * Snapshot ids wrap at 16 bits, so "newer" is a distance question rather than a comparison.
 * Half the space forward is newer; the rest is older.
 */
function isNewerSnapshot(a: number, b: number): boolean {
  return ((a - b) & 0xffff) < 0x8000 && a !== b;
}
//#endregion
