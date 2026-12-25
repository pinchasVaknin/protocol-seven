/**
 * The dedicated server's entry point (M10, S4.9 and S6.6).
 *
 * Separate from `main.ts`, which is the M9 headless *harness* — that one runs matches as fast
 * as it can and exits with a result. This one listens, and does not stop. They share every
 * line of simulation and nothing else, and conflating them would mean a flag deciding whether
 * the process is a long-lived service or a batch job.
 *
 * ```bash
 *   PORT=8080 npm run serve
 * ```
 *
 * Everything else comes from the environment (`Config.ts`), because S4.9 requires the address
 * to be injected rather than hardcoded and there is no reason for the port, the map or the
 * tick rate to be different in that respect.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';
import { installClock } from '../shared/core/Clock';
import { logger } from '../shared/core/Log';
import { describeConditions } from '../shared/net/NetSim';
import { PROTOCOL_VERSION } from '../shared/net/Protocol';
import { loadConfig, productionHazards, type ServerConfig } from './Config';
import { Server } from './Server';
import { watchGc } from './GcWatch';
import { installServerLogging, metric } from './log';
import { nodeClock } from './NodeClock';
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
async function main(): Promise<number> {
  const cfg = loadConfig(process.env);
  installRuntime();

  const log = logger('server');
  /**
   * One warning per setting that is wrong for real players (security audit S13), before the
   * listener opens. Each is a deliberate choice somewhere, so none stops the boot.
   */
  const hazards = productionHazards(cfg, process.env);
  logBoot(log, cfg, hazards);
  emitBootMetric(cfg, hazards);

  /**
   * Construction bakes every map (§4.19), so this line is where the boot bake time is spent —
   * before the listener opens and therefore before any client can be affected by it.
   */
  const server = new Server(cfg);

  try {
    await server.start();
  } catch (err) {
    log.error(`failed to listen on ${cfg.host}:${cfg.port} — ${errText(err)}`);
    return 1;
  }

  installSignalHandlers(server, log);
  installLastResort(log);
  // The same switch as the slow-tick line: SLOW_TICK_MS=0 turns both off.
  if (cfg.slowTickMs > 0) watchGc();

  // Resolves only on shutdown; the loop keeps the process alive.
  return new Promise<number>(() => {
    /* never resolves — the server runs until a signal stops it */
  });
}

/**
 * The clock and the log sink, before anything simulates.
 *
 * `nowMs()` throws rather than falling back, deliberately — a process that silently used a
 * wrong clock would be a process whose every measurement is wrong. JSON whenever stdout is not
 * a TTY, because a redirected log is being read by something.
 */
function installRuntime(): void {
  installClock(nodeClock);
  installServerLogging(process.stdout.isTTY === true ? 'text' : 'json', 'info');
}

/** The boot lines a human reads: what this build is, and what is unsafe about this run. */
function logBoot(log: ReturnType<typeof logger>, cfg: ServerConfig, hazards: readonly string[]): void {
  log.info(`PROTOCOL SEVEN dedicated server — node ${process.version}, protocol v${PROTOCOL_VERSION}.`);
  log.info(`build ${buildCommit()}.`);
  if (!isIdle(cfg.conditions)) {
    log.warn(`NET_SIM active on every outbound link: ${describeConditions(cfg.conditions)}`);
  }
  // Each hazard is a line of its own with the same prefix, so it cannot hide in the long
  // description below.
  for (const hazard of hazards) log.warn(`UNSAFE FOR PRODUCTION: ${hazard}`);
}

/**
 * Which build this is, as the host told us at deploy time.
 *
 * Render sets `RENDER_GIT_COMMIT` and Railway `RAILWAY_GIT_COMMIT_SHA`; other hosts set one of
 * the others, and a local run has none and says so. It is on the boot line because *"is the fix
 * actually deployed?"* has cost this project a full round of debugging more than once — a log you
 * cannot date to a commit is a log you cannot trust, and the answer is one environment variable
 * away.
 */
function buildCommit(): string {
  const env = process.env;
  const sha =
    env['RENDER_GIT_COMMIT'] ??
    env['RAILWAY_GIT_COMMIT_SHA'] ??
    env['GIT_COMMIT'] ??
    env['SOURCE_VERSION'] ??
    env['COMMIT_SHA'];
  return sha === undefined || sha === '' ? 'unknown (no commit in the environment)' : sha.slice(0, 12);
}

/** The same boot, as one record a log search or an alert can count. */
function emitBootMetric(cfg: ServerConfig, hazards: readonly string[]): void {
  metric('server', 'boot', {
    node: process.version,
    pid: process.pid,
    commit: buildCommit(),
    protocol: PROTOCOL_VERSION,
    host: cfg.host,
    port: cfg.port,
    warmupBots: cfg.warmupBots,
    seed: cfg.seed,
    snapshotHz: cfg.snapshotHz,
    interpMs: cfg.interpolationDelayMs,
    readyTimeoutMs: cfg.readyTimeoutMs,
    openingHoldMs: cfg.openingHoldMs,
    summaryHoldSeconds: cfg.summaryHoldSeconds,
    faultInjection: cfg.faultInjection,
    tls: cfg.tlsCertPath !== undefined,
    netSim: describeConditions(cfg.conditions),
    // The same list as the warnings, as data, for a log search or an alert to count.
    hazards,
    ...collectorShape(),
  });
}

/**
 * What V8 decided to do with this machine's memory, on the boot line (2026-12-20).
 *
 * Written because an experiment could not be read. The free instance logs major collections of
 * 93.7-100.1 ms where a developer box logs none at all, and `NODE_OPTIONS` in `render.yaml` now
 * asks for a bigger young generation on the theory that V8 sizes it down inside 512 MB. There
 * was no way to tell from the outside whether the flag was received, let alone whether it
 * changed anything — so the boot line now says.
 *
 * **`newSpaceMb` is what is committed right now, not the ceiling.** V8 exposes no maximum for
 * the semi-space, and new space grows into its limit under load, so at boot this reads small on
 * any machine. It is here to be compared against the same field once the process has been
 * running, and against the same line on a box whose collections are cheap.
 */
function collectorShape(): Record<string, unknown> {
  const heap = getHeapStatistics();
  const newSpace = getHeapSpaceStatistics().find((space) => space.space_name === 'new_space');
  return {
    nodeOptions: process.env['NODE_OPTIONS'] ?? '',
    heapLimitMb: round(heap.heap_size_limit),
    newSpaceMb: newSpace === undefined ? -1 : round(newSpace.space_size),
    rssMb: round(process.memoryUsage().rss),
  };
}

/** Bytes as whole megabytes, which is the only precision any of these is read at. */
function round(bytes: number): number {
  return Math.round(bytes / 1048576);
}

/**
 * Graceful shutdown.
 *
 * A process manager sends `SIGTERM` on restart and deploy (S6.6). Closing the sessions first
 * means every connected client gets a `Bye` with a reason and can say so, rather than a socket
 * that simply stops — which a client cannot distinguish from a network failure and would sit in
 * a reconnect loop over.
 */
function installSignalHandlers(server: Server, log: ReturnType<typeof logger>): void {
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${signal} — shutting down.`);
    void server.stop().then(() => process.exit(0));
    // If a socket refuses to close, do not hang a deploy on it.
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

/**
 * The last line of defence (S4.16: *"malformed input must never crash the server"*).
 *
 * Every decode path is already total, and this is the belt to that braces: an unexpected throw
 * anywhere is logged with its stack **to our log** and the process keeps running. Nothing here
 * ever reaches a client. Node's default for an unhandled rejection is to terminate, and on an
 * internet-facing process that is a denial-of-service vector.
 */
function installLastResort(log: ReturnType<typeof logger>): void {
  process.on('uncaughtException', (err) => {
    log.error(`uncaught: ${err.stack ?? err.message}`);
  });
  process.on('unhandledRejection', (reason) => {
    log.error(`unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
  });
}

function isIdle(c: { latencyMs: number; jitterMs: number; lossPct: number }): boolean {
  return c.latencyMs <= 0 && c.jitterMs <= 0 && c.lossPct <= 0;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
//#endregion

// =================================== MODULE INITIALISATION ==================================== \\
//#region Module Initialisation
main().then(
  (code) => {
    if (code !== 0) process.exit(code);
  },
  (err: unknown) => {
    process.stderr.write(`fatal: ${errText(err)}\n`);
    process.exit(1);
  },
);
//#endregion
