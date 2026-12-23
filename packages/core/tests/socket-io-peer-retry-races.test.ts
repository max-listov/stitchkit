import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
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

describe('Socket.IO peer-load teardown, re-entrancy, and concurrency races', () => {
  let server: Awaited<ReturnType<typeof startPeerRetryServer>>;

  beforeAll(async () => {
    server = await startPeerRetryServer();
  });

  afterAll(() => server.close());

  test('disconnect during pending peer retry cancels the timer and resets retry budget', async () => {
    let attempts = 0;
    const errors: ConnectErrorReport[] = [];
    const client = createRootSocketIOClient({
      url: server.url,
      reconnectionDelay: 40,
      reconnectionAttempts: 1,
      peers: {
        client: () => {
          attempts += 1;
          return Promise.reject(new Error(`chunk fail ${attempts}`));
        },
      },
      onConnectError: (error) => errors.push(error),
    });

    try {
      client.connect();
      await Bun.sleep(15);
      expect(attempts).toBe(1);
      expect(errors.map((e) => e.terminal)).toEqual([false]);

      client.disconnect();
      await Bun.sleep(70);
      expect(attempts).toBe(1);

      // Fresh connect() gets a reset retry budget (still 1 retry → false then true).
      client.connect();
      await Bun.sleep(90);
      expect(attempts).toBe(3);
      expect(errors.map((e) => e.terminal)).toEqual([false, false, true]);
    } finally {
      client.disconnect();
    }
  });

  test('disconnect during an in-flight peer load suppresses error reporting, retries, and late socket open', async () => {
    const deferred = Promise.withResolvers<unknown>();
    let attempts = 0;
    const errors: ConnectErrorReport[] = [];
    const client = createRootSocketIOClient({
      url: server.url,
      reconnectionDelay: 10,
      peers: {
        client: () => {
          attempts += 1;
          return deferred.promise;
        },
      },
      onConnectError: (error) => errors.push(error),
    });

    try {
      client.connect();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(attempts).toBe(1);
      client.disconnect();

      deferred.reject(new Error('chunk aborted'));
      await Bun.sleep(50);
      expect(errors).toEqual([]);
      expect(attempts).toBe(1);
      expect(client.connected).toBe(false);
    } finally {
      client.disconnect();
    }

    // Late resolution after disconnect() must never invoke io() or open a socket.
    const lateResolve = Promise.withResolvers<unknown>();
    let ioCalls = 0;
    const lateClient = createRootSocketIOClient({
      url: server.url,
      peers: { client: () => lateResolve.promise },
    });
    try {
      lateClient.connect();
      await new Promise<void>((resolve) => setImmediate(resolve));
      lateClient.disconnect();
      lateResolve.resolve({
        io: () => {
          ioCalls += 1;
          throw new Error('io must not be called after disconnect');
        },
      });
      await Bun.sleep(30);
      expect(ioCalls).toBe(0);
      expect(lateClient.connected).toBe(false);
    } finally {
      lateClient.disconnect();
    }
  });

  test('connect -> disconnect -> connect during an in-flight peer load reports once and does not duplicate retries', async () => {
    const first = Promise.withResolvers<unknown>();
    let attempts = 0;
    const errors: ConnectErrorReport[] = [];
    const client = createRootSocketIOClient({
      url: server.url,
      transports: ['websocket'],
      reconnectionDelay: 20,
      peers: {
        client: () => {
          attempts += 1;
          if (attempts === 1) return first.promise;
          return loadOnDemand(() => import('socket.io-client'));
        },
      },
      onConnectError: (error) => errors.push(error),
    });

    try {
      const connected = whenConnected(client);
      client.connect();
      client.disconnect();
      client.connect();

      first.reject(new Error('stale chunk failed'));
      await connected;

      expect(attempts).toBe(2);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.terminal).toBe(false);
      expect(client.connected).toBe(true);
    } finally {
      client.disconnect();
    }
  });

  test('repeated connect calls while waiting for a peer retry timer are idempotent', async () => {
    let attempts = 0;
    const client = createRootSocketIOClient({
      url: server.url,
      reconnectionDelay: 60,
      reconnectionAttempts: 1,
      peers: {
        client: () => {
          attempts += 1;
          return Promise.reject(new Error('chunk miss'));
        },
      },
      onConnectError: () => undefined,
    });

    try {
      client.connect();
      await Bun.sleep(15);
      expect(attempts).toBe(1);

      client.connect();
      client.connect();
      await Bun.sleep(15);
      expect(attempts).toBe(1);

      await Bun.sleep(60);
      expect(attempts).toBe(2);
    } finally {
      client.disconnect();
    }
  });

  test('onConnectError calling disconnect or disconnect+connect does not arm a stale retry timer', async () => {
    // Case A: onConnectError calls disconnect() synchronously
    let attemptsA = 0;
    const clientA = createRootSocketIOClient({
      url: server.url,
      reconnectionDelay: 15,
      peers: {
        client: () => {
          attemptsA += 1;
          return Promise.reject(new Error('transient'));
        },
      },
      onConnectError: () => {
        clientA.disconnect();
      },
    });
    try {
      clientA.connect();
      await Bun.sleep(60);
      expect(attemptsA).toBe(1);
    } finally {
      clientA.disconnect();
    }

    // Case B: onConnectError calls disconnect(); connect(); synchronously.
    // Assert zero setTimeout calls so removing the stale-timer guard fails immediately.
    let attemptsB = 0;
    const deferred = Promise.withResolvers<unknown>();
    let timersArmedAfterReentrantReconnect = 0;
    let reentrantTriggered = false;
    const originalSetTimeout = globalThis.setTimeout;
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      (fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
        if (reentrantTriggered) timersArmedAfterReentrantReconnect += 1;
        return originalSetTimeout(fn, ms, ...rest);
      },
    );
    const clientB = createRootSocketIOClient({
      url: server.url,
      reconnectionDelay: 15,
      peers: {
        client: () => {
          attemptsB += 1;
          if (attemptsB === 1) return Promise.reject(new Error('first fail'));
          return deferred.promise;
        },
      },
      onConnectError: () => {
        if (attemptsB === 1) {
          reentrantTriggered = true;
          clientB.disconnect();
          clientB.connect();
        }
      },
    });
    try {
      clientB.connect();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reentrantTriggered).toBe(true);
      expect(attemptsB).toBe(2);
      expect(timersArmedAfterReentrantReconnect).toBe(0);
    } finally {
      timeoutSpy.mockRestore();
      clientB.disconnect();
      deferred.resolve({ io: undefined });
    }
  });

  test('onConnectError throwing during a transient failure still schedules the retry without wedging connect', async () => {
    const script = `
      import { createSocketIOClient } from ${JSON.stringify(ROOT_ENTRY)};
      let attempts = 0;
      const caught = [];
      process.on('unhandledRejection', (reason) => {
        caught.push(reason instanceof Error ? reason.message : String(reason));
      });
      const client = createSocketIOClient({
        url: ${JSON.stringify(server.url)},
        transports: ['websocket'],
        reconnectionDelay: 20,
        peers: {
          client: () => {
            attempts += 1;
            if (attempts === 1) return Promise.reject(new Error('chunk miss'));
            return import('socket.io-client');
          },
        },
        onConnectError: () => {
          throw new Error('logger threw inside hook');
        },
      });
      const connected = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 1500);
        client.onConnectionChange((up) => {
          if (up) { clearTimeout(timer); resolve(true); }
        });
        client.connect();
      });
      client.disconnect();
      console.log(JSON.stringify({ attempts, connected, caught }));
    `;
    const run = await runBunProbe(script);
    expect(run.exitCode, run.stderr).toBe(0);
    const result = shaped(
      JSON.parse(run.stdout.trim()),
      z.looseObject({
        attempts: z.number(),
        connected: z.boolean(),
        caught: z.array(z.string()),
      }),
    );
    expect(result.attempts).toBe(2);
    expect(result.connected).toBe(true);
    expect(result.caught).toEqual(['logger threw inside hook']);
  });

  test('onConnectError calling connect on a terminal failure starts a fresh cycle', async () => {
    let attempts = 0;
    const errors: ConnectErrorReport[] = [];
    const client = createRootSocketIOClient({
      url: server.url,
      transports: ['websocket'],
      reconnectionAttempts: 0,
      peers: {
        client: () => {
          attempts += 1;
          if (attempts === 1) return Promise.reject(new Error('initial miss'));
          return loadOnDemand(() => import('socket.io-client'));
        },
      },
      onConnectError: (error) => {
        errors.push(error);
        if (error.terminal && attempts === 1) client.connect();
      },
    });

    try {
      const connected = whenConnected(client);
      client.connect();
      await connected;
      expect(attempts).toBe(2);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.terminal).toBe(true);
    } finally {
      client.disconnect();
    }
  });
});
