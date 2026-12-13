import { describe, expect, it } from 'vitest';
import { LoadGate } from './LoadGate';

/**
 * What the gate is for: a loading screen that can be built over it, and that opens. The rule
 * worth pinning hardest is the one that keeps it from sticking shut -- a file that fails is a
 * file that is done -- because the alternative is a game that cannot be entered over a 404.
 */

/** A promise and its two switches, so a test can decide when a task lands and how. */
function deferred(): { task: Promise<void>; keep: () => void; fail: () => void } {
  let keep = (): void => undefined;
  let fail = (): void => undefined;
  const task = new Promise<void>((resolve, reject) => {
    keep = (): void => {
      resolve();
    };
    fail = (): void => {
      reject(new Error('404'));
    };
  });
  // Nothing here is allowed to be an unhandled rejection before the gate attaches.
  task.catch(() => undefined);
  return { task, keep, fail };
}

/** Let every microtask the gate's own `then` chain is sitting on keep. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe('LoadGate', () => {
  it('is open before anything is asked of it, and a bar over it is full', () => {
    const gate = new LoadGate();
    expect(gate.progress).toEqual({ done: 0, total: 0, failed: 0, ratio: 1 });
    expect(gate.outstanding).toEqual([]);
  });

  it('counts what is registered and what has landed', async () => {
    const gate = new LoadGate();
    const a = deferred();
    const b = deferred();
    gate.add('a.glb', a.task);
    gate.add('b.glb', b.task);
    expect(gate.progress.total).toBe(2);
    expect(gate.progress.done).toBe(0);
    expect(gate.outstanding).toEqual(['a.glb', 'b.glb']);

    a.keep();
    await a.task;
    await Promise.resolve();
    expect(gate.progress.done).toBe(1);
    expect(gate.progress.ratio).toBe(0.5);
    expect(gate.outstanding).toEqual(['b.glb']);
  });

  it('opens over a file that fails, and says it failed', async () => {
    const gate = new LoadGate();
    const ok = deferred();
    const gone = deferred();
    gate.add('ok.glb', ok.task);
    gate.add('gone.glb', gone.task);

    ok.keep();
    gone.fail();
    const progress = await gate.whenOpen();

    // Both are done. A gate that waited for the 404 would be a gate that never opened.
    expect(progress).toEqual({ done: 2, total: 2, failed: 1, ratio: 1 });
    expect(gate.outstanding).toEqual([]);
  });

  it('waits for a task registered while it is already waiting', async () => {
    const gate = new LoadGate();
    const first = deferred();
    const second = deferred();
    gate.add('first', first.task);

    const open = gate.whenOpen();
    gate.add('second', second.task);
    first.keep();
    // `first` landing is not the gate opening, because `second` was registered before it did.
    second.keep();

    expect(await open).toEqual({ done: 2, total: 2, failed: 0, ratio: 1 });
  });

  it('tells a listener on every settle, and stops when it is let go', async () => {
    const gate = new LoadGate();
    const seen: number[] = [];
    const stop = gate.onChange((p) => seen.push(p.done));
    const a = deferred();
    const b = deferred();
    gate.add('a', a.task);
    gate.add('b', b.task);

    a.keep();
    await settle();
    expect(seen).toEqual([1]);

    // Let go before the second lands, so the second settle reaches nobody.
    stop();
    b.keep();
    expect(await gate.whenOpen()).toEqual({ done: 2, total: 2, failed: 0, ratio: 1 });
    expect(seen).toEqual([1]);
  });
});
