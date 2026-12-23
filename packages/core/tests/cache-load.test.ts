import { afterEach, expect, expectTypeOf, setSystemTime, test } from 'bun:test';
import { getEventListeners } from 'node:events';
import { createCache } from '../src/entrypoints/server';

const fresh = { maxAgeSeconds: 1 };
afterEach(() => setSystemTime());

test('zero maxAgeSeconds and a pre-aborted signal do not reuse an old load', async () => {
  const cache = createCache<string>();
  const signal = AbortSignal.abort();
  let calls = 0;
  const load = () => String(++calls);
  try {
    await expect(
      cache.getOrLoad('x', load, { signal, maxAgeSeconds: 0 }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await cache.getOrLoad('x', load, { maxAgeSeconds: 0 })).toBe('1');
    expect(await cache.getOrLoad('x', load, fresh)).toBe('2');
    await expect(cache.getOrLoad('x', load, { maxAgeSeconds: NaN })).rejects.toThrow(
      'maxAgeSeconds',
    );
  } finally {
    cache.destroy();
  }
});

test('coalesces 100 callers per cache and key from successful completion until exact expiry', async () => {
  const cache = createCache<{ version: number } | null>();
  const other = createCache<number>();
  const snapshot = Promise.withResolvers<{ version: number }>();
  let calls = 0;
  const read = () =>
    cache.getOrLoad(
      'catalog',
      () => {
        calls++;
        return snapshot.promise;
      },
      fresh,
    );
  const burst = () => Promise.all(Array.from({ length: 100 }, read));
  try {
    setSystemTime(1000);
    const first = burst();
    expect(calls).toBe(1);
    expect(await other.getOrLoad('catalog', () => 2, fresh)).toBe(2);
    expect(await cache.getOrLoad('other', () => null, fresh)).toBeNull();
    expect(cache.lookup('other')).toEqual({ hit: true, value: null });
    expect(cache.lookup('missing')).toEqual({ hit: false });
    const invalid = () => {
      // @ts-expect-error a loader cannot supply a different snapshot type
      return cache.getOrLoad('catalog', async () => 3, fresh);
    };
    expect(invalid).toBeFunction();
    setSystemTime(5000);
    snapshot.resolve({ version: 1 });
    expectTypeOf(first).toEqualTypeOf<Promise<Array<{ version: number } | null>>>();
    expect(await first).toEqual(Array(100).fill({ version: 1 }));
    setSystemTime(5999);
    await read();
    expect(calls).toBe(1);
    setSystemTime(6000);
    await burst();
    expect(calls).toBe(2);
  } finally {
    cache.destroy();
    other.destroy();
  }
});

test('maxEntries fences late success and failure across eviction, replacement and invalidation', async () => {
  for (const action of ['prefix', 'clear', 'evict', 'set']) {
    for (const reject of [false, true]) {
      const cache = createCache<number>({ maxEntries: 1 });
      const old = Promise.withResolvers<number>();
      const next = Promise.withResolvers<number>();
      const key = 'catalog:en';
      let oldSignal: AbortSignal | undefined;
      const first = cache.getOrLoad(
        key,
        (signal) => {
          oldSignal = signal;
          return old.promise;
        },
        fresh,
      );
      if (action === 'prefix') cache.invalidate('catalog:');
      if (action === 'clear') cache.clear();
      if (action === 'evict') cache.set('other', 7, 1);
      if (action === 'set') cache.set(key, 9, 1);
      expect(oldSignal?.aborted).toBe(true);
      if (action === 'evict') {
        await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      }
      const read = () => cache.getOrLoad(key, () => next.promise, fresh);
      const replacement = read();
      if (reject) old.reject(new Error('old'));
      else old.resolve(1);
      await Promise.resolve();
      const follower = cache.getOrLoad(key, () => 42, fresh);
      next.resolve(2);
      const expected = action === 'set' ? 9 : 2;
      if (action !== 'evict') expect(await first).toBe(expected);
      expect(await replacement).toBe(expected);
      expect(await follower).toBe(expected);
      expect(cache.get(key)).toBe(expected);
      cache.destroy();
    }
  }
});

test('invalidation transparently coalesces waiting readers onto one fresh load with a retry bound', async () => {
  const cache = createCache<number>({ maxLoads: 1 });
  const signals: AbortSignal[] = [];
  const pending: Array<PromiseWithResolvers<number>> = [];
  const loader = (signal: AbortSignal) => {
    signals.push(signal);
    const deferred = Promise.withResolvers<number>();
    signal.addEventListener('abort', () => deferred.reject(signal.reason), {
      once: true,
    });
    pending.push(deferred);
    return deferred.promise;
  };
  try {
    const burst = Promise.all(
      Array.from({ length: 50 }, () => cache.getOrLoad('catalog', loader, fresh)),
    );
    expect(pending).toHaveLength(1);
    cache.clear();
    expect(signals[0]?.aborted).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(pending).toHaveLength(2);
    pending[1]?.resolve(7);
    expect(await burst).toEqual(Array(50).fill(7));

    // Cascading invalidations beyond the bound stop cleanly with AbortError and zero leaked listeners.
    cache.clear();
    const controller = new AbortController();
    const doomed = cache.getOrLoad('storm', loader, {
      ...fresh,
      signal: controller.signal,
    });
    for (let i = 0; i < 4; i++) {
      cache.clear();
      await Promise.resolve();
      await Promise.resolve();
    }
    await expect(doomed).rejects.toMatchObject({ name: 'AbortError' });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    // Capacity and waiters are clean for subsequent reads.
    expect(await cache.getOrLoad('storm', () => 99, fresh)).toBe(99);
  } finally {
    cache.destroy();
  }
});

test('maxWaiters detaches individual callers and maxLoads counts abandoned work until settlement', async () => {
  const cache = createCache<number>({ maxWaiters: 2, maxLoads: 2 });
  const first = new AbortController();
  const last = new AbortController();
  const pending = Promise.withResolvers<number>();
  const signals: AbortSignal[] = [];
  const loader = (signal: AbortSignal) => {
    signals.push(signal);
    return pending.promise;
  };
  const a = cache.getOrLoad('a', loader, { ...fresh, signal: first.signal });
  const b = cache.getOrLoad('a', loader, { ...fresh, signal: last.signal });
  await expect(cache.getOrLoad('a', loader, fresh)).rejects.toThrow('maxWaiters');
  first.abort();
  await expect(a).rejects.toMatchObject({ name: 'AbortError' });
  expect(signals[0]?.aborted).toBe(false);
  const c = cache.getOrLoad('c', loader, fresh);
  last.abort();
  await expect(b).rejects.toMatchObject({ name: 'AbortError' });
  expect(signals[0]?.aborted).toBe(true);
  for (const ctl of [first, last])
    expect(getEventListeners(ctl.signal, 'abort')).toHaveLength(0);
  for (let i = 0; i < 200; i++)
    await expect(cache.getOrLoad(String(i), loader, fresh)).rejects.toThrow('maxLoads');
  expect(signals).toHaveLength(2);
  pending.resolve(3);
  expect(await c).toBe(3);
  expect(cache.get('a')).toBeNull();
  expect(await cache.getOrLoad('a', () => 5, fresh)).toBe(5);
  cache.destroy();
});

test('loadTimeoutMs and destroy release waiters without admitting late writes', async () => {
  for (const destroy of [false, true]) {
    const cache = createCache<number>({ loadTimeoutMs: 15 });
    const pending = Promise.withResolvers<number>();
    const controller = new AbortController();
    const read = cache.getOrLoad('a', () => pending.promise, {
      ...fresh,
      signal: controller.signal,
    });
    if (destroy) cache.destroy();
    await expect(read).rejects.toMatchObject({
      name: destroy ? 'AbortError' : 'TimeoutError',
    });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    pending.resolve(4);
    await Promise.resolve();
    expect(cache.get('a')).toBeNull();
    if (destroy)
      await expect(cache.getOrLoad('a', () => 3, fresh)).rejects.toThrow('destroy');
    cache.destroy();
  }
});

test('only explicit stale readers share one refresh and failures never move the stale boundary', async () => {
  const cache = createCache<number>();
  const stale = { ...fresh, staleWhileRevalidateSeconds: 1 };
  const refresh = Promise.withResolvers<number>();
  let calls = 0;
  const read = () =>
    cache.getOrLoad(
      'k',
      () => {
        calls++;
        return refresh.promise;
      },
      stale,
    );
  setSystemTime(1000);
  await expect(
    cache.getOrLoad(
      'k',
      async () => {
        throw new Error('retry');
      },
      fresh,
    ),
  ).rejects.toThrow('retry');
  expect(await cache.getOrLoad('k', () => 1, stale)).toBe(1);
  setSystemTime(2000);
  expect(cache.lookup('k')).toEqual({ hit: false });
  expect(await Promise.all([read(), read()])).toEqual([1, 1]);
  expect(calls).toBe(1);
  const strict = cache.getOrLoad('k', () => 5, fresh);
  refresh.reject(new Error('offline'));
  await expect(strict).rejects.toThrow('offline');
  setSystemTime(3000);
  expect(await cache.getOrLoad('k', () => 2, stale)).toBe(2);
  setSystemTime(4000);
  expect(await cache.getOrLoad('k', () => 3, fresh)).toBe(3);
  cache.destroy();
});
