import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { cacheHeaders, createCache, createRateLimiter } from '../src/entrypoints/server';

describe('cache', () => {
  test('set and get', () => {
    const cache = createCache();
    cache.set('key1', { data: 'hello' }, 60);

    expect(cache.get('key1')).toEqual({ data: 'hello' });
  });

  test('returns null for missing key', () => {
    const cache = createCache();
    expect(cache.get('nonexistent')).toBeNull();
  });

  test('expires after maxAge', async () => {
    const cache = createCache();
    cache.set('short', 'value', 0.1);

    expect(cache.get('short')).toBe('value');
    await Bun.sleep(150);
    expect(cache.get('short')).toBeNull();
  });

  test('invalidate by prefix', () => {
    const cache = createCache();
    cache.set('users:1', 'alice', 60);
    cache.set('users:2', 'bob', 60);
    cache.set('posts:1', 'post', 60);

    cache.invalidate('users');

    expect(cache.get('users:1')).toBeNull();
    expect(cache.get('users:2')).toBeNull();
    expect(cache.get('posts:1')).toBe('post');
  });

  test('clear removes all', () => {
    const cache = createCache();
    cache.set('a', 1, 60);
    cache.set('b', 2, 60);
    cache.clear();

    expect(cache.get('a')).toBeNull();
    expect(cache.get('b')).toBeNull();
  });

  test('evicts the oldest entry when maxEntries is reached', () => {
    const cache = createCache({ maxEntries: 2 });
    cache.set('a', 1, 60);
    cache.set('b', 2, 60);
    cache.set('c', 3, 60);

    expect(cache.get('a')).toBeNull();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
  });

  test('rejects invalid capacity and TTL values', () => {
    expect(() => createCache({ maxEntries: 0 })).toThrow(/maxEntries/);
    const cache = createCache();
    expect(() => cache.set('bad', 1, Number.NaN)).toThrow(/maxAgeSeconds/);
    cache.destroy();
  });

  test('cacheHeaders formats correctly', () => {
    expect(cacheHeaders(300)).toEqual({ 'Cache-Control': 'public, max-age=300' });
    expect(cacheHeaders(60, 'private')).toEqual({
      'Cache-Control': 'private, max-age=60',
    });
  });
});

describe('rate limiter', () => {
  const config = { window: 1, max: 3 };

  afterEach(() => {
    setSystemTime();
  });

  test('allows requests within limit', () => {
    const limiter = createRateLimiter();
    try {
      expect(limiter.check('user:1', config)).toBe(true);
      expect(limiter.check('user:1', config)).toBe(true);
      expect(limiter.check('user:1', config)).toBe(true);
    } finally {
      limiter.destroy();
    }
  });

  test('blocks after limit exceeded', () => {
    const limiter = createRateLimiter();
    try {
      limiter.check('user:2', config);
      limiter.check('user:2', config);
      limiter.check('user:2', config);

      expect(limiter.check('user:2', config)).toBe(false);
    } finally {
      limiter.destroy();
    }
  });

  test('different keys are independent', () => {
    const limiter = createRateLimiter();
    try {
      limiter.check('a', config);
      limiter.check('a', config);
      limiter.check('a', config);

      expect(limiter.check('a', config)).toBe(false);
      expect(limiter.check('b', config)).toBe(true);
    } finally {
      limiter.destroy();
    }
  });

  test('tokens refill over time', async () => {
    const limiter = createRateLimiter();
    const fastConfig = { window: 0.2, max: 2 };
    try {
      limiter.check('refill', fastConfig);
      limiter.check('refill', fastConfig);
      expect(limiter.check('refill', fastConfig)).toBe(false);

      await Bun.sleep(250);
      expect(limiter.check('refill', fastConfig)).toBe(true);
    } finally {
      limiter.destroy();
    }
  });

  test('remaining count', () => {
    const limiter = createRateLimiter();
    try {
      expect(limiter.remaining('new', config)).toBe(3);

      limiter.check('new', config);
      expect(limiter.remaining('new', config)).toBe(2);
    } finally {
      limiter.destroy();
    }
  });

  test('sweeping preserves partial balances until the refill boundary', () => {
    const timer = spyOn(globalThis, 'setInterval');
    const swept = createRateLimiter();
    try {
      const tick = timer.mock.calls[0]?.[0];
      if (typeof tick !== 'function') throw new Error('Missing sweep callback');
      const start = 1_000_000;
      for (const window of [5, 3600, 86400]) {
        const key = String(window);
        const policy = { window, max: 8 };
        setSystemTime(start);
        for (let i = 0; i < 4; i++) swept.check(key, policy);
        setSystemTime(start - 1000);
        tick();
        expect(swept.remaining(key, policy)).toBe(4);
        for (const elapsed of [
          250 * window,
          500 * window - 1,
          500 * window,
          501 * window,
        ]) {
          setSystemTime(start - 1000 + elapsed);
          tick();
          expect(swept.remaining(key, policy)).toBe(
            Math.min(8, Math.floor(4 + (8 * elapsed) / (1000 * window))),
          );
        }
      }
      const deny = { max: 0, window: 86400 };
      expect(swept.check('zero', deny)).toBe(false);
      tick();
      expect(swept.check('zero', deny)).toBe(false);
    } finally {
      swept.destroy();
      timer.mockRestore();
    }
  });

  test('recovered keys free capacity before forced eviction of the least recently checked bucket', () => {
    const timer = spyOn(globalThis, 'setInterval');
    const limiter = createRateLimiter();
    try {
      const tick = timer.mock.calls[0]?.[0];
      if (typeof tick !== 'function') throw new Error('Missing sweep callback');
      const slow = { max: 1, window: 86400 };
      setSystemTime(1_000_000);
      limiter.check('keep', slow);
      limiter.check('evict', slow);
      limiter.check('short', { max: 1, window: 1 });
      for (let i = 0; i < 99_997; i++) limiter.check(String(i), slow);
      setSystemTime(1_001_000);
      tick();
      limiter.check('fits', slow);
      expect(limiter.check('keep', slow)).toBe(false);
      limiter.check('overflow', slow);
      expect(limiter.remaining('evict', slow)).toBe(1);
      expect(limiter.remaining('keep', slow)).toBe(0);
    } finally {
      limiter.destroy();
      timer.mockRestore();
    }
  });

  test('token bucket enforces burst max at one instant and refills continuously within the window', () => {
    const timer = spyOn(globalThis, 'setInterval');
    const clear = spyOn(globalThis, 'clearInterval');
    const swept = createRateLimiter();
    const control = createRateLimiter();
    const pair = [swept, control];
    try {
      const tick = timer.mock.calls[0]?.[0];
      if (typeof tick !== 'function') throw new Error('Missing sweep callback');
      expect(timer.mock.calls[0]?.[1]).toBe(60_000);

      // Compare a fast and a slow refill with and without the real sweep.
      // A slow bucket is still almost empty after six minutes of inactivity.
      const start = Date.UTC(2026, 11, 8, 12);
      for (const policy of [
        { window: 60, max: 60 },
        { window: 3600, max: 10 },
      ]) {
        const key = String(policy.window);
        const stepMs = (policy.window * 1000) / policy.max;
        setSystemTime(start);
        for (const limiter of pair) {
          for (let i = 0; i < policy.max; i++)
            expect(limiter.check(key, policy)).toBe(true);
          expect(limiter.remaining(key, policy)).toBe(0);
          expect(limiter.check(key, policy)).toBe(false);
        }

        // Initial burst + max - 1 refills on [0, window). Both admit exactly
        // 119 requests in a minute or 19 in an hour, with no second burst.
        let allowed = policy.max;
        for (let step = 1; step < policy.max; step++) {
          setSystemTime(start + step * stepMs);
          tick();
          expect(pair.map((l) => l.remaining(key, policy))).toEqual([1, 1]);
          if (swept.check(key, policy)) allowed++;
          expect(swept.check(key, policy)).toBe(false);
          expect(control.check(key, policy)).toBe(true);
          expect(control.check(key, policy)).toBe(false);
        }
        expect(allowed).toBe(policy.max === 60 ? 119 : 19);
      }
    } finally {
      swept.destroy();
      control.destroy();
      timer.mockRestore();
      const cleared = clear.mock.calls.length;
      clear.mockRestore();
      expect(cleared).toBe(2);
    }
  });

  test('backward clock step re-anchors without subtracting tokens or stalling subsequent refill', () => {
    const limiter = createRateLimiter();
    const perMinute = { window: 60, max: 60 };
    const start = Date.UTC(2026, 11, 8, 12, 5, 0, 0);
    setSystemTime(new Date(start));
    try {
      for (let i = 0; i < 60; i += 1) {
        expect(limiter.check('clock', perMinute)).toBe(true);
      }
      expect(limiter.remaining('clock', perMinute)).toBe(0);

      // Clock jumps backward by 10 seconds: tokens stay at 0 (never negative) and lastRefill re-anchors.
      setSystemTime(new Date(start - 10_000));
      expect(limiter.remaining('clock', perMinute)).toBe(0);
      expect(limiter.check('clock', perMinute)).toBe(false);

      // 1 second after the backward jump (still 9 seconds before `start`), refill has resumed.
      setSystemTime(new Date(start - 9_000));
      expect(limiter.remaining('clock', perMinute)).toBe(1);
      expect(limiter.check('clock', perMinute)).toBe(true);
      expect(limiter.check('clock', perMinute)).toBe(false);
    } finally {
      limiter.destroy();
      setSystemTime();
    }
  });

  test('rejects invalid window/max fail-closed and treats max: 0 as deny-all', () => {
    const limiter = createRateLimiter();
    try {
      for (const bad of [
        { window: 0, max: 10 },
        { window: -1, max: 10 },
        { window: Number.NaN, max: 10 },
        { window: Number.POSITIVE_INFINITY, max: 10 },
        { window: 10, max: -1 },
        { window: 10, max: Number.NaN },
        { window: 10, max: Number.POSITIVE_INFINITY },
      ]) {
        expect(() => limiter.check('bad', bad)).toThrow(RangeError);
        expect(() => limiter.remaining('bad', bad)).toThrow(RangeError);
      }

      const denyAll = { window: 60, max: 0 };
      const start = Date.UTC(2026, 11, 8, 12, 10, 0, 0);
      setSystemTime(new Date(start));
      expect(limiter.remaining('zero', denyAll)).toBe(0);
      expect(limiter.check('zero', denyAll)).toBe(false);
      // Advance clock so refill runs with elapsed > 0 and still yields 0 (no NaN fail-open).
      setSystemTime(new Date(start + 60_000));
      expect(limiter.check('zero', denyAll)).toBe(false);
      expect(limiter.remaining('zero', denyAll)).toBe(0);

      // Fractional max reports whole tokens on both fresh and tracked buckets.
      expect(limiter.remaining('frac', { window: 10, max: 2.5 })).toBe(2);
      expect(limiter.check('frac', { window: 10, max: 2.5 })).toBe(true);
      expect(limiter.remaining('frac', { window: 10, max: 2.5 })).toBe(1);
    } finally {
      limiter.destroy();
      setSystemTime();
    }
  });
});
