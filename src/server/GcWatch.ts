/**
 * A log line for every garbage-collection pause long enough to be felt.
 *
 * Written to settle one question the slow-tick line (`SlowTick.ts`) cannot: whether a stall that
 * recurs every 46 seconds on the free instance is the collector. A local run with `--trace-gc`
 * showed 2-5 ms major collections on a 25-44 MB heap, which is not it, but the instance has half
 * a CPU and 512 MB, and the only way to be sure of what it does is to ask it.
 *
 * Node reports each collection to a `PerformanceObserver` of type `gc`, with its duration and
 * kind, at no cost beyond the entry itself.
 */
import { PerformanceObserver, constants } from 'node:perf_hooks';
import { nowMs } from '../shared/core/Clock';
import { logger } from '../shared/core/Log';

const log = logger('gc');

/** Pauses shorter than this are the collector doing its ordinary work and are not worth a line. */
export const GC_PAUSE_REPORT_MS = 20;

const KIND_NAMES: ReadonlyMap<number, string> = new Map([
  [constants.NODE_PERFORMANCE_GC_MAJOR, 'major'],
  [constants.NODE_PERFORMANCE_GC_MINOR, 'minor'],
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL, 'incremental'],
  [constants.NODE_PERFORMANCE_GC_WEAKCB, 'weak callbacks'],
]);

/** `gc pause 143.2 ms (major)`. A kind Node adds later is shown as its number. */
export function describeGcPause(durationMs: number, kind: number): string {
  return `gc pause ${durationMs.toFixed(1)} ms (${KIND_NAMES.get(kind) ?? `kind ${kind}`})`;
}

/** Start reporting. Returns a function that stops it. A minute holds at most twenty lines. */
export function watchGc(thresholdMs = GC_PAUSE_REPORT_MS): () => void {
  let windowStart = 0;
  let inWindow = 0;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.duration < thresholdMs) continue;
      const now = nowMs();
      if (now - windowStart >= 60_000) {
        windowStart = now;
        inWindow = 0;
      }
      if (inWindow++ >= 20) continue;
      const detail = (entry as unknown as { detail?: { kind?: number } }).detail;
      log.warn(describeGcPause(entry.duration, detail?.kind ?? -1));
    }
  });
  observer.observe({ entryTypes: ['gc'] });
  return () => observer.disconnect();
}
