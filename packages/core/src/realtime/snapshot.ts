import type { z } from 'zod';
import { untilAborted } from '../internal/abort-race';
import { assertPositiveSafeInteger } from '../internal/positive-integer';

/** One authorized socket carries the current value of exactly one schema. */
export interface SnapshotDefinition<S extends z.ZodType = z.ZodType> {
  readonly path: string;
  readonly schema: S;
  readonly maxBytes: number;
}

export function defineSnapshot<S extends z.ZodType>(
  path: string,
  schema: S,
  maxBytes = 256 * 1024,
): SnapshotDefinition<S> {
  if (!/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path))
    throw new TypeError('Expected a static snapshot path without credentials or query');
  assertPositiveSafeInteger('maxBytes', maxBytes);
  return Object.freeze({ path, schema, maxBytes });
}

function checkFrame(data: unknown, limit: number): string {
  if (
    typeof data !== 'string' ||
    data.length > limit ||
    new TextEncoder().encode(data).length > limit
  )
    throw new TypeError('Invalid or oversized snapshot frame');
  return data;
}

/**
 * Bind once, after authorization. The owner aborts on close or revocation and
 * resolves send only after the transport can take more data (e.g. Bun drain).
 * The initial read can race a publication, so subscribe before reading.
 */
export async function serveSnapshot<S extends z.ZodType>(
  definition: SnapshotDefinition<S>,
  source: {
    signal: AbortSignal;
    read: (signal: AbortSignal) => z.input<S> | Promise<z.input<S>>;
    listen: (changed: (value: z.input<S>) => void) => () => void;
    send: (text: string, signal: AbortSignal) => void | Promise<void>;
  },
): Promise<void> {
  const { signal } = source;
  if (signal.aborted) return;
  let closed = false;
  let received = false;
  let pending: string | undefined;
  let failed: { reason: unknown } | undefined;
  let wake: (() => void) | undefined;
  function changed(value: z.input<S>) {
    if (closed || signal.aborted || failed) return;
    received = true;
    try {
      // Only the schema output may leave the server. An input may carry
      // private fields or grow when the schema applies defaults.
      const output = definition.schema.parse(value);
      pending = checkFrame(JSON.stringify(output), definition.maxBytes);
    } catch (reason) {
      failed = { reason };
    }
    wake?.();
  }
  async function initial() {
    try {
      const first = await source.read(signal);
      if (!received) changed(first);
    } catch (reason) {
      if (received || closed || signal.aborted) return;
      failed = { reason };
      wake?.();
    }
  }
  const unsubscribe = source.listen(changed);
  try {
    // Let a publication wake the writer even if the read never settles.
    if (!signal.aborted && !received) void initial();
    while (!signal.aborted) {
      if (failed) throw failed.reason;
      if (pending === undefined) {
        await untilAborted(
          new Promise<void>((resolve) => {
            wake = resolve;
          }),
          signal,
        );
        wake = undefined;
      } else {
        const frame = pending;
        pending = undefined;
        await untilAborted(Promise.resolve(source.send(frame, signal)), signal);
      }
    }
  } finally {
    closed = true;
    unsubscribe();
  }
}

export type SnapshotEnd =
  | 'cancelled'
  | 'offline'
  | 'expired'
  | 'forbidden'
  | 'invalid'
  | 'closed';

/** A single connection. The app decides when to renew credentials or reconnect. */
export async function subscribeSnapshot<S extends z.ZodType>(
  definition: SnapshotDefinition<S>,
  client: {
    origin: string;
    signal: AbortSignal;
    open: (url: string) => WebSocket;
    next: (value: z.output<S>) => void;
  },
): Promise<SnapshotEnd> {
  const { signal } = client;
  if (signal.aborted) return 'cancelled';
  const base = new URL(client.origin);
  if (!['ws:', 'wss:'].includes(base.protocol) || base.href !== `${base.origin}/`)
    throw new TypeError('Expected a WebSocket origin without credentials, path or query');
  const { path } = defineSnapshot(
    definition.path,
    definition.schema,
    definition.maxBytes,
  );
  const url = new URL(path, base);
  if (url.origin !== base.origin || url.search || url.hash)
    throw new TypeError('Invalid snapshot address');
  let socket: WebSocket;
  try {
    socket = client.open(url.href);
  } catch {
    return 'offline';
  }
  return new Promise<SnapshotEnd>((resolve, reject) => {
    let ended = false;
    function finish(reason: SnapshotEnd, failure?: { error: unknown }) {
      if (ended) return;
      ended = true;
      signal.removeEventListener('abort', cancel);
      socket.removeEventListener('message', message);
      socket.removeEventListener('close', close);
      socket.removeEventListener('error', offline);
      if (socket.readyState < 2) socket.close();
      if (failure) reject(failure.error);
      else resolve(reason);
    }
    function cancel() {
      finish('cancelled');
    }
    function offline() {
      finish('offline');
    }
    function close(event: CloseEvent) {
      switch (event.code) {
        case 1000:
          return finish('closed');
        case 4401:
          return finish('expired');
        case 1008:
        case 4403:
          return finish('forbidden');
        default:
          return offline();
      }
    }
    function message(event: MessageEvent) {
      if (ended || signal.aborted) return;
      let value: z.output<S>;
      try {
        value = definition.schema.parse(
          JSON.parse(checkFrame(event.data, definition.maxBytes)),
        );
      } catch {
        return finish('invalid');
      }
      try {
        client.next(value);
      } catch (error) {
        finish('closed', { error });
      }
    }
    socket.addEventListener('message', message);
    socket.addEventListener('close', close);
    socket.addEventListener('error', offline);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else if (socket.readyState >= 2) offline();
  });
}
