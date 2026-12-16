/**
 * What a slow server tick spent its time on, as one log line.
 *
 * The loop's own warning, `stalled 140ms; skipped 8 tick(s)`, says only that the server fell
 * behind. It is written after fifteen ticks in a row have run and the loop is still late, so
 * it cannot tell one enormous tick from fifteen ordinary-sized ones that each ran over, and it
 * names no cause. Production stalls on Crownstone that recurred every 46 seconds (log of
 * 2026-12-15) could not be diagnosed from it, and a local run with `--trace-gc` showed 2-5 ms
 * collections, far too short to be the cause. This is the measurement that was missing: when a
 * tick runs long, say which part of it did.
 *
 * Pure, so the format and the rate limit are tested without a server.
 */

/** Where one tick's milliseconds went. The three `live*` parts are inside `liveMs`. */
export interface SlowTickPhases {
  /** Reading every socket into the input buffers. */
  readonly drainMs: number;
  /** The arena's whole step. */
  readonly warmupMs: number;
  /** The running match's whole step. */
  readonly liveMs: number;
  /** Of that: the simulation, bots and players. */
  readonly liveSimMs: number;
  /** Of that: building and sending the snapshots and every channel beside them. */
  readonly liveSnapshotMs: number;
  /** Of that: the event batch. */
  readonly liveEventsMs: number;
  /** The vote, the allocator, readiness, migration. */
  readonly flowMs: number;
  /** Releasing held packets, timeouts, reaping, and the metrics line when it is due. */
  readonly flushMs: number;
}

const WINDOW_MS = 60_000;

const one = (ms: number): string => ms.toFixed(1);

/** One line for one tick: `slow tick 62900: 74.1 ms = drain 0.4 + warmup 0.1 + live 72.0 (...) + ...`. */
export function describeSlowTick(tick: number, totalMs: number, p: SlowTickPhases): string {
  return (
    `slow tick ${tick}: ${one(totalMs)} ms = drain ${one(p.drainMs)} + warmup ${one(p.warmupMs)}` +
    ` + live ${one(p.liveMs)} (sim ${one(p.liveSimMs)}, snapshots ${one(p.liveSnapshotMs)},` +
    ` events ${one(p.liveEventsMs)}) + flow ${one(p.flowMs)} + flush ${one(p.flushMs)}`
  );
}

/**
 * Decides which ticks get a line.
 *
 * A threshold, and a ceiling per minute: a server that is slow on every tick must not write a
 * log line sixty times a second, which would make the log the next thing to be slow.
 */
export class SlowTickReporter {
  private readonly thresholdMs: number;
  private readonly perMinute: number;
  private windowStart = 0;
  private inWindow = 0;
  private held = 0;

  /** `thresholdMs` of 0 turns it off. */
  constructor(thresholdMs: number, perMinute = 20) {
    this.thresholdMs = thresholdMs;
    this.perMinute = perMinute;
  }

  get enabled(): boolean {
    return this.thresholdMs > 0;
  }

  /**
   * Whether a tick of `totalMs` is over the threshold. The caller asks this first so that a
   * fast tick, which is nearly all of them, never builds the `SlowTickPhases` record.
   */
  isSlow(totalMs: number): boolean {
    return this.thresholdMs > 0 && totalMs > this.thresholdMs;
  }

  /** The line to write for this tick, or null when it was fast, or the minute's lines are used up. */
  check(nowMs: number, tick: number, totalMs: number, phases: SlowTickPhases): string | null {
    if (this.thresholdMs <= 0 || totalMs <= this.thresholdMs) return null;
    if (nowMs - this.windowStart >= WINDOW_MS) {
      this.windowStart = nowMs;
      this.inWindow = 0;
    }
    if (this.inWindow >= this.perMinute) {
      this.held++;
      return null;
    }
    this.inWindow++;
    const line = describeSlowTick(tick, totalMs, phases);
    if (this.held === 0) return line;
    const held = this.held;
    this.held = 0;
    return `${line} (${held} more held back since the last line)`;
  }
}
