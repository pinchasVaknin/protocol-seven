import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDLE_MS, ModelCache } from './ModelCache';
import type { ModelTemplate } from './MapModels';

/** A template that is only an identity: the cache never looks inside one. */
function template(name: string): ModelTemplate {
  return { meshes: [], disposables: [], name } as unknown as ModelTemplate;
}

describe('ModelCache', () => {
  let loads: string[];
  let freed: string[];
  let fail: Set<string>;
  let cache: ModelCache;

  beforeEach(() => {
    vi.useFakeTimers();
    loads = [];
    freed = [];
    fail = new Set();
    cache = new ModelCache(
      async (url) => {
        loads.push(url);
        if (fail.has(url)) throw new Error('404');
        return template(url);
      },
      (t) => void freed.push((t as unknown as { name: string }).name),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads a file once for any number of leases on it', async () => {
    const [a, b, c] = await Promise.all([cache.acquire('x'), cache.acquire('x'), cache.acquire('x')]);
    expect(loads).toEqual(['x']);
    expect(a.template).toBe(b.template);
    expect(b.template).toBe(c.template);
    expect(cache.report()).toEqual({ files: 1, leased: 1, idle: 0 });
  });

  it('frees nothing while any lease is out, and nothing at once when the last goes', async () => {
    const a = await cache.acquire('x');
    const b = await cache.acquire('x');
    a.release();
    vi.advanceTimersByTime(IDLE_MS * 5);
    expect(freed).toEqual([]);
    b.release();
    expect(freed).toEqual([]);
    expect(cache.report()).toEqual({ files: 1, leased: 0, idle: 1 });
  });

  it('frees an idle file after IDLE_MS, and not a moment before', async () => {
    (await cache.acquire('x')).release();
    vi.advanceTimersByTime(IDLE_MS - 1);
    expect(freed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(freed).toEqual(['x']);
    expect(cache.report().files).toBe(0);
  });

  it('is revived by a new lease, and the old timer does not free it under them', async () => {
    (await cache.acquire('x')).release();
    vi.advanceTimersByTime(IDLE_MS - 1);
    const again = await cache.acquire('x');
    vi.advanceTimersByTime(IDLE_MS * 3);
    expect(freed).toEqual([]);
    expect(loads).toEqual(['x']);
    again.release();
  });

  it('counts a release once however many times it is called', async () => {
    const a = await cache.acquire('x');
    const b = await cache.acquire('x');
    a.release();
    a.release();
    a.release();
    // b is still out, so the file is still leased: a double release must not have eaten its lease.
    expect(cache.report().leased).toBe(1);
    vi.advanceTimersByTime(IDLE_MS * 2);
    expect(freed).toEqual([]);
    b.release();
  });

  it('frees idle files that are not wanted and keeps the ones that are, or are leased', async () => {
    (await cache.acquire('idle-unwanted')).release();
    (await cache.acquire('idle-wanted')).release();
    const held = await cache.acquire('leased-unwanted');

    cache.evictIdleExcept(new Set(['idle-wanted']));

    expect(freed).toEqual(['idle-unwanted']);
    expect(cache.report().files).toBe(2);
    held.release();
  });

  it('forgets a file that failed, holds no lease on it, and reads it again when asked', async () => {
    fail.add('bad');
    await expect(cache.acquire('bad')).rejects.toThrow('404');
    expect(cache.report().files).toBe(0);
    fail.delete('bad');
    const lease = await cache.acquire('bad');
    expect(loads).toEqual(['bad', 'bad']);
    lease.release();
  });

  it('frees a file whose only asker let go of it the moment it landed', async () => {
    let finish = (): void => undefined;
    const slow = new ModelCache(
      async (url) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return template(url);
      },
      (t) => void freed.push((t as unknown as { name: string }).name),
    );
    const pending = slow.acquire('x');
    finish();
    (await pending).release();
    vi.advanceTimersByTime(IDLE_MS + 1);
    expect(freed).toEqual(['x']);
  });
});
