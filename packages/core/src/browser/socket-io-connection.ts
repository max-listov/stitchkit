import { assertTimerMs } from '../internal/deadline';
import { assertNonNegativeSafeInteger } from '../internal/positive-integer';
import {
  RealtimeRequestDisconnectedError,
  RealtimeRequestTimeoutError,
} from '../realtime/request';
import { createRetainedTopics } from './retained';
import type { SocketEventMap, SocketIOClientConfig } from './socket-io';
import type { IoFn } from './socket-io-peer';

type ClientSocket = ReturnType<IoFn>;

function assertReconnectionAttempts(value: number | undefined): number {
  if (value === undefined || value === Infinity) return Infinity;
  if (typeof value !== 'number') {
    throw new TypeError(
      `reconnectionAttempts must be a non-negative safe integer or Infinity, received ${String(value)}`,
    );
  }
  assertNonNegativeSafeInteger('reconnectionAttempts', value, RangeError);
  return value;
}

function createOneShotTimer() {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = (): void => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };
  return {
    clear,
    schedule(delay: number, run: () => void): void {
      clear();
      timer = setTimeout(() => {
        timer = null;
        run();
      }, delay);
    },
  };
}

function toIoAuth(
  auth: SocketIOClientConfig['auth'],
): Record<string, unknown> | ((cb: (data: object) => void) => void) | undefined {
  if (typeof auth !== 'function') return auth;
  return (cb) => {
    void Promise.resolve()
      .then(auth)
      .then(cb, () => cb({}));
  };
}

/** The `io()` options this client's configuration stands for. */
export function ioOptions<TServerEvents extends SocketEventMap>(
  config: SocketIOClientConfig<TServerEvents>,
) {
  const reconnectionDelay = config.reconnectionDelay ?? 1000;
  return {
    path: config.path ?? '/socket.io/',
    withCredentials: config.withCredentials ?? true,
    auth: toIoAuth(config.auth),
    ...(config.query && { query: config.query }),
    ...(config.extraHeaders && { extraHeaders: config.extraHeaders }),
    transports: config.transports ?? ['websocket', 'polling'],
    autoConnect: false,
    reconnection: true,
    reconnectionAttempts: config.reconnectionAttempts ?? Infinity,
    reconnectionDelay,
    reconnectionDelayMax:
      config.reconnectionDelayMax ?? Math.max(5000, reconnectionDelay),
    timeout: config.timeout ?? 20_000,
  };
}

/**
 * Report a peer-load failure to `onConnectError`.
 *
 * A permanent failure (`terminal: true` — missing peer, wrong module shape, or
 * exhausted retry budget) re-throws when `onConnectError` is omitted so a
 * silently never-connecting client fails loudly instead. A transient failure
 * (`terminal: false` — e.g. a temporary chunk-load or network error while
 * retries remain) returns silently when `onConnectError` is omitted because
 * automatic retry is already scheduled.
 */
export function reportPeerFailure(
  config: Pick<SocketIOClientConfig, 'onConnectError'>,
  error: unknown,
  terminal: boolean,
): void {
  if (!config.onConnectError) {
    if (terminal) throw error;
    return;
  }
  config.onConnectError({
    message: error instanceof Error ? error.message : String(error),
    data: error,
    terminal,
  });
}

/**
 * One acknowledged emit, settled exactly once: by the acknowledgement, by its
 * timeout, or by the socket dropping — each a distinguishable rejection.
 */
export function awaitAcknowledgement(input: {
  active: ClientSocket;
  event: string;
  args: readonly unknown[];
  timeoutMs: number;
  pendingRequestDisconnects: Set<() => void>;
  closeTrace(phase: 'timeout' | 'disconnected'): void;
  emit(): Promise<unknown>;
}): Promise<unknown> {
  const { active, event } = input;
  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const finish = (result: () => void): void => {
      if (settled) return;
      settled = true;
      input.pendingRequestDisconnects.delete(onDisconnect);
      active.off('disconnect', onDisconnect);
      result();
    };
    const onDisconnect = (): void => {
      finish(() => {
        input.closeTrace('disconnected');
        reject(new RealtimeRequestDisconnectedError(event));
      });
    };
    input.pendingRequestDisconnects.add(onDisconnect);
    active.on('disconnect', onDisconnect);
    const acknowledgement = input.emit();
    void acknowledgement.then(
      (value) => finish(() => resolve(value)),
      () => {
        finish(() => {
          const connected = active.connected;
          input.closeTrace(connected ? 'timeout' : 'disconnected');
          reject(
            connected
              ? new RealtimeRequestTimeoutError(event, input.timeoutMs)
              : new RealtimeRequestDisconnectedError(event),
          );
        });
      },
    );
  });
}

/**
 * Sticky events — retained last value per topic. The store lives outside the
 * socket, so a retained value survives a disconnect()/connect() cycle; each
 * value is the event's first emitted argument.
 */
export function createStickyEvents(retain: readonly PropertyKey[] | undefined) {
  const names = retain ? retain.map(String) : [];
  const known = new Set(names);
  const retained =
    names.length > 0 ? createRetainedTopics<Record<string, unknown>>() : null;
  return {
    /**
     * Record retained events' latest payload, independent of any user handler,
     * so the value is available to a subscriber that connects later. Attached
     * before connect so a handshake-time emission is captured too.
     */
    record(socket: ClientSocket): void {
      if (!retained) return;
      for (const name of names) {
        socket.on(name, (payload: unknown) => retained.record(name, payload));
      }
    },
    replay(name: string, handler: (...args: unknown[]) => void): void {
      if (retained && known.has(name))
        retained.replay(name, (payload) => handler(payload));
    },
  };
}

/** The one pending server-disconnect recycle, replaced by a newer one and cleared on teardown. */
export function createRecycle(delay: number | false) {
  if (delay !== false) assertTimerMs('reconnectOnServerDisconnect', delay, { min: 0 });
  const slot = createOneShotTimer();
  return {
    clear: slot.clear,
    schedule(run: () => void): void {
      if (delay === false) return;
      slot.schedule(delay, run);
    },
  };
}

/**
 * Bounded exponential backoff for transient peer-load failures, matching the
 * client's `reconnectionAttempts` (retries after initial attempt),
 * `reconnectionDelay`, and `reconnectionDelayMax` options.
 */
export function createPeerRetry(
  config: Pick<
    SocketIOClientConfig,
    'reconnectionAttempts' | 'reconnectionDelay' | 'reconnectionDelayMax'
  >,
) {
  assertTimerMs('reconnectionDelay', config.reconnectionDelay, { min: 0 });
  assertTimerMs('reconnectionDelayMax', config.reconnectionDelayMax, { min: 0 });
  const maxAttempts = assertReconnectionAttempts(config.reconnectionAttempts);
  const baseDelay = config.reconnectionDelay ?? 1000;
  const maxDelay = config.reconnectionDelayMax ?? Math.max(5000, baseDelay);
  const initialDelay = Math.min(baseDelay, maxDelay);
  const slot = createOneShotTimer();
  let retriesUsed = 0;
  let nextDelay = initialDelay;

  return {
    reset(): void {
      slot.clear();
      retriesUsed = 0;
      nextDelay = initialDelay;
    },
    nextRetryDelay(): number | null {
      if (retriesUsed >= maxAttempts) return null;
      const wait = nextDelay;
      retriesUsed += 1;
      nextDelay = Math.min(nextDelay * 2, maxDelay);
      return wait;
    },
    schedule(wait: number, run: () => void): void {
      slot.schedule(wait, run);
    },
  };
}

/**
 * A connection error as the application hears it. `active === false` means
 * socket.io destroyed its own retry path (a namespace middleware rejection is
 * terminal); the caller then resets its connection intent so a later
 * `connect()` is not swallowed by the idempotence guard and re-reads a
 * function-form `auth`.
 */
export function connectErrorReport(error: Error, socket: ClientSocket | null) {
  return {
    message: error.message,
    data: Reflect.get(error, 'data'),
    terminal: socket !== null && !socket.active,
  };
}
