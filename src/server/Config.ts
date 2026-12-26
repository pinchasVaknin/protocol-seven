// ========================================== IMPORTS =========================================== \\
//#region Imports
import { isBotDifficulty, type BotDifficulty } from '../shared/ai/DifficultyTiers';
import { NET_PERFECT, parseConditions, type NetConditions } from '../shared/net/NetSim';
import { IDLE_KICK_MS, MAX_CONNECTIONS, MAX_CONNECTIONS_PER_IP } from '../shared/net/Protocol';
import { VOTE_CYCLE_CONFIG, type VoteCycleConfig } from '../shared/net/Skirmish';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/**
 * Server configuration, from the environment (M10, S4.9 and S6.6).
 *
 * S4.9: *"The server address is **configuration**, injected at build or runtime. Never
 * hardcoded."* S6.6 extends that to the port and the tick rate. So every operational number
 * lives here, is read once at boot, and is echoed into the log so a misconfigured deploy is
 * visible in the first three lines rather than after an afternoon of wondering why nobody
 * can connect.
 *
 * Defaults are chosen so `npm run serve` works on a developer machine with no environment at
 * all, and so nothing in the defaults is unsafe if it reaches production unchanged.
 */

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly mapId: string;
  readonly modeId: string;
  readonly bots: number;
  readonly seed: number;

  /**
   * The map rotation (M10, playtest round 2).
   *
   * A dedicated server that stops when its match ends is not a dedicated server — it is a
   * one-shot that happens to listen on a port. Before this existed, `GameServer` never so
   * much as *asked* whether the match was over: the flow reached `MATCH_END`, the header
   * carried `SFlag.MatchOver` forever, and every connected client sat on the final banner
   * until somebody restarted the process.
   *
   * `MAP_ROTATION=mp_foundry,mp_depot`. Defaults to whatever `MAP` is, which makes the
   * default behaviour "restart the same map" rather than "rotate to a map the operator did
   * not ask for".
   */
  readonly mapRotation: readonly string[];
  /** `MODE_ROTATION`, walked in step with the map rotation. Defaults to `MODE`. */
  readonly modeRotation: readonly string[];
  /**
   * Seconds the final scoreboard is held before the next match starts.
   *
   * Long enough to read the result and for a client to show its summary screen; short enough
   * that an empty server is not idle for a minute at a time. Zero restarts immediately, which
   * is what the soak runs want.
   */
  readonly matchEndHoldSeconds: number;
  /**
   * Snapshots per second (S4.12: 20-30, decoupled from the 60 Hz sim).
   *
   * **`DEFAULT_SNAPSHOT_HZ` below is the only place to change it**; the client is told the rest.
   * Default 30 since 2026-12-26. At 30 Hz an interval is 33 ms, so the 100 ms interpolation
   * delay S4.12 asks for holds three of them: two snapshots in a row can be late before a body
   * has nothing to be drawn between, where 20 Hz ran dry on the second. It was 20 while the
   * server had a tenth of a CPU to send them with. `SNAPSHOT_HZ=20` puts it back without a build.
   */
  readonly snapshotHz: number;
  /** How far in the past clients render remote entities, ms (S4.12). */
  readonly interpolationDelayMs: number;
  readonly tlsCertPath: string | undefined;
  readonly tlsKeyPath: string | undefined;
  /**
   * Directory of built client files to serve over the same port (`STATIC_DIR`).
   *
   * Defaults to `dist`, which is where `vite build` puts the client — so a managed host that
   * runs `npm run build && npm start` gets the page and the socket on one origin with no
   * configuration at all. See `WsServerOptions.staticDir` for why that matters.
   *
   * Set it to an empty string to serve nothing, which is the right answer behind a reverse
   * proxy that is already serving the client itself.
   */
  readonly staticDir: string;
  /** Server-side condition simulation, applied to every outbound link (S7). */
  readonly conditions: NetConditions;
  /** Emit one metrics record every this many seconds. Zero disables it. */
  readonly metricsSeconds: number;
  /**
   * A tick that takes longer than this many milliseconds gets a log line saying which part of it
   * did (`SlowTick.ts`). Zero turns it off. The budget is 16.7 ms, so 25 is a tick that was
   * clearly late, not one that merely used its time.
   */
  readonly slowTickMs: number;
  /**
   * Turn lag compensation off (S8.6).
   *
   * Exists so the value of rewind can be **measured** rather than asserted. S4.13 justifies
   * the whole system with an estimate — half a metre of miss at 60 ms RTT — and the honest
   * way to report on that is to run the identical hit test with this set and compare. It is
   * a diagnostic switch, not a gameplay option, and the server logs loudly when it is on.
   */
  readonly rewindDisabled: boolean;

  // -- M11: the skirmish flow -------------------------------------------------

  /**
   * Bots in the permanent warmup arena (§6.3: 2-3).
   *
   * Three by default. Two is the brief's floor and leaves a lone player duelling a pair; four
   * starts to crowd the greybox room, which is a weapon range rather than an arena.
   */
  readonly warmupBots: number;
  /**
   * How hard the bots are, everywhere this process makes any (`BOT_DIFFICULTY`, F1).
   *
   * `RECRUIT`, `REGULAR`, `HARDENED`, `VETERAN`, or `MIX` for the map's authored spread, which
   * is the default and is what every match has run since M3. The four tiers have existed in
   * `shared/ai/DifficultyTiers.ts` since M3 and until this session nothing outside a debug panel
   * could reach them: the one allocation site named `'MIX'` as a literal, and so did the arena.
   *
   * It governs **both** instances this process runs — the ballot's live match and the permanent
   * warmup arena — because they are one operator's answer to one question, and a room whose bots
   * are harder than the match they are waiting for would be a room that lies about the server.
   */
  readonly botDifficulty: BotDifficulty;
  /**
   * How long `READY_WAIT` waits on a client's background build before starting without it
   * (§4.18, §6.5), ms.
   *
   * §4.18: *"A server that waits indefinitely on one slow client is a server that is stuck."*
   *
   * **Twenty seconds, and it is paired with the client's per-frame build budget.** The two are
   * one decision: the client spends `MapBuildQueue`'s budget per frame, which delivers roughly
   * 300 ms of build per second at 60 FPS and 150 ms/s at 30, so a two-second map build lands in
   * 7-13 s of wall time. A timeout below that fires on healthy machines and sends every
   * transition down the §4.18 loading-screen path — which is exactly what the first value, 8 s,
   * did.
   *
   * It is still a bound, which is what §4.18 actually requires: a client that has genuinely
   * stalled costs itself a loading screen after twenty seconds rather than costing everybody
   * the match.
   */
  readonly readyTimeoutMs: number;
  /** From the end of the map vote to the start of the match: every client's loading pictures. */
  readonly openingHoldMs: number;
  /** Seconds the debrief is held before everybody returns (§6.9 said 12-15 s; M18's choreography asked for 30). */
  readonly summaryHoldSeconds: number;
  /**
   * Wrap the allocator in `FaultyMatchAllocator` (§4.17, §8.14).
   *
   * Diagnostic only, and the server says so loudly at boot. With it off, the shipping
   * allocator runs with nothing in front of it.
   */
  readonly faultInjection: boolean;
  /**
   * Vote phase durations (§4.20), overridable for the harness.
   *
   * ## Shortening these is a documented hazard, not a free speed-up
   *
   * Handover Tier 2 §C, on a bug found by a browser and missed by a harness: *"A harness that
   * shortens a timer to go faster can shorten past the bug it exists to find. Run at least one
   * pass at real timings."* The M11 case is exactly that shape — a 6 s countdown reached a
   * match inside a 10 s session timeout every time, and the 30 s lobby that broke it never
   * ran.
   *
   * So they are configurable, because a 100-cycle leak run at 60 s a cycle is 100 minutes and
   * the thing it measures has nothing to do with the clock — and every run that uses a short
   * cycle **says so in its report**, and at least one pass is always run at the shipped values.
   */
  readonly voteCycle: VoteCycleConfig;
  /**
   * Shorten every live match's round, seconds. Zero uses each mode's authored length.
   *
   * Harness only, and it shortens **both** match clocks together — see
   * `ModeDeps.roundSecondsOverride` for why there are two and what happens when only one moves.
   */
  readonly matchRoundSeconds: number;

  /**
   * End a live match at this score instead of the mode's authored one. Zero uses the authored.
   *
   * Harness only, and the sibling of `matchRoundSeconds` (BACKLOG #42). It exists because
   * every harness match ends on **time** — the round override guarantees it — and the one
   * defect that needs a match ending **on a kill** could not be reproduced without a limit a
   * run can actually reach.
   *
   * A mode whose authored limit is 0 means "no limit" and is left alone; see
   * `ModeDeps.scoreLimitOverride`.
   */
  readonly matchScoreLimit: number;

  // -- playtest round 4: cheat codes (F14) ------------------------------------

  /**
   * Honour the cheat codes that change the simulation (`CHEATS_ENABLED`, F14).
   *
   * **Off by default, and that default is the feature.** `SPEC[]1` to `SPEC[]4` and `MO951357`
   * ask for invulnerability, invisibility, noclip and thirty unearned kills — every one of them
   * a thing a client must never be able to grant itself, which is why the code is a *request*
   * and this flag is the answer. With it off the server refuses every one and says so; the
   * client is told, because a cheat that is silent when refused is a bug that gets reported
   * twice.
   *
   * It does not gate `DEBUG666`. That code decides a client surface and nothing about the
   * simulation, so it is authored by the client for itself — see `CHEAT_LOCAL` in
   * `shared/cheats/Cheats.ts`. Gating it here would make the debug overlay unreachable against
   * a deployed server, which is precisely where PLAN.md's "needs a browser" lists send somebody
   * to read the NetPanel.
   *
   * Logged loudly at boot when it is on, in the same shape as `faultInjection`: an operator who
   * left it set should find out in the first three lines rather than from a scoreboard.
   */
  readonly cheatsEnabled: boolean;

  // -- the door (security audit 2026-10-04, part 3) ------------------------------------------

  /**
   * `CLIENT_IP_HEADER`: the request header a platform's proxy writes the visitor's address into,
   * lower-cased; empty to count connections by the socket's peer.
   *
   * **Render: `cf-connecting-ip`** (set in `render.yaml`). Every request there arrives from
   * Render's own proxy, so without it the per-address cap counts the proxy rather than the
   * player. Believed only from a private or loopback peer — see `ClientAddress.resolveClientIp`.
   * Behind nginx or Caddy on the same host, whichever header that proxy sets (`x-real-ip`).
   * Leave it empty when the process faces the internet directly.
   */
  readonly clientIpHeader: string;
  /** `MAX_CONNECTIONS`: sockets open at once from everybody. Defaults to 64. */
  readonly maxConnections: number;
  /** `MAX_CONNECTIONS_PER_IP`: sockets from one address (an IPv6 /64). Defaults to 4. */
  readonly maxConnectionsPerIp: number;
  /**
   * `ALLOWED_ORIGINS`: comma-separated exact origins (`https://play.example.com`) whose pages may
   * open a socket here besides this server's own and loopback. Empty for the one-origin
   * deployment, where the page and the socket share a host and nothing needs listing.
   */
  readonly allowedOrigins: readonly string[];
  /**
   * `IDLE_KICK_SECONDS`: a seated player who sends no real input for this long is disconnected,
   * and their seat is not held (security audit S6). Defaults to 300; 0 turns it off.
   */
  readonly idleKickSeconds: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/**
 * How many times a second every player is told where everybody is.
 *
 * Change it here, or set `SNAPSHOT_HZ` on the host for the same thing without a build. Nothing
 * else follows it by hand: the server and the client both work the rest out. Use 20, 30 or 60.
 */
const DEFAULT_SNAPSHOT_HZ = 30;
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
export function loadConfig(env: Record<string, string | undefined>): ServerConfig {
  const conditionSpec = env['NET_SIM'] ?? '';
  const parsed = conditionSpec === '' ? NET_PERFECT : parseConditions(conditionSpec);

  const mapId = env['MAP'] ?? 'mp_foundry';
  const modeId = env['MODE'] ?? 'TDM';

  return {
    mapRotation: listOr(env['MAP_ROTATION'], [mapId]),
    modeRotation: listOr(env['MODE_ROTATION'], [modeId]),
    matchEndHoldSeconds: intOr(env['MATCH_END_HOLD_SECONDS'], 12, 0, 300),
    // Binds every interface by default. The process is expected to sit behind a reverse
    // proxy or a tunnel (S6.6), and binding loopback-only by default would make the
    // documented deployment silently not work.
    host: env['HOST'] ?? '0.0.0.0',
    port: intOr(env['PORT'], 8080, 1, 65535),
    mapId,
    // S6 scopes this milestone to TDM on Foundry. It is configuration rather than a
    // constant because the *server* has no reason to hardcode it and M11 adds the rest.
    modeId,
    bots: intOr(env['BOTS'], 8, 0, 16),
    seed: intOr(env['SEED'], 1, 0, 0x7fff_ffff),
    snapshotHz: wholeTickRate(intOr(env['SNAPSHOT_HZ'], DEFAULT_SNAPSHOT_HZ, 10, 60)),
    interpolationDelayMs: intOr(env['INTERP_MS'], 100, 0, 500),
    tlsCertPath: blankToUndefined(env['TLS_CERT']),
    tlsKeyPath: blankToUndefined(env['TLS_KEY']),
    // `??` rather than `||`: an explicitly empty STATIC_DIR means "serve nothing", and that
    // is a different instruction from "not set".
    staticDir: env['STATIC_DIR'] ?? 'dist',
    conditions: parsed ?? NET_PERFECT,
    metricsSeconds: intOr(env['METRICS_SECONDS'], 30, 0, 3600),
    slowTickMs: intOr(env['SLOW_TICK_MS'], 25, 0, 1000),
    rewindDisabled: (env['REWIND_DISABLED'] ?? '') === '1',
    warmupBots: intOr(env['WARMUP_BOTS'], 3, 0, 8),
    botDifficulty: difficultyOr(env['BOT_DIFFICULTY'], 'MIX'),
    readyTimeoutMs: intOr(env['READY_TIMEOUT_MS'], 20_000, 500, 120_000),
    openingHoldMs: intOr(env['OPENING_HOLD_MS'], 10_000, 0, 60_000),
    // Thirty since M18 (it was 14): the debrief's choreography rests at eight seconds and the
    // XP cadence plays after it, and the human wanted twenty seconds of board after that.
    summaryHoldSeconds: intOr(env['SUMMARY_HOLD_SECONDS'], 30, 1, 90),
    faultInjection: (env['FAULT_INJECTION'] ?? '') === '1',
    voteCycle: {
      playSeconds: intOr(env['PLAY_SECONDS'], VOTE_CYCLE_CONFIG.playSeconds, 1, 600),
      modeVoteSeconds: intOr(env['MODE_VOTE_SECONDS'], VOTE_CYCLE_CONFIG.modeVoteSeconds, 1, 120),
      mapVoteSeconds: intOr(env['MAP_VOTE_SECONDS'], VOTE_CYCLE_CONFIG.mapVoteSeconds, 1, 120),
    },
    matchRoundSeconds: intOr(env['MATCH_ROUND_SECONDS'], 0, 0, 3600),
    matchScoreLimit: intOr(env['MATCH_SCORE_LIMIT'], 0, 0, 1000),
    cheatsEnabled: (env['CHEATS_ENABLED'] ?? '') === '1',
    // Security audit 2026-10-04, part 3. See the fields' own notes above.
    clientIpHeader: (env['CLIENT_IP_HEADER'] ?? '').trim().toLowerCase(),
    maxConnections: intOr(env['MAX_CONNECTIONS'], MAX_CONNECTIONS, 1, 10_000),
    maxConnectionsPerIp: intOr(env['MAX_CONNECTIONS_PER_IP'], MAX_CONNECTIONS_PER_IP, 1, 1000),
    allowedOrigins: listOr(env['ALLOWED_ORIGINS'], []),
    idleKickSeconds: intOr(env['IDLE_KICK_SECONDS'], IDLE_KICK_MS / 1000, 0, 86_400),
  };
}

/**
 * Settings that are wrong for a server real players use, one sentence each (security audit
 * 2026-10-04, S13).
 *
 * Every one is a legitimate diagnostic or a deliberate choice somewhere — the harnesses set half of
 * them on purpose — so none refuses to boot. What they had in common was that a production server
 * running with one said so, if at all, in a clause of a long info line. `serve.ts` writes each of
 * these as its own warning at boot, before the listener opens, prefixed so a log search finds them.
 *
 * `env` is read for one fact `ServerConfig` does not carry: whether this is Render, which sets
 * `RENDER=true` on every service. There, an empty `CLIENT_IP_HEADER` means every player is counted
 * as Render's proxy (part 3), and a service created by hand from the dashboard does not read the
 * `render.yaml` that sets it.
 */
export function productionHazards(cfg: ServerConfig, env: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  if (cfg.cheatsEnabled) {
    out.push('CHEATS_ENABLED=1 — any player can type god mode, invisibility, free cam and thirty free kills.');
  }
  if (cfg.faultInjection) {
    out.push('FAULT_INJECTION=1 — the match allocator can be made to stall and fail.');
  }
  if (cfg.rewindDisabled) {
    out.push('REWIND_DISABLED=1 — lag compensation is off; every shot is judged against where targets are now.');
  }
  if (cfg.conditions.latencyMs > 0 || cfg.conditions.jitterMs > 0 || cfg.conditions.lossPct > 0) {
    out.push('NET_SIM is set — every player is given artificial latency, jitter or loss.');
  }
  if (cfg.idleKickSeconds === 0) {
    out.push('IDLE_KICK_SECONDS=0 — an abandoned tab keeps its seat for as long as it stays open.');
  }
  if ((env['RENDER'] ?? '') === 'true' && cfg.clientIpHeader === '') {
    out.push(
      "running on Render without CLIENT_IP_HEADER — every player is counted as Render's proxy, so " +
        'the per-address cap refuses real players and four sockets lock everybody out. Set ' +
        'CLIENT_IP_HEADER=cf-connecting-ip.',
    );
  }
  return out;
}

/** Whether any timing knob has been turned down. Reported by every harness run. */
export function usesShortenedTimings(cfg: ServerConfig): boolean {
  return (
    cfg.voteCycle.playSeconds !== VOTE_CYCLE_CONFIG.playSeconds ||
    cfg.voteCycle.modeVoteSeconds !== VOTE_CYCLE_CONFIG.modeVoteSeconds ||
    cfg.voteCycle.mapVoteSeconds !== VOTE_CYCLE_CONFIG.mapVoteSeconds ||
    cfg.matchRoundSeconds > 0 ||
    cfg.matchScoreLimit > 0
  );
}

/** One line describing the whole configuration, for the boot log. */
export function describeConfig(cfg: ServerConfig): string {
  const tls = cfg.tlsCertPath !== undefined ? 'wss (direct TLS)' : 'ws (terminate TLS upstream)';
  const rotation =
    cfg.mapRotation.length > 1 || cfg.modeRotation.length > 1
      ? `, rotation ${cfg.modeRotation.join('/')} on ${cfg.mapRotation.join('/')}`
      : '';
  return (
    `${cfg.host}:${cfg.port} ${tls}, skirmish flow, ` +
    `arena with ${cfg.warmupBots} bots at ${cfg.botDifficulty}, seed ${cfg.seed}, ` +
    `${cfg.snapshotHz} Hz snapshots, ` +
    `${cfg.interpolationDelayMs}ms interpolation, ` +
    `${cfg.readyTimeoutMs}ms ready timeout, ${cfg.summaryHoldSeconds}s summary hold, ` +
    // Which address the per-address cap counts is the one fact about the door a deploy most
    // needs to see: on Render, "the peer" means every player is counted as the proxy.
    `${cfg.maxConnections} sockets (${cfg.maxConnectionsPerIp} per address, by ` +
    `${cfg.clientIpHeader === '' ? 'the peer' : `the ${cfg.clientIpHeader} header`})` +
    (cfg.allowedOrigins.length > 0 ? `, origins ${cfg.allowedOrigins.join(' ')}` : '') +
    (cfg.idleKickSeconds > 0 ? `, idle seats freed after ${cfg.idleKickSeconds}s` : ', IDLE KICK OFF') +
    (cfg.faultInjection ? ', FAULT INJECTION ON' : '') +
    // Same shape and the same reason as fault injection: a diagnostic left on in production is
    // something an operator has to be able to see without reading the environment back.
    (cfg.cheatsEnabled ? ', CHEAT CODES ENABLED' : '') +
    // The batch harnesses still drive a single match from `MAP`/`MODE`, so the rotation is
    // still described when it is set — it just no longer governs the dedicated server.
    (rotation === '' ? '' : ` (harness rotation${rotation})`)
  );
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * The rate the server will really send at: a snapshot goes out every whole number of ticks.
 *
 * 60, 30, 20, 15, 12 and 10 are exact. Anything between comes out as its neighbour — 40 is 30 —
 * and is reported as that, so the boot line never names a rate nobody is getting.
 */
function wholeTickRate(hz: number): number {
  return Math.round(60 / Math.round(60 / hz));
}

function intOr(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.round(n);
  // Clamped rather than rejected: a deploy with `PORT=99999` should come up on a usable
  // port and say so, not refuse to start at three in the morning.
  return i < min ? min : i > max ? max : i;
}

/**
 * A bot difficulty, or the fallback.
 *
 * Case-insensitive and **clamped rather than rejected**, the same way `intOr` treats a port:
 * `BOT_DIFFICULTY=veteran` and `BOT_DIFFICULTY=VETERAN` are the same instruction, and a typo
 * comes up on the authored spread with the boot line saying so rather than refusing to start at
 * three in the morning. The rotation is the opposite case and is validated — see `listOr` — for
 * the reason given there: a bad map id breaks at the first rotation, hours later.
 */
function difficultyOr(raw: string | undefined, fallback: BotDifficulty): BotDifficulty {
  if (raw === undefined || raw.trim() === '') return fallback;
  const upper = raw.trim().toUpperCase();
  return isBotDifficulty(upper) ? upper : fallback;
}

function blankToUndefined(raw: string | undefined): string | undefined {
  return raw === undefined || raw.trim() === '' ? undefined : raw;
}

/**
 * A comma-separated list, or the fallback.
 *
 * Entries are **not** validated against the registry here. `findMap` throws on an unknown id,
 * and it should: a rotation naming a map that does not exist is a deploy that will break at
 * the first rotation, and the honest place to find that out is boot. See `GameServer`, which
 * resolves the whole rotation once at construction for exactly that reason.
 */
function listOr(raw: string | undefined, fallback: readonly string[]): readonly string[] {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return parts.length === 0 ? fallback : parts;
}
//#endregion
