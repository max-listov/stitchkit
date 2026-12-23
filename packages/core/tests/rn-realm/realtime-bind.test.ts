/**
 * `stitchkit/realtime` binds a contract to a socket the caller already holds, without the
 * root entry. A native app shares one Socket.IO connection between watched reads and an
 * agent controller; its bundle must not reach the root default peer loader, a computed
 * `import()` the Hermes compiler refuses. The source graph, the retained browser bundle
 * and a binding run in the React Native 0.88 realm each prove one part of that.
 */

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { z } from 'zod';
import {
  bindRealtimeClient,
  createSocketIOClient,
  defineRealtimeContract,
  type RealtimeClientTransport,
} from '../../src/entrypoints/realtime';
import { loadOnDemand } from '../support/load-on-demand';
import { bundleBrowserIife, CORE_SRC, createRnRealm, ZOD_ENTRY } from './rn-realm';
import { computedImports, DEFAULT_PEER, ROOT_ENTRY, sourceGraph } from './source-graph';

const REALTIME_ENTRY = join(CORE_SRC, 'entrypoints/realtime.ts');

const contract = defineRealtimeContract({
  serverToClient: { changed: { args: z.tuple([z.object({ version: z.number() })]) } },
  clientToServer: {
    watch: {
      args: z.tuple([z.object({ topic: z.string() })]),
      ack: z.object({ accepted: z.boolean() }),
    },
  },
});

const realtimeBundlePromise = bundleBrowserIife(`
  import * as realtime from ${JSON.stringify(REALTIME_ENTRY)};
  import { z } from ${JSON.stringify(ZOD_ENTRY)};
  // Metro keeps a barrel's exports: retain the whole realtime surface.
  globalThis.__skRealtime = { realtime, z };
`);

describe('stitchkit/realtime binds an existing transport without the root entry', () => {
  test('a socket the caller created stays the one the binding uses', async () => {
    const socket = createSocketIOClient({
      url: 'http://127.0.0.1',
      peers: { client: () => loadOnDemand(() => import('socket.io-client')) },
    });
    const transport: RealtimeClientTransport = socket;
    const bound = bindRealtimeClient(contract, transport);
    expect(bound.connected).toBe(false);
    expect('connect' in bound).toBe(false);
    socket.disconnect();
  });

  test('the source graph reaches the binding and neither the root entry nor its default peer', () => {
    const graph = sourceGraph(REALTIME_ENTRY);
    expect(graph.has('browser/realtime-client.ts')).toBe(true);
    expect(graph.has('entrypoints/index.ts')).toBe(false);
    expect(graph.has(DEFAULT_PEER)).toBe(false);
    // Control: the walker does see the default peer where it lives.
    expect(sourceGraph(ROOT_ENTRY).has(DEFAULT_PEER)).toBe(true);
  });

  test('the retained browser bundle has no computed import, unlike the root bundle', async () => {
    const bundle = await realtimeBundlePromise;
    expect(bundle).toContain('function bindRealtimeClient');
    expect(bundle).not.toMatch(/SOCKET_IO_CLIENT|webpackIgnore/);
    expect(computedImports(bundle)).toEqual([]);
    // Control: the detector finds the root entry's default peer loader.
    const root = await bundleBrowserIife(`
      import * as root from ${JSON.stringify(ROOT_ENTRY)};
      globalThis.__skRoot = root;
    `);
    expect(computedImports(root)).toEqual(['import(SOCKET_IO_CLIENT)']);
  });

  test('a binding validates inbound events and acknowledgements in the RN 0.88 realm', async () => {
    const realm = createRnRealm();
    realm.evaluate(await realtimeBundlePromise, 'realtime-bind.js');
    const result = await realm.evaluate<
      Promise<{
        received: unknown[];
        rejected: string[];
        acknowledgement: unknown;
        emitted: unknown[];
        invalidOutbound: string;
      }>
    >(`(async () => {
      const { realtime, z } = globalThis.__skRealtime;
      const contract = realtime.defineRealtimeContract({
        serverToClient: { changed: { args: z.tuple([z.object({ version: z.number() })]) } },
        clientToServer: {
          watch: {
            args: z.tuple([z.object({ topic: z.string() })]),
            ack: z.object({ accepted: z.boolean() }),
          },
        },
      });
      const handlers = new Map();
      const emitted = [];
      const transport = {
        connected: true,
        on(event, handler) {
          handlers.set(event, handler);
          return () => handlers.delete(event);
        },
        emit(event, ...args) {
          emitted.push([event, args]);
          return true;
        },
        emitWithAck(event, args, options) {
          emitted.push([event, args, options.timeoutMs]);
          return Promise.resolve({ accepted: true });
        },
        onConnectionChange() {
          return () => undefined;
        },
      };
      const rejected = [];
      const bound = realtime.bindRealtimeClient(contract, transport, {
        onRejected: ({ event, phase }) => rejected.push(event + ':' + phase),
      });
      const received = [];
      bound.on('changed', (value) => received.push(value));
      handlers.get('changed')({ version: 2 });
      handlers.get('changed')({ version: 'two' });
      const acknowledgement = await bound.request('watch', { topic: 'tasks' }, { timeoutMs: 500 });
      let invalidOutbound = '';
      try {
        bound.emit('watch', { topic: 3 });
      } catch (error) {
        invalidOutbound = error.name;
      }
      return { received, rejected, acknowledgement, emitted, invalidOutbound };
    })()`);
    expect(realm.errors).toEqual([]);
    expect(result.received).toEqual([{ version: 2 }]);
    expect(result.rejected).toEqual(['changed:arguments']);
    expect(result.acknowledgement).toEqual({ accepted: true });
    expect(result.emitted).toEqual([['watch', [{ topic: 'tasks' }], 500]]);
    expect(result.invalidOutbound).not.toBe('');
  });
});
