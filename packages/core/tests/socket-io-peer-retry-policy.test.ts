import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import { ioOptions, reportPeerFailure } from '../src/browser/socket-io-connection';
import { createSocketIOClient as createRootSocketIOClient } from '../src/entrypoints';
import { loadOnDemand } from './support/load-on-demand';
import { shaped } from './support/narrow';
import { reapAfterEachTest } from './support/process-reaper';
import {
  type ConnectErrorReport,
  ROOT_ENTRY,
  runBunProbe,
  startPeerRetryServer,
  whenConnected,
} from './support/socket-io-peer-retry';

reapAfterEachTest();

describe('Socket.IO peer-load retry policy, limits, and error surface', () => {
  let server: Awaited<ReturnType<typeof startPeerRetryServer>>;

  beforeAll(async () => {
    server = await startPeerRetryServer();
  });

  afterAll(() => server.close());

  test('exhausting finite reconnectionAttempts transitions to terminal: true and allows manual connect', async () => {
    // reconnectionAttempts: 0 → 1 initial call, terminal immediately
    let zeroAttempts = 0;
    const zeroErrors: ConnectErrorReport[] = [];
    const zeroClient = createRootSocketIOClient({
      url: server.url,
      reconnectionDelay: 10,
      reconnectionAttempts: 0,
      peers: {
        client: () => {
          zeroAttempts += 1;
          return Promise.reject(new Error('transient chunk miss'));
        },
      },
      onConnectError: (error) => zeroErrors.push(error),
    });
    try {
      zeroClient.connect();
      await Bun.sleep(50);
      expect(zeroAttempts).toBe(1);
      expect(zeroErrors).toHaveLength(1);
      expect(zeroErrors[0]?.terminal).toBe(true);
    } finally {
      zeroClient.disconnect();
    }

    // reconnectionAttempts: 2 → 1 initial + 2 retries = 3 total calls (false, false, true)
    let attempts = 0;
    const errors: ConnectErrorReport[] = [];
    const client = createRootSocketIOClient({
      url: server.url,
      transports: ['websocket'],
      reconnectionDelay: 10,
      reconnectionDelayMax: 20,
      reconnectionAttempts: 2,
      peers: {
        client: () => {
          attempts += 1;
          // Attempts 1–3 exhaust the first cycle; attempt 4 fails transiently once
          // after manual connect() to prove retry.reset() restored the full budget;
          // attempt 5 succeeds.
          if (attempts <= 4) return Promise.reject(new Error(`chunk fail ${attempts}`));
          return loadOnDemand(() => import('socket.io-client'));
        },
      },
      onConnectError: (error) => errors.push(error),
    });
    try {
      client.connect();
      await Bun.sleep(100);
      expect(attempts).toBe(3);
      expect(errors.map((e) => e.terminal)).toEqual([false, false, true]);
      expect(client.connected).toBe(false);

      const connected = whenConnected(client);
      client.connect();
      await connected;
      expect(attempts).toBe(5);
      expect(errors.map((e) => e.terminal)).toEqual([false, false, true, false]);
      expect(client.connected).toBe(true);
    } finally {
      client.disconnect();
    }
  });

  test('backs off exponentially from reconnectionDelay to reconnectionDelayMax, including delay > delayMax and delay = 0', async () => {
    const collectPauses = async (options: {
      reconnectionDelay: number;
      reconnectionDelayMax?: number;
      reconnectionAttempts: number;
    }): Promise<number[]> => {
      const pauses: number[] = [];
      const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        (fn: (...args: unknown[]) => void, ms?: number) => {
          pauses.push(Number(ms));
          queueMicrotask(() => fn());
          return 0;
        },
      );
      const client = createRootSocketIOClient({
        url: server.url,
        ...options,
        peers: { client: () => Promise.reject(new Error('Failed to load chunk')) },
        onConnectError: () => undefined,
      });
      try {
        client.connect();
        for (let i = 0; i < 6; i++)
          await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        client.disconnect();
        timer.mockRestore();
      }
      return pauses;
    };

    expect(
      await collectPauses({
        reconnectionDelay: 100,
        reconnectionDelayMax: 350,
        reconnectionAttempts: 4,
      }),
    ).toEqual([100, 200, 350, 350]);

    expect(
      await collectPauses({
        reconnectionDelay: 500,
        reconnectionDelayMax: 150,
        reconnectionAttempts: 3,
      }),
    ).toEqual([150, 150, 150]);

    expect(
      await collectPauses({
        reconnectionDelay: 0,
        reconnectionDelayMax: 500,
        reconnectionAttempts: 3,
      }),
    ).toEqual([0, 0, 0]);

    // When reconnectionDelay > 5000 and reconnectionDelayMax is omitted, the
    // default cap aligns to reconnectionDelay instead of shrinking to 5000.
    expect(
      await collectPauses({
        reconnectionDelay: 10_000,
        reconnectionAttempts: 2,
      }),
    ).toEqual([10_000, 10_000]);
    expect(
      ioOptions({ url: server.url, reconnectionDelay: 10_000 }).reconnectionDelayMax,
    ).toBe(10_000);
  });

  test('omitting onConnectError retries transient failures silently and still throws on permanent or exhausted failures', async () => {
    const cause = new Error('peer failed');
    expect(() => reportPeerFailure({}, cause, false)).not.toThrow();
    expect(() => reportPeerFailure({}, cause, true)).toThrow(cause);

    // Transient failure with no onConnectError: retries and connects with zero unhandled rejections.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    let transientAttempts = 0;
    const recovering = createRootSocketIOClient({
      url: server.url,
      transports: ['websocket'],
      reconnectionDelay: 15,
      peers: {
        client: () => {
          transientAttempts += 1;
          if (transientAttempts === 1)
            return Promise.reject(new Error('temporary chunk error'));
          return loadOnDemand(() => import('socket.io-client'));
        },
      },
    });

    try {
      const connected = whenConnected(recovering);
      recovering.connect();
      await connected;
      expect(transientAttempts).toBe(2);
      expect(unhandled).toEqual([]);
    } finally {
      recovering.disconnect();
      process.off('unhandledRejection', onUnhandled);
    }

    // Exhausted and permanent failures with no onConnectError still surface as unhandled rejections.
    const runProbe = async (mode: 'exhausted' | 'permanent') => {
      const script = `
        import { createSocketIOClient } from ${JSON.stringify(ROOT_ENTRY)};
        const seen = [];
        process.on('unhandledRejection', (reason) => {
          seen.push(reason instanceof Error ? reason.message : String(reason));
        });
        const client = createSocketIOClient({
          url: ${JSON.stringify(server.url)},
          reconnectionDelay: 10,
          reconnectionAttempts: ${mode === 'exhausted' ? 1 : 'Infinity'},
          peers: {
            client: () => Promise.reject(new Error(${
              mode === 'exhausted'
                ? "'still offline after retries'"
                : `"Cannot find package 'socket.io-client'"`
            })),
          },
        });
        client.connect();
        await Bun.sleep(60);
        client.disconnect();
        console.log(JSON.stringify(seen));
      `;
      const run = await runBunProbe(script);
      expect(run.exitCode, run.stderr).toBe(0);
      return shaped(JSON.parse(run.stdout.trim()), z.array(z.string()));
    };

    expect(await runProbe('exhausted')).toEqual(['still offline after retries']);
    expect((await runProbe('permanent'))[0]).toContain(
      'the artifact does not contain it',
    );
  });

  test('invalid reconnectionAttempts values are refused upfront at client creation', () => {
    for (const bad of [Number.NaN, -1, 1.5, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        createRootSocketIOClient({ url: server.url, reconnectionAttempts: bad }),
      ).toThrow(RangeError);
    }
    expect(() =>
      createRootSocketIOClient({
        url: server.url,
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        reconnectionAttempts: '2',
      }),
    ).toThrow(TypeError);
  });
});
