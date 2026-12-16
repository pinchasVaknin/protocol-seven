import { describe, expect, it } from 'vitest';
import { SlowTickReporter, describeSlowTick, type SlowTickPhases } from './SlowTick';

const PHASES: SlowTickPhases = {
  drainMs: 0.41,
  warmupMs: 0.12,
  liveMs: 72.04,
  liveSimMs: 55.2,
  liveSnapshotMs: 15.03,
  liveEventsMs: 1.1,
  flowMs: 0.2,
  flushMs: 1.04,
};

describe('describing a slow tick', () => {
  it('names the tick, the total and every part of it', () => {
    const line = describeSlowTick(62900, 74.1, PHASES);
    expect(line).toBe(
      'slow tick 62900: 74.1 ms = drain 0.4 + warmup 0.1 + live 72.0 (sim 55.2, snapshots 15.0, events 1.1) + flow 0.2 + flush 1.0',
    );
  });
});

describe('deciding which ticks to report', () => {
  it('reports nothing when the threshold is zero', () => {
    const r = new SlowTickReporter(0);
    expect(r.enabled).toBe(false);
    expect(r.check(0, 1, 500, PHASES)).toBeNull();
  });

  it('says which ticks are slow without building anything', () => {
    expect(new SlowTickReporter(25).isSlow(25)).toBe(false);
    expect(new SlowTickReporter(25).isSlow(25.5)).toBe(true);
    expect(new SlowTickReporter(0).isSlow(900)).toBe(false);
  });

  it('reports nothing for a tick inside the threshold, and something for one over it', () => {
    const r = new SlowTickReporter(25);
    expect(r.enabled).toBe(true);
    expect(r.check(0, 1, 25, PHASES)).toBeNull();
    expect(r.check(1, 2, 25.1, PHASES)).toContain('slow tick 2:');
  });

  it('holds a burst to twenty lines a minute, and says how many it held back', () => {
    const r = new SlowTickReporter(25, 20);
    let lines = 0;
    for (let i = 0; i < 50; i++) if (r.check(i * 100, i, 40, PHASES) !== null) lines++;
    expect(lines).toBe(20);
    const next = r.check(60_500, 99, 40, PHASES);
    expect(next).not.toBeNull();
    expect(next).toContain('30 more held back');
  });

  it('starts counting again after a minute', () => {
    const r = new SlowTickReporter(25, 2);
    expect(r.check(0, 1, 40, PHASES)).not.toBeNull();
    expect(r.check(1, 2, 40, PHASES)).not.toBeNull();
    expect(r.check(2, 3, 40, PHASES)).toBeNull();
    expect(r.check(60_001, 4, 40, PHASES)).not.toBeNull();
  });

  it('does not mention held-back lines when none were', () => {
    const r = new SlowTickReporter(25, 2);
    expect(r.check(0, 1, 40, PHASES)).not.toContain('held back');
  });
});
