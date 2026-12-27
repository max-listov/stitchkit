'use client';

import { type ContractDef, createRealtimeClient, type EndpointDef } from 'stitchkit';
import {
  createWatchClient,
  type WatchHandle,
  type WatchStateFrame,
  type WatchTransport,
  watchContract,
  watchTransport,
} from 'stitchkit/live';
import type { ZodType } from 'zod';
import { loadOnDemand } from '@/lib/utils/load-on-demand';

/**
 * One socket for the life of the tab, opened by the first component that watches.
 *
 * Outside React state on purpose: the server shares one read between everyone who
 * asks the same question, and a socket per component would undo that from here.
 */
let transport: WatchTransport | undefined;

/**
 * `realtimeOrigin` is where a browser reaches the API role, handed down by the
 * server per request (`apiPublicUrl` in `@app/config/addresses`). A `NEXT_PUBLIC_`
 * value would freeze one deployment's address into the build. Without it the
 * socket dials the page's own origin.
 */
function liveTransport(realtimeOrigin?: string): WatchTransport {
  if (transport) return transport;
  const realtime = createRealtimeClient(watchContract, {
    url: realtimeOrigin ?? window.location.origin,
    // This literal import is what puts the socket client into the browser build.
    // load-on-demand: the socket client is a chunk of its own, fetched by the first watch.
    peers: { client: () => loadOnDemand(() => import('socket.io-client')) },
  });
  realtime.connect();
  transport = watchTransport(realtime);
  return transport;
}

/** The watched reads of one contract, over the shared socket. Call it from an effect. */
export function watchClient<Endpoints extends Record<string, EndpointDef>>(
  contract: ContractDef<Endpoints, string>,
  realtimeOrigin?: string,
) {
  return createWatchClient(contract, {
    transport: liveTransport(realtimeOrigin),
    // A tab that comes back within this time paints from memory.
    holdMs: 30_000,
  });
}

/** Why a watched value is not current, or `undefined` while it is. */
export type LiveProblem = string | undefined;

/**
 * Subscribes to one read. Returns how to stop.
 *
 * `onProblem` hears why the value is not current. A socket that drops says so and
 * resumes by itself. A value of an unknown shape is reported too: this tab and the
 * server then disagree about the contract, as after a deploy.
 */
export function subscribe<Value>(
  handle: WatchHandle<unknown>,
  schema: ZodType<Value>,
  onValue: (value: Value) => void,
  onProblem: (problem: LiveProblem) => void,
): () => void {
  return handle.subscribe({
    value: (received) => {
      const parsed = schema.safeParse(received);
      if (parsed.success) onValue(parsed.data);
      else onProblem('The server sent a shape this page does not know. Reload it.');
    },
    state: (state: WatchStateFrame) =>
      onProblem(
        state.phase === 'unavailable'
          ? (state.message ?? state.reason ?? 'The server stopped answering.')
          : undefined,
      ),
  });
}
