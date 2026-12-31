import { describe, expect, test } from 'bun:test';
import {
  type ConfigReloaderError,
  type ConfigReloaderOptions,
  type ConfigSourceReading,
  DEFAULT_CONFIG_UPDATE_TIMEOUT_MS,
  startConfigReloader,
} from '../src/entrypoints/service-host';
import { expectTimerRejection } from './support/timer-refusal';

type Update = NonNullable<ConfigReloaderOptions<string, string>['update']>;

/** A service whose config is a word; every call it gets is told in `events`. */
async function service(
  update: Update | undefined,
  options: Partial<ConfigReloaderOptions<string, string>> = {},
) {
  const events: string[] = [];
  const errors: ConfigReloaderError[] = [];
  let reading: ConfigSourceReading<string> = {
    state: 'valid',
    config: 'v1',
    digest: 'v1',
  };
  let handles = 0;
  const reloader = await startConfigReloader<string, string>({
    source: { read: () => reading, watch: () => () => undefined },
    start(config) {
      handles += 1;
      events.push(`start h${handles} ${config}`);
      return `h${handles}`;
    },
    stop(handle) {
      events.push(`stop ${handle}`);
    },
    onReload: (digest) => events.push(`reload ${digest}`),
    onError: (error) => errors.push(error),
    ...(update && {
      update(handle, change) {
        events.push(`update ${handle} ${change.previous}>${change.next}`);
        return update(handle, change);
      },
    }),
    ...options,
  });
  return {
    reloader,
    events,
    errors,
    set(config: string): Promise<void> {
      reading = { state: 'valid', config, digest: config };
      return reloader.triggerReload();
    },
  };
}

describe('update of a config reloader', () => {
  test('a config that was applied in place keeps the handle and becomes the active one', async () => {
    const it = await service(() => 'applied');
    await it.set('v2');
    await it.set('v2');
    expect(it.events).toEqual(['start h1 v1', 'update h1 v1>v2', 'reload v2']);
    expect(it.reloader.status()).toMatchObject({
      state: 'running',
      activeDigest: 'v2',
      reloads: 1,
      failedReloads: 0,
      hasActiveHandle: true,
    });
    await it.set('v3');
    expect(it.events.slice(3)).toEqual(['update h1 v2>v3', 'reload v3']);
    await it.reloader.shutdown();
    expect(it.events.slice(5)).toEqual(['stop h1']);
    expect(it.errors).toEqual([]);
  });

  test('restart stops the handle and starts another, as without update', async () => {
    const asked = await service(() => 'restart');
    const plain = await service(undefined);
    for (const it of [asked, plain]) await it.set('v2');
    const restarted = ['start h1 v1', 'stop h1', 'start h2 v2', 'reload v2'];
    expect(asked.events.filter((event) => !event.startsWith('update'))).toEqual(
      restarted,
    );
    expect(plain.events).toEqual(restarted);
    expect(asked.errors).toEqual([]);
    for (const it of [asked, plain]) await it.reloader.shutdown();
  });

  test('a start that fails after an update goes back to the config applied last', async () => {
    const started: string[] = [];
    const it = await service(
      (_handle, { next }) => (next === 'v3' ? 'restart' : 'applied'),
      {
        start(config) {
          started.push(config);
          if (config === 'v3') throw new Error('port is taken');
          return config;
        },
      },
    );
    await it.set('v2');
    await it.set('v3');
    expect(started).toEqual(['v1', 'v3', 'v2']);
    expect(it.reloader.status()).toMatchObject({ state: 'running', activeDigest: 'v2' });
    expect(it.errors.map(({ phase }) => phase)).toEqual(['start']);
    await it.reloader.shutdown();
  });

  test('an update that throws or passes updateTimeoutMs restarts the service with the new config', async () => {
    let signal: AbortSignal | undefined;
    const failing: Update[] = [
      () => {
        throw new Error('half applied');
      },
      () => Promise.reject(new Error('half applied')),
      (_handle, change) => {
        signal = change.signal;
        return new Promise(() => undefined);
      },
    ];
    for (const update of failing) {
      const it = await service(update, { updateTimeoutMs: 20 });
      await it.set('v2');
      expect(it.events.slice(2)).toEqual(['stop h1', 'start h2 v2', 'reload v2']);
      expect(it.errors.map(({ phase, digest }) => [phase, digest])).toEqual([
        ['update', 'v2'],
      ]);
      expect(it.reloader.status()).toMatchObject({
        state: 'running',
        activeDigest: 'v2',
      });
      await it.reloader.shutdown();
    }
    expect(signal?.aborted).toBe(true);
    expect(DEFAULT_CONFIG_UPDATE_TIMEOUT_MS).toBe(10_000);
    await expectTimerRejection(
      service(() => 'applied', { updateTimeoutMs: 0 }),
      'updateTimeoutMs',
      0,
    );
  });

  test('a handle that failed to update and to stop does not pass for one with the previous config', async () => {
    let stops = 0;
    const events: string[] = [];
    const it = await service(
      () => {
        throw new Error('half applied');
      },
      {
        start(config) {
          events.push(`start ${config}`);
          return config;
        },
        stop() {
          stops += 1;
          if (stops === 1) throw new Error('busy');
          events.push('stop');
        },
      },
    );
    await it.set('v2');
    expect(it.errors.map(({ phase }) => phase)).toEqual(['update', 'stop']);
    expect(it.reloader.status()).toMatchObject({
      state: 'degraded',
      activeDigest: null,
      hasActiveHandle: true,
    });
    await it.set('v1');
    expect(events).toEqual(['start v1', 'stop', 'start v1']);
    expect(it.events).toEqual(['update v1 v1>v2', 'reload v1']);
    expect(it.reloader.status()).toMatchObject({ state: 'running', activeDigest: 'v1' });
    await it.reloader.shutdown();
  });

  test('a shutdown during an update stops the handle after it, whatever it answers', async () => {
    for (const end of ['applied', 'restart', 'throw'] as const) {
      const gate = Promise.withResolvers<'applied' | 'restart'>();
      const it = await service(() => gate.promise);
      const reload = it.set('v2');
      await Bun.sleep(5);
      const closed = it.reloader.shutdown({ gracePeriodMs: 5_000 });
      await Bun.sleep(5);
      expect(it.events).toEqual(['start h1 v1', 'update h1 v1>v2']);
      if (end === 'throw') gate.reject(new Error('half applied'));
      else gate.resolve(end);
      expect((await closed).outcome).toBe('clean');
      await reload;
      expect(it.events.slice(2)).toEqual(['stop h1']);
      expect(it.reloader.status()).toMatchObject({
        state: 'closed',
        hasActiveHandle: false,
      });
    }
  });

  test('a forced shutdown aborts the update and stops the handle once', async () => {
    let signal: AbortSignal | undefined;
    const it = await service((_handle, change) => {
      signal = change.signal;
      return new Promise(() => undefined);
    });
    const reload = it.set('v2');
    await Bun.sleep(5);
    expect(await it.reloader.shutdown({ gracePeriodMs: 20 })).toMatchObject({
      outcome: 'forced',
      reason: 'deadline',
    });
    await reload;
    expect(signal?.aborted).toBe(true);
    expect(it.events.slice(2)).toEqual(['stop h1']);
    expect(it.errors).toEqual([]);
  });
});
