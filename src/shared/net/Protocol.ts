/**
 * The wire contract, defined once and compiled by both sides (M10, S6.1).
 *
 * S6.1 asks for the protocol to live in `shared/` *"so both sides compile against one
 * schema"*. That is the whole reason this file is here rather than duplicated: a field the
 * server writes and the client does not read is a type error at build time instead of a
 * misaligned byte at runtime, and a misaligned byte in a binary protocol does not produce a
 * small wrong number — it produces a player standing 200 m underground.
 *
 * ## Versioning
 *
 * `PROTOCOL_VERSION` is bumped by **any** change to a message layout. S6.1: *"Reject a version
 * mismatch loudly — silent skew produces bugs that look like physics bugs and cost days."*
 * The check is the first thing the handshake does, before a single gameplay byte is decoded.
 */

// =========================================== TYPES ============================================ \\
//#region Types
export type MsgCId = (typeof MsgC)[keyof typeof MsgC];
export type MsgSId = (typeof MsgS)[keyof typeof MsgS];
export type RejectCodeId = (typeof RejectCode)[keyof typeof RejectCode];
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/**
 * Bump on any layout change to any message in this file.
 *
 * v30 (2026-11-23, the human): **a knife that kills, and the id its kill arrives with.** The swing
 * ran in `ClientMatch` alone, whose damage list holds no remote body, so online it dealt nothing at
 * all; `ServerMatch` resolves it now. Not a byte moved: `melee_knife` is one more id at the end of
 * the weapon table, where 255 — *no weapon* — is what a knife kill would otherwise have said. A v29
 * client would read the new index as nothing, so the version moves.
 *
 * v29 (2026-10-05, the human): **a shot nobody here can see or hear arrives as its impact.**
 * `Ev.Impact` (7) carries a round's terminus and material and nothing else — no shooter, no muzzle,
 * no direction (which would point back at the muzzle). The server sends it instead of `Fired` for a
 * suppressed shot from a body dormant to the recipient (D2; anti-wallhack phase 2, part 3,
 * docs/VISIBILITY.md). A v28 client stops decoding a frame at an event id it does not know, which
 * would lose the rest of the tick's events, so the version moves.
 *
 * v28 (2026-10-04, the human): **a body this viewer cannot see is dormant.** `EFlag.Dormant`, bit 11
 * of the entity flags, set per recipient by the server's `SeatView` (anti-wallhack phase 1,
 * docs/VISIBILITY.md): the record is frozen where the body was last relevant to this viewer and the
 * client hides it. The field is the same sixteen bits; a v27 client would draw every dormant body
 * standing where it was last seen, so the version moves.
 *
 * v27 (2026-10-04, the human): **a suppressed shot is silent online.** `FiredEvent` sets bit 7 of
 * its tracer byte when the shooter's *resolved* weapon does not ping the minimap. The client read
 * the answer off the base def by weapon index, and a suppressor is an attachment the base def has
 * never had — so every suppressed shot pinged every enemy's minimap. The bit was free, but its
 * meaning is new: a v26 client would ping for every shot regardless, so the version moves.
 *
 * v26 (2026-10-03, the human): **where a hash disagrees, not only that it does.** `StateHash`
 * carries the four part hashes after the whole one — flow, zones, tags, bomb, `MODE_STATE_SECTIONS`
 * in that order, sixteen bytes — so a confirmed mismatch names the channel it lives in and prints
 * this side's values for it. The whole hash is unchanged and still decides; the parts only say
 * where to look. The version moves because the layout did: a v25 server's frame is sixteen bytes
 * short, the decoder rejects it as overrun, and the check would go quiet without saying why.
 *
 * v25 (2026-09-28, the human): **the mortar's map, on the command.** `Btn.Targeting` (bit 18) is set
 * on every command a client samples while its targeting map is up, and the server suspends the
 * rifle on it as the client does. Not a byte added — the buttons were always a `u32` — but the
 * server's mask was a literal eighteen bits wide and would have dropped it at the door, and a v24
 * server reading this client's commands would fire the click that confirms a mark, which is the bug.
 *
 * v24 (2026-09-28, the human): **what is in the hand that throws.** `EntitySnapshot` gains
 * `heldEquipment` and `throwPhase` under one new delta bit, two bytes on the snapshots where either
 * moved and nothing on the rest. `EFlag.Throwing` said a grenade was out and nothing more, so every
 * client drew the body throwing its rifle — the weapon stayed in the hand because nothing said what
 * to put there — and swung the arm when the whole throw was over, 0.42 s after the grenade had left.
 * The equipment is an index into `ALL_EQUIPMENT` (appended, never interleaved, 255 for none) and
 * the phase an index into `ThrowController`'s own four.
 *
 * v23 (2026-09-27, the human): **a streak that is a wall, and the two tables that had to grow
 * for it.** `streak_shield` is one more id in the weapon table, appended as the minigun's was,
 * so a remote body holding one is drawn holding one and the killfeed can print `[SHIELD]`. The
 * larger change is quieter: `STREAK_DEFS` gains a ninth entry, and `StreakEntityState.kind` is
 * an *index into that array* — so a client one version behind reading kind 8 would resolve it to
 * nothing and draw a streak that is not there. The shield itself crosses no wire at all: who is
 * behind one is `carriedWeaponFor` on both sides of the link, from the list that was already
 * replicated, and what it does is a rule at the damage door in a process that owns health.
 *
 * v22 (2026-09-26, the human): **fire, and what it leaves on people.** Two more ids in the
 * weapon table — `streak_flamethrower` and `streak_burn`, the second so a player killed by a
 * burn reads `[BURNING]` rather than a weapon they walked away from — and one more bit in
 * `EntitySnapshot.flags`, `Burning`, which is the tenth of the sixteen v20 widened it to. The
 * damage is the server's and needs nothing; the bit exists because *which bodies are alight* is
 * drawn by every client and derivable by none of them. No byte is added by either change.
 *
 * v21 (2026-09-26, the human): **a fourth streak weapon, and not one byte of new message.** The
 * minigun is the first killstreak a player *carries*, and the whole of it on the wire is one
 * more id in the weapon table — `STREAK_WEAPON_IDS` runs mortar, sentry, chopper, minigun now,
 * so `EntitySnapshot.weaponIndex` can say what a remote body is actually holding and the
 * killfeed can print `[MINIGUN]` over the network as it does in a solo match. Appended, so every
 * existing index is where it was. Which streak a body is carrying needs nothing either:
 * `StreakEntityState` has carried `kind` and `ownerId` since M11, and a client resolves the
 * weapon from the same table the server did. The version moves anyway, because a client reading
 * `streak_minigun` at index 15 against a server that thinks 15 is nothing is precisely the skew
 * this number exists to refuse.
 *
 * v20 (2026-09-25, the human): **the arm, and what it is doing.** `EntitySnapshot.flags` is a
 * `u16` where it was a `u8`, because the byte was full at `EFlag.TeamB` and the animation library
 * had two clips waiting on a bit each — a grenade throw and a knife swing, neither of which
 * anything in the snapshot could say was happening. M12's F17 estimate had already found this
 * and left the instruction: *"Widen once, deliberately, rather than three times."* So the field
 * is widened once and two of its eight new bits are spent, `Throwing` and `Melee`. One byte per
 * entity on the snapshots whose flags moved at all, and six bits left for whatever asks next.
 *
 * v19 (2026-09-24, the human): **whose machine fired it.** Two changes, both in service of
 * the sentry crediting its owner. `DamageEvent`'s zone byte gains bit 6, `autonomous` — the
 * shot came from something the source deployed rather than from their own aim, which is the
 * one bit the hitmarker needs to be a different colour for a turret's hit. No byte is added:
 * `HIT_ZONES` has four members and the byte already carried `lethal` in bit 7. And the wire's
 * weapon table (`weaponIndexOf`/`weaponIdAt`) now runs `ALL_WEAPONS` **then the three streak
 * weapons**, so `KilledEvent.weaponIndex` can say `streak_sentry` instead of 255 and the
 * killfeed can print the tag over the network as well as in single-player. The streak ids are
 * appended, so every existing index is where it was — but the table is a shared table and a
 * client reading `streak_sentry` at index 12 against a server that thinks 12 is nothing is
 * exactly the skew this number exists to refuse.
 *
 * v18 (M16, B6): **the body other players see.** `EntitySnapshot` gains `characterIndex` — a
 * position in `SKIN_IDS`, or 255 for "declared none" — under its own delta bit, on every full
 * write; `Hello` gains the same byte after the name, sent by every connection with no presence
 * byte. Until this, a player's skin (M15 B5) was local-first: their own stage and lineup showed
 * the pick and every other client dealt them a body from a shuffled deck, so two clients
 * showed the same player as two people. The server has no opinion about a bot's body and
 * writes 255; the client's deck is the fallback for that, as it was the rule for everybody.
 * `heightScale`, redundant since M13 C2 and waiting for a bump, deliberately stays in this one
 * (M16 decision 1): one change per bump is one thing to bisect.
 *
 * v17 (M13 Phase B, bug 4.3): the **scoreboard is state** — `MsgS.Scoreboard`, the whole row
 * set, sent to a seat when it is seated and whenever the set has changed since that seat last
 * saw it, rate-limited and with a periodic full resend under loss.
 *
 * A client's board was built out of replicated events, so a player who joined or returned
 * mid-match read zeros for everybody and a player who returned after the grace stood beside
 * their own old row. The set on the wire *is* the authority: a row it carries is upserted, a
 * row it does not is removed. Every column the modes can draw rides it, so the accuracy and
 * damage figures a client used to derive from `FiredEvent` are the server's too.
 *
 * v16 (M13 Phase A, bug 4.4): `MsgS.Summary` carries the **winning entity** beside the winning
 * side.
 *
 * Free-for-All decides on one row and could only report that row's substrate side, so every
 * client on the winner's side — half the lobby — read VICTORY. Two bytes, `-1` where no
 * individual won, and the summary screen decides VICTORY or a place per recipient from it.
 *
 * v15 (M11 Gate B, playtest round 5, F9): `KilledEvent` carries the killer's **remaining health
 * at the instant of the kill**.
 *
 * The death screen names nobody, and F9 asks it to carry what a player can act on next time —
 * of which the killer's remaining health is the one that changes behaviour. Every entity's
 * health is already replicated in the snapshot, so a client can produce *a* number without this
 * byte; it would be a number from a frame up to a tick and an interpolation delay old, possibly
 * already carrying damage the killer took afterwards. That is a different fact with the same
 * name, which is this milestone's recurring failure, and it is not worth repeating to save one
 * byte on an event that happens a few times a minute.
 *
 * v14 (M11 Gate B, playtest round 5, B5): `FiredEvent` carries **how many of the pull's rays
 * connected** where it carried a "did anything connect" bit.
 *
 * A client builds its own scoreboard out of replicated events — there is no scoreboard on the
 * wire — so the accuracy column for every remote player is computed from this event. A bit
 * makes a shotgun's eight rays into one shot that either landed or did not, so the client
 * counted trigger pulls while the server counted rounds: the same figure with two definitions,
 * split by runtime. The count is six spare bits of the byte the tracer flag already rides, and
 * the *denominator* is not on the wire at all — it is `WEAPON_DEFS[weaponIndex].pellets`, which
 * both sides compile against.
 *
 * v13 (M11 Gate B, playtest round 4, the killstreak pivot): each offer in `MsgS.Streaks` carries
 * a **lockout in centiseconds** where it carried a "used this life" bit.
 *
 * Once-per-life was replaced by a per-streak cooldown that runs from the moment the streak's
 * effect ends, plus a refusal while the player's own previous instance is still in the world. A
 * boolean cannot express either: the client has to know *how long*, because the strip draws the
 * wait as a fill, and it has to be the server's number, because the clock is the simulation's
 * tick and the client is not running it. One byte per offer became two and the bit went away.
 *
 * v12 (M11 Gate B, playtest round 4): **cheat codes** (F14). `MsgC.Cheat` carries the text a
 * player typed and `MsgS.Cheats` carries what the server decided about it; the resulting
 * entitlement mask rides the **owner block** of every snapshot.
 *
 * The mask is in the snapshot rather than only in the reply because it is *state* and not an
 * edge. Two of the three simulation entitlements are invisible to a client that has the wrong
 * answer, and the third — noclip — is a permanent misprediction: the server would fly a body the
 * client keeps in collision, for the rest of the match, if the one reply carrying it were
 * dropped. Repeated every snapshot there is nothing to lose. Same reasoning as P5's spawn serial:
 * *a serial is still true on the tenth snapshot after the spawn.*
 *
 * v11 (M11 Gate B, playtest round 4): a **reconnect token** in both directions. The seat
 * assignment carries one out, and `Hello` carries one back.
 *
 * F8 asks for a returning player to get their seat back, and the only thing a `Hello` used to
 * carry was a name and a class — neither of which identifies anybody. A name is not an identity
 * (two players may share one, and anybody may claim yours), so the server has to hand out
 * something unguessable and recognise it on the way back in. See `RECONNECT_TOKEN_BYTES`.
 *
 * v10 (M11 Gate B, playtest round 4): `MsgS.Streaks` carries a **price list** instead of an
 * inventory — each equipped streak's kind, what it costs this player after Hardline, and
 * whether they have already bought it this life — plus the kill **balance** in place of the
 * consecutive-kill count.
 *
 * B9 turned killstreaks from thresholds into a currency, and a currency cannot be replicated as
 * a list of things you are allowed to press: the client has to know what a press will cost, and
 * why a key that does nothing did nothing. Both facts are the server's, because both are per
 * life and one of them carries a perk.
 *
 * v9 (M11 Gate B, playtest round 4): `MsgS.Summary` carries the tick the hold **ends on**
 * instead of how many seconds it lasts.
 *
 * A duration is only true at the instant it is sent, and the summary screen's countdown was the
 * one place in the client still integrating a local `dt` against a server deadline. It is now
 * the same derivation the vote overlay has always used.
 *
 * v2: the snapshot header gained match phase, phase seconds and round (M10 playtest fix).
 * The HUD reads those off the client's own `MatchFlow`, which on a dedicated server never
 * ticks — so without them the banner and the clock showed their construction-time values for
 * the whole match.
 */
/**
 * v8 (M11 Gate B): `MsgS.StateHash` — the §7 divergence checker's wire.
 *
 * v7 (M11 Gate B): grenades cross the wire — `MsgS.Projectiles`.
 *
 * The server has thrown and detonated equipment since the previous commit and no client could
 * see any of it: a grenade from a bot or another player damaged people while being invisible.
 *
 * v6 (M11 Gate B): killstreaks cross the wire — `MsgC.Streak` and `MsgS.Streaks`.
 *
 * The server has run `StreakSystem` since the previous commit and no client could see or spend
 * anything it produced. `Streaks` is the protocol's first genuinely per-recipient message: earn
 * state is private to a player and UAV contacts are private to a team.
 *
 * v5 (M11 Gate B): the rest of the mode state — Kill Confirmed's tags and S&D's bomb.
 *
 * v4's objective channel fixed Domination and left the same hole open in two other modes, for
 * the same root cause: every one of these lives behind `MatchFlow.simulate`, which a networked
 * client does not run. Domination's flags were merely *stale*; a networked Kill Confirmed had
 * no tags on the floor at all and a networked S&D had a fuse that never counted.
 *
 * v4 (M11 Gate B): objective state replication.
 *
 * v3 (M11): the skirmish flow. Five new messages in each direction's id space, and `Welcome`
 * grew an instance id and a migration tick — a client that cannot tell which instance a
 * snapshot describes will apply a live match's world to its warmup arena.
 */
export const PROTOCOL_VERSION = 30;

/** Four bytes at the head of every frame. Cheap rejection of anything not ours. */
export const MAGIC = 0x4f50_5231; // 'OPR1'

/** Client -> server message ids. */
export const MsgC = {
  /** First frame on a new connection. Version, name, desired team. */
  Hello: 1,
  /** A batch of `InputCommand`s: the newest plus a few for redundancy against loss. */
  Commands: 2,
  /** Round-trip probe. Echoed by the server as `Pong` with its own tick and time. */
  Ping: 3,
  /** Voluntary disconnect. Lets the server free the seat without waiting for a timeout. */
  Bye: 4,
  /**
   * The player's class, as ids (M11, Tier 1 #20).
   *
   * The transport the handover said this fix needed and did not have. Sent once after the
   * handshake and again whenever the loadout editor is closed; the server resolves it with the
   * same shared `resolveLoadout` the client used, and applies it on the **next spawn** rather
   * than to the standing body (handover #20, rule 3).
   */
  Loadout: 5,
  /** A vote for the option at an index in the current phase's ballot (§4.20). */
  Vote: 6,
  /** "My background build for match N is finished" (§6.5). Answers `READY_WAIT`. */
  Ready: 7,
  /**
   * "Spend the streak I have earned" (M11 Gate B, §8.22).
   *
   * A **request**, not an instruction. §4.16 makes the client fully untrusted, so the server
   * checks that this player actually holds that streak before granting it — `activate` already
   * returns false for a streak nobody has earned, and that is the whole validation.
   *
   * Carries the mortar's marked coordinates, which are the one piece of activation state the
   * client legitimately chooses: the player picks a point on the map overlay before spending it.
   * Every other streak ignores them and is placed at the player's own body.
   */
  Streak: 8,
  /**
   * "I typed this cheat code" (playtest round 4, F14).
   *
   * A **request**, and the strongest case in the protocol for that word. God mode, invisibility
   * and noclip are facts about the simulation, so a client that granted itself one would either
   * be ignored (the server keeps killing you) or be exploiting a hole. The server parses the
   * text against its own copy of the table, checks `ServerConfig.cheatsEnabled`, and answers
   * with `MsgS.Cheats` — including when the answer is no.
   *
   * The **text** rather than a parsed code id, so the decision and the log line are the
   * server's: "OP1 typed SPEC[]1 and this server has cheats off" is a sentence somebody can act
   * on, where "OP1 asked for entitlement 2" is not. Bounded by `CHEAT_CODE_MAX`.
   */
  Cheat: 9,
} as const;

/** Server -> client message ids. */
export const MsgS = {
  /** Handshake accepted: your entity id, the map, the mode, the server's tick and time. */
  Welcome: 128,
  /** Handshake refused. Carries a `RejectCode` and never a stack trace (S4.16). */
  Reject: 129,
  /** World state. Full when `baseline === 0`, otherwise a delta against that snapshot id. */
  Snapshot: 130,
  /** Reply to `Ping`, carrying the server's clock and tick for the sync estimator. */
  Pong: 131,
  /** Gameplay events that drive client presentation — hits, kills, shots by other players. */
  Events: 132,
  /** The server is closing this connection, with a reason. */
  Bye: 133,
  /**
   * You are now in a different instance, from a named tick (M11, §4.18).
   *
   * Carries everything `Welcome` does — the entity id is reassigned by the new instance and
   * the map may be different — plus the instance id and the tick the move takes effect on. The
   * client's obligations on receipt are not optional: flush unacked commands, discard the
   * prediction ring, resync the clock offset and clear the interpolation buffer. Carrying any
   * of that across produces corrections that look exactly like netcode bugs.
   */
  Migrate: 134,
  /** The vote cycle's state, broadcast at a low rate. The client never counts votes (§4.20). */
  Vote: 135,
  /** "Start building this map now" — the background build's starting gun (§6.5). */
  Prepare: 136,
  /** End-of-match stats and the XP breakdown, delivered **before** teardown (§6.9). */
  Summary: 137,
  /** A short line for the player: allocation failed, migration failed, the arena was rebuilt. */
  Notice: 138,
  /**
   * Objective state — Domination flags, S&D sites (M11 Gate B, §6.8).
   *
   * Sent on every snapshot tick alongside the world state rather than inside it: the snapshot
   * is delta-encoded against a per-client baseline and objectives change on their own schedule,
   * so folding them in would either break the delta or force a full snapshot whenever a flag
   * ticked. Small enough at four bytes a zone that a separate frame is cheaper than either.
   */
  Objectives: 139,
  /**
   * Kill Confirmed's dog tags (M11 Gate B, §6.8).
   *
   * Separate from `Objectives` because the two are different *kinds* of state: a zone list is
   * fixed at construction and indexed positionally, and a tag list appears, shrinks and is
   * keyed by id. Folding them into one message would mean a length prefix per section and a
   * mode-dependent reader, for two modes that never both have both.
   */
  Tags: 140,
  /**
   * Search & Destroy's bomb — carrier, fuse and plant/defuse progress (M11 Gate B, §6.8).
   *
   * §6.8 requires the fuse to be server-authoritative because *"a client-side timer will drift
   * and will decide a round wrongly"*. On a networked client it does not drift, it stops: the
   * countdown runs from `onTick`, and a networked client does not simulate `MatchFlow`.
   */
  Bomb: 141,
  /**
   * Killstreaks — live entities, plus this recipient's own earn state and intel (§6.8, §8.22).
   *
   * The one message in the protocol that is genuinely **per recipient rather than broadcast**,
   * and it has to be: what you have earned is yours, and a UAV's contacts belong to the team
   * that called it in. Sending everyone everything and filtering in the client would put a UAV's
   * entire value inside the untrusted half of the system (§4.16).
   */
  Streaks: 142,
  /**
   * Grenades in flight and smoke on the ground (M11 Gate B, §6.8, §8.24).
   *
   * Broadcast rather than per recipient — a grenade is a physical object with no secrets, and
   * unlike a UAV's contacts there is nothing about it one team may know and the other may not.
   * The *consumption* differs per client, though, and that is the client's own business: your
   * own grenade in this list is a correction to something you predicted, and everybody else's
   * is the only copy you have.
   */
  Projectiles: 143,
  /**
   * A hash of this tick's mode state, for the §7 divergence checker.
   *
   * Sent **last** in the tick's send order, after every channel that describes mode state, so a
   * client has applied all of tick N before being asked what it thinks tick N looked like. Sent
   * any earlier it would compare against a client holding tick N-1 and cry wolf on every sample.
   */
  StateHash: 144,
  /**
   * What the server decided about a cheat code (playtest round 4, F14).
   *
   * Carries the **outcome** and the seat's whole entitlement mask. The outcome is the half that
   * cannot be inferred: a refusal and a revoke both leave the mask without the bit, and a player
   * who cannot tell those apart retypes the code and reports it twice.
   *
   * The mask is here as well as in the snapshot's owner block deliberately — this message is the
   * *answer*, and it must be complete on its own so the pause screen can say what happened
   * without waiting for a snapshot tick it may not receive while paused.
   */
  Cheats: 145,
  /**
   * The scoreboard, as state (M13 Phase B, bug 4.3).
   *
   * The full row set with a serial. Not delta-encoded: the set is bounded at `MAX_SCORE_ROWS`
   * rows of ~30 bytes, which is smaller than one full snapshot, and a delta scheme needs the ack
   * ring the snapshot has — so instead the server sends it only when it has changed since this
   * seat last received it, no more than four times a second, and once every two seconds
   * regardless so a frame lost under `--net bad` is corrected without an ack.
   */
  Scoreboard: 146,
} as const;

/**
 * Why a handshake was refused.
 *
 * A code, not a string, and deliberately coarse. S4.16 forbids returning internals to a
 * client; "the server is full" is all a rejected connection is entitled to know.
 */
export const RejectCode = {
  BadVersion: 1,
  ServerFull: 2,
  Malformed: 3,
  RateLimited: 4,
  MatchOver: 5,
} as const;

// -- limits (S4.16) ----------------------------------------------------------
//
// Every one of these is a cap on something a hostile client controls. They are here rather
// than at the call site so the whole attack surface can be read in one place.

/** Largest frame the server will accept. Anything bigger drops the connection unread. */
export const MAX_CLIENT_FRAME_BYTES = 1024;

/** Largest frame the server will produce. Sized for a full snapshot of 18 entities. */
export const MAX_SERVER_FRAME_BYTES = 8192;

/** Messages per second per connection before the connection is dropped. */
export const MAX_MESSAGES_PER_SEC = 240;

/**
 * Largest batch the server will decode. A protocol ceiling, not the client's send size.
 */
export const MAX_COMMANDS_PER_BATCH = 16;

/**
 * How many commands a client actually sends each tick: the newest plus three older ones.
 *
 * Sized from what it has to survive. Four consecutive dropped frames is 67 ms of total
 * blackout; at the 2% loss S7 asks us to test under, the chance of that is about one in six
 * million, and any link losing four in a row has problems this cannot paper over.
 *
 * It started at sixteen, which was measured and found to be waste: at 13 bytes a command and
 * 60 batches a second that is **17.4 KB/s upstream against 4.8 KB/s down** — a client
 * uploading three and a half times what it downloads, to guard against a burst of loss that
 * would disconnect it anyway. Four brings upstream to roughly 5 KB/s and loses nothing
 * measurable.
 */
export const COMMAND_REDUNDANCY = 4;

/** Simultaneous connections from one IP — the visitor's, and an IPv6 /64 as one. */
export const MAX_CONNECTIONS_PER_IP = 4;

/**
 * Simultaneous connections from everybody (security audit 2026-10-04, S6).
 *
 * Two instances of `MAX_PLAYERS` seats is twenty players; the rest is room for handshakes,
 * reconnects inside their grace and spectators. Generous to a full server, and a ceiling on what
 * any number of addresses can make the process hold.
 */
export const MAX_CONNECTIONS = 64;

/** Players in a match (S4.9: one match instance, 10 connected clients). */
export const MAX_PLAYERS = 10;

/** How long a connection may go silent before it is assumed dead, ms. */
export const CLIENT_TIMEOUT_MS = 10_000;

/** How long a connection has to complete its handshake before it is dropped, ms. */
export const HANDSHAKE_TIMEOUT_MS = 5_000;

/**
 * How long a seated player may send no real input before the seat is freed, ms (security audit
 * 2026-10-04, S6). `IDLE_KICK_SECONDS` overrides it on the server; 0 turns it off.
 *
 * A client that only pings is connected for ever, and ten seats is a small room to hold with
 * abandoned tabs. Five minutes is far past any real pause — a debrief, a ballot, a death — and
 * short enough that a room fills back up.
 */
export const IDLE_KICK_MS = 300_000;

/** How long before the disconnect the player is warned, ms. */
export const IDLE_WARNING_MS = 30_000;

/**
 * The `Bye` reason an idle disconnect is sent with, and the one the client must not dial back
 * in after (S6).
 *
 * A string the two halves agree on, as `#rw` is, rather than a new field: every other `Bye` from
 * the server is a lost connection the client is right to retry, and this is the one that is the
 * server's decision about the player. Without it the client's reconnect would put the idle tab
 * straight back into a seat, and five minutes later do it again.
 */
export const BYE_IDLE = 'idle';

/**
 * The reconnect token's length, bytes (M11 Gate B, playtest round 4, F8).
 *
 * **This is a capability, and the whole of its security is that it cannot be guessed.** Anyone
 * holding one takes the seat it names, so 128 bits of CSPRNG output and nothing derived: not a
 * counter, not a `playerId`, not a hash of a name and a tick — every one of those is guessable
 * by somebody who can watch a few connections.
 *
 * It is looked up by exact match in a `Map` rather than compared byte by byte, which is what
 * keeps the comparison free of a timing side channel without a constant-time routine nobody
 * would remember to use.
 *
 * Sixteen bytes rather than thirty-two because of what it protects and for how long: one seat,
 * in one match, for `RECONNECT_GRACE_MS`, on a server that mints a fresh one for every
 * connection. It is not a password and it is never stored anywhere durable.
 */
export const RECONNECT_TOKEN_BYTES = 16;

/**
 * How long a seat is held for a player who has dropped, ms (F8).
 *
 * Shared rather than server-only because both sides reason about it: the server decides whether
 * a returning token is still good, and the client is the thing that tells the player how long
 * they have. A client quoting a different number from the one being enforced would be a
 * read-out that lies in exactly the situation it exists for — the same argument `MAX_REWIND_MS`
 * is here for.
 *
 * **Thirty seconds**, sized against what it is actually for. A page reload is two to five
 * seconds and a wifi blip is five to twenty; a laptop lid is minutes and is not a case this
 * covers. The cost of a longer window is a seat reserved for somebody who has genuinely gone,
 * with a bot playing it — which is a worse outcome for the eight people still in the match than
 * a lost seat is for the one who left.
 *
 * Deliberately longer than `CLIENT_TIMEOUT_MS`: the grace starts when the server *notices* the
 * drop, and for an unclean disconnect that is up to ten seconds after it happened.
 */
export const RECONNECT_GRACE_MS = 30_000;

/**
 * How far from the server's current tick a command may claim to be, in ticks.
 *
 * Generous enough for a 500 ms link plus a jitter buffer, tight enough that a client cannot
 * claim to be simulating a minute in the future and have its commands parked in a buffer.
 */
export const MAX_TICK_SKEW = 120;

/**
 * Lag compensation cap, ms (S4.13).
 *
 * Shared rather than server-only because both sides reason about it: the server clamps to it,
 * and the client's rewind panel has to show whether a given player's link is past it. A
 * client displaying a different cap from the one being enforced would be a read-out that lies
 * in exactly the situation it exists for.
 */
export const MAX_REWIND_MS = 200;

/**
 * Snapshots each side keeps per connection, so a late ack can still be a delta baseline.
 *
 * Shared because it is one ring held twice: the server's of what it sent, and the client's of what
 * it decoded. A client keeping fewer would be sent deltas against a snapshot it had thrown away.
 */
export const BASELINE_HISTORY = 32;

// -- quantisation (S4.12) ----------------------------------------------------

/**
 * Positions to the centimetre, as `int16`.
 *
 * S4.12 asks for *"~1 cm"*. `int16` at 1 cm covers +/-327.67 m; the largest map is 72 m
 * across, so the range is not a constraint and the two bytes are.
 */
export const POS_SCALE = 100;

/** Velocities to the centimetre per second, as `int16`. +/-327 m/s covers any fall. */
export const VEL_SCALE = 100;

/** Angles to 16 bits over a full turn: 2*pi/65536 = 0.0055 deg, far below aim resolution. */
const ANGLE_SCALE = 65536 / (Math.PI * 2);

/**
 * Pitch is clamped to +/-89 deg by `InputCommand` (S4.2), so it gets a narrower, finer mapping
 * than yaw rather than sharing the wrapping one: half the range at the same bit count is half
 * the quantisation error on the axis where a headshot lives.
 */
const PITCH_LIMIT = (89 * Math.PI) / 180;
const PITCH_SCALE = 32767 / PITCH_LIMIT;
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
export function rejectText(code: number): string {
  switch (code) {
    case RejectCode.BadVersion:
      return 'protocol version mismatch';
    case RejectCode.ServerFull:
      return 'server full';
    case RejectCode.Malformed:
      return 'malformed handshake';
    case RejectCode.RateLimited:
      return 'rate limited';
    case RejectCode.MatchOver:
      return 'match is over';
    default:
      return 'refused';
  }
}

export function quantPos(v: number): number {
  return Math.round(v * POS_SCALE);
}

export function dequantPos(v: number): number {
  return v / POS_SCALE;
}

export function quantVel(v: number): number {
  return Math.round(v * VEL_SCALE);
}

export function dequantVel(v: number): number {
  return v / VEL_SCALE;
}

/** Radians -> `uint16`. Wraps, so no clamping is needed and no angle is unrepresentable. */
export function quantAngle(rad: number): number {
  return Math.round(rad * ANGLE_SCALE) & 0xffff;
}

export function dequantAngle(q: number): number {
  // Back to (-pi, pi], which is the range every consumer of yaw in this codebase expects.
  const a = (q & 0xffff) / ANGLE_SCALE;
  return a > Math.PI ? a - Math.PI * 2 : a;
}

export function quantPitch(rad: number): number {
  const c = rad < -PITCH_LIMIT ? -PITCH_LIMIT : rad > PITCH_LIMIT ? PITCH_LIMIT : rad;
  return Math.round(c * PITCH_SCALE);
}

export function dequantPitch(q: number): number {
  return q / PITCH_SCALE;
}

/**
 * Move axes travel as a signed byte: -1..1 in 1/127 steps.
 *
 * Exposed as its own pair rather than inlined at the two call sites, because prediction has
 * to apply the identical rounding — see `quantiseCommandInPlace`.
 */
export function quantMove(v: number): number {
  const r = Math.round(v * 127);
  return r < -127 ? -127 : r > 127 ? 127 : r;
}

export function dequantMove(q: number): number {
  return q / 127;
}

/**
 * Round a command's fields to exactly what the wire will carry.
 *
 * **The client must predict with this, not with what it sampled.** This was a real and
 * genuinely subtle bug, and it is the last thing standing between a working prediction and
 * S8.4's "zero mispredictions".
 *
 * A command is quantised on the way out: yaw to 16 bits, pitch to 16, the move axes to a byte
 * each. The server therefore simulates `dequant(quant(x))`, while a client that predicted
 * with its raw sampled `x` simulated something very slightly different. The error per tick is
 * around 1e-5 m — far too small to see, and far too small to trip any sane epsilon on its own.
 *
 * But it does not cancel. A player turning steadily accumulates the same-signed yaw error
 * every tick, and the positional divergence grows without bound between corrections. Measured
 * with a client turning at 0.004 rad/tick: p50 misprediction of **14 cm** at zero added
 * latency, on a link with no loss and no jitter, with the count refusing to fall below a few
 * dozen per run no matter what else was fixed.
 *
 * Quantising at sample time makes client and server simulate byte-identical commands, which
 * is the only version of "the same command" that means anything across a wire.
 */
export function quantiseCommandInPlace(cmd: {
  moveX: number;
  moveZ: number;
  yaw: number;
  pitch: number;
}): void {
  cmd.moveX = dequantMove(quantMove(cmd.moveX));
  cmd.moveZ = dequantMove(quantMove(cmd.moveZ));
  cmd.yaw = dequantAngle(quantAngle(cmd.yaw));
  cmd.pitch = dequantPitch(quantPitch(cmd.pitch));
}
//#endregion
