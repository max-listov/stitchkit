import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  createRealtimeClient as createRootRealtimeClient,
  createSocketIOClient as createRootSocketIOClient,
} from '../src/entrypoints';
import { createRealtimeClient as createExplicitRealtimeClient } from '../src/entrypoints/realtime';
import { loadOnDemand } from './support/load-on-demand';
import { shaped } from './support/narrow';
import { reapAfterEachTest } from './support/process-reaper';
import {
  type ConnectErrorReport,
  peerRetryContract,
  ROOT_ENTRY,
  runBunProbe,
  startPeerRetryServer,
  whenConnected,
} from './support/socket-io-peer-retry';

reapAfterEachTest();

describe('Socket.IO peer-load recovery and terminal classification', () => {
  let server: Awaited<ReturnType<typeof startPeerRetryServer>>;

  beforeAll(async () => {
    server = await startPeerRetryServer();
  });

  afterAll(() => server.close());

  test('recovers from a transient peers.client chunk load failure and completes a round trip via stitchkit', async () => {
    let attempts = 0;
    const errors: ConnectErrorReport[] = [];
    const chunkError = new Error(
      'Failed to load chunk /_next/static/chunks/socket-io.js from module socket.io-client',
    );
    const client = createRootRealtimeClient(peerRetryContract, {
      url: server.url,
      transports: ['websocket'],
      reconnectionDelay: 20,
      peers: {
        client: () => {
          attempts += 1;
          if (attempts === 1) return Promise.reject(chunkError);
          return loadOnDemand(() => import('socket.io-client'));
        },
      },
      onConnectError: (error) => errors.push(error),
    });

    try {
      const pong = new Promise<{ n: number }>((resolve) => {
        client.on('pong', resolve);
      });
      const connected = whenConnected(client);
      client.connect();
      await connected;

      expect(attempts).toBe(2);
      expect(errors).toEqual([
        { message: chunkError.message, data: chunkError, terminal: false },
      ]);
      expect(client.connected).toBe(true);
      expect(client.emit('ping', { n: 41 })).toBe(true);
      expect(await pong).toEqual({ n: 42 });
    } finally {
      client.disconnect();
    }
  });

  test('recovers from a transient peers.client chunk load failure via stitchkit/realtime', async () => {
    let attempts = 0;
    const errors: ConnectErrorReport[] = [];
    const client = createExplicitRealtimeClient(peerRetryContract, {
      url: server.url,
      transports: ['websocket'],
      reconnectionDelay: 20,
      peers: {
        client: () => {
          attempts += 1;
          if (attempts === 1)
            return Promise.reject(new Error('ChunkLoadError: loading chunk 42'));
          return loadOnDemand(() => import('socket.io-client'));
        },
      },
      onConnectError: (error) => errors.push(error),
    });

    try {
      const pong = new Promise<{ n: number }>((resolve) => {
        client.on('pong', resolve);
      });
      const connected = whenConnected(client);
      client.connect();
      await connected;

      expect(attempts).toBe(2);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.terminal).toBe(false);
      expect(errors[0]?.message).toContain('ChunkLoadError');
      expect(client.emit('ping', { n: 9 })).toBe(true);
      expect(await pong).toEqual({ n: 10 });
    } finally {
      client.disconnect();
    }
  });

  test('permanent peer defects report terminal: true once without retries', async () => {
    const errModuleNotFound = Object.assign(new Error('not found'), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
    const moduleNotFound = Object.assign(new Error('not found'), {
      code: 'MODULE_NOT_FOUND',
    });

    const cases: Array<{
      name: string;
      makeClient: (
        onConnectError: (e: ConnectErrorReport) => void,
        onAttempt: () => void,
      ) => { connect(): void; disconnect(): void };
      expectedMessage: string;
    }> = [
      {
        name: 'Cannot find package',
        expectedMessage: 'the artifact does not contain it',
        makeClient: (onConnectError, onAttempt) =>
          createRootSocketIOClient({
            url: server.url,
            reconnectionDelay: 10,
            peers: {
              client: () => {
                onAttempt();
                return Promise.reject(
                  new Error("Cannot find package 'socket.io-client'"),
                );
              },
            },
            onConnectError,
          }),
      },
      {
        name: 'ERR_MODULE_NOT_FOUND',
        expectedMessage: 'the artifact does not contain it',
        makeClient: (onConnectError, onAttempt) =>
          createRootSocketIOClient({
            url: server.url,
            reconnectionDelay: 10,
            peers: {
              client: () => {
                onAttempt();
                return Promise.reject(errModuleNotFound);
              },
            },
            onConnectError,
          }),
      },
      {
        name: 'MODULE_NOT_FOUND',
        expectedMessage: 'the artifact does not contain it',
        makeClient: (onConnectError, onAttempt) =>
          createRootSocketIOClient({
            url: server.url,
            reconnectionDelay: 10,
            peers: {
              client: () => {
                onAttempt();
                return Promise.reject(moduleNotFound);
              },
            },
            onConnectError,
          }),
      },
      {
        name: 'invalid module shape',
        expectedMessage: 'did not return the "socket.io-client" module',
        makeClient: (onConnectError, onAttempt) =>
          createRootSocketIOClient({
            url: server.url,
            reconnectionDelay: 10,
            peers: {
              client: () => {
                onAttempt();
                return Promise.resolve({ io: null });
              },
            },
            onConnectError,
          }),
      },
      {
        name: 'missing explicit peer on stitchkit/realtime',
        expectedMessage: 'stitchkit/realtime requires peers.client',
        makeClient: (onConnectError, onAttempt) =>
          createExplicitRealtimeClient(peerRetryContract, {
            url: server.url,
            reconnectionDelay: 10,
            // Deliberately bypass TS to prove the runtime guard stays terminal.
            // @ts-expect-error not what the type asks for: the test hands over exactly this
            peers: {},
            onConnectError: (err) => {
              onAttempt();
              onConnectError(err);
            },
          }),
      },
    ];

    for (const item of cases) {
      let attempts = 0;
      const errors: ConnectErrorReport[] = [];
      const client = item.makeClient(
        (error) => errors.push(error),
        () => {
          attempts += 1;
        },
      );
      try {
        client.connect();
        await Bun.sleep(60);
        expect(attempts, item.name).toBe(1);
        expect(errors, item.name).toHaveLength(1);
        expect(errors[0]?.terminal, item.name).toBe(true);
        expect(errors[0]?.message, item.name).toContain(item.expectedMessage);
      } finally {
        client.disconnect();
      }
    }

    // Real loadDefaultIo() path (root createSocketIOClient without `peers`):
    // even a browser-style bare-specifier TypeError that does not match
    // `isModuleNotFound` must stay terminal: true with zero retries.
    const defaultPeerProbe = await runBunProbe(`
      Bun.plugin({
        name: 'fail-default-socket-io-client',
        setup(build) {
          build.onResolve({ filter: /^socket\\.io-client$/ }, () => {
            throw new TypeError('Failed to resolve module specifier "socket.io-client"');
          });
        },
      });
      const { createSocketIOClient } = await import(${JSON.stringify(ROOT_ENTRY)});
      const errors = [];
      const client = createSocketIOClient({
        url: ${JSON.stringify(server.url)},
        reconnectionDelay: 10,
        onConnectError: (error) => errors.push({ message: error.message, terminal: error.terminal }),
      });
      client.connect();
      await Bun.sleep(60);
      client.disconnect();
      console.log(JSON.stringify(errors));
    `);
    expect(defaultPeerProbe.exitCode, defaultPeerProbe.stderr).toBe(0);
    const defaultErrors = shaped(
      JSON.parse(defaultPeerProbe.stdout.trim()),
      z.array(z.looseObject({ message: z.string(), terminal: z.boolean() })),
    );
    expect(defaultErrors).toHaveLength(1);
    expect(defaultErrors[0]?.terminal).toBe(true);
    expect(defaultErrors[0]?.message).toContain('needs the "socket.io-client" peer');
  });

  test('non-Error peer loader rejections are retried as transient and stringified cleanly', async () => {
    let attempts = 0;
    const errors: ConnectErrorReport[] = [];
    const client = createRootSocketIOClient({
      url: server.url,
      transports: ['websocket'],
      reconnectionDelay: 15,
      peers: {
        client: () => {
          attempts += 1;
          if (attempts === 1) return Promise.reject('offline');
          return loadOnDemand(() => import('socket.io-client'));
        },
      },
      onConnectError: (error) => errors.push(error),
    });

    try {
      const connected = whenConnected(client);
      client.connect();
      await connected;
      expect(attempts).toBe(2);
      expect(errors).toEqual([{ message: 'offline', data: 'offline', terminal: false }]);
    } finally {
      client.disconnect();
    }
  });
});
