/**
 * Whether the socket of a running deployment works, without a browser.
 *
 * It watches what every project has, `system.status`: the handshake, the admission
 * of the page's origin, the watch protocol and one read all have to be right for
 * the first value to arrive.
 */

import { type SystemStatus, SystemStatusSchema, systemContract } from '@app/shared';
import { createRealtimeClient } from 'stitchkit';
import { createWatchClient, watchContract, watchTransport } from 'stitchkit/live';

const ANSWER_LIMIT_MS = 10_000;

export interface WatchedStatus {
  /** The next status the server sends, or the one that has already come. */
  next(): Promise<SystemStatus>;
  close(): void;
}

/** Watches the status the way a page of `webOrigin` does. */
export function watchStatus(apiOrigin: string, webOrigin: string): WatchedStatus {
  const realtime = createRealtimeClient(watchContract, {
    url: apiOrigin,
    transports: ['websocket'],
    extraHeaders: { origin: webOrigin },
  });
  const received: SystemStatus[] = [];
  let waiting: ((status: SystemStatus) => void) | undefined;
  let problem = 'nothing arrived';
  const client = createWatchClient(systemContract, {
    transport: watchTransport(realtime),
  });
  const stop = client.status().subscribe({
    value: (value) => {
      const status = SystemStatusSchema.parse(value);
      if (waiting) waiting(status);
      else received.push(status);
      waiting = undefined;
    },
    state: ({ phase, message }) => {
      problem = message ?? phase;
    },
  });
  realtime.connect();
  return {
    next() {
      const first = received.shift();
      if (first) return Promise.resolve(first);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`The socket of ${apiOrigin} is silent: ${problem}`)),
          ANSWER_LIMIT_MS,
        );
        waiting = (status) => {
          clearTimeout(timer);
          resolve(status);
        };
      });
    },
    close() {
      stop();
      realtime.disconnect();
    },
  };
}

export async function assertLiveSocket(
  apiOrigin: string,
  webOrigin: string,
): Promise<void> {
  const watched = watchStatus(apiOrigin, webOrigin);
  try {
    const { status } = await watched.next();
    if (status !== 'ok') throw new Error(`The socket of ${apiOrigin} says ${status}`);
  } finally {
    watched.close();
  }
}
