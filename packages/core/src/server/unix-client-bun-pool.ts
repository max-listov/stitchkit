import { unixTransportError } from '../internal/unix-client-error';

/** Default keep-alive idle TTL for pooled Bun Unix sockets. */
export const DEFAULT_IDLE_TTL_MS = 4_000;
/** Safety margin subtracted from a server-advertised `Keep-Alive: timeout` before evicting. */
const IDLE_TTL_SAFETY_MARGIN_MS = 500;

export interface BunUnixSocket {
  readonly readyState?: number;
  write(data: Uint8Array, byteOffset?: number, byteLength?: number): number;
  pause(): void;
  resume(): void;
  terminate(): void;
  ref?(): void;
  unref?(): void;
}

export interface BunUnixRuntime {
  connect(options: {
    unix: string;
    socket: {
      binaryType: 'uint8array';
      open(socket: BunUnixSocket): void;
      drain(socket: BunUnixSocket): void;
      data(socket: BunUnixSocket, data: Uint8Array): void;
      end(socket: BunUnixSocket): void;
      close(socket: BunUnixSocket, error?: Error): void;
      error(socket: BunUnixSocket, error: Error): void;
      connectError(socket: BunUnixSocket, error: Error): void;
    };
  }): Promise<BunUnixSocket>;
}

function isBunUnixRuntime(candidate: unknown): candidate is BunUnixRuntime {
  if (typeof candidate !== 'object' || candidate === null) return false;
  return typeof Reflect.get(candidate, 'connect') === 'function';
}

export function runtimeBun(): BunUnixRuntime | undefined {
  const candidate = Reflect.get(globalThis, 'Bun');
  return isBunUnixRuntime(candidate) ? candidate : undefined;
}

export interface BunSocketOwner {
  onOpen(): void;
  onDrain(): void;
  onData(data: Uint8Array): void;
  onEnded(error: Error | undefined, how: 'ended' | 'closed'): void;
  onFailed(error: unknown): void;
}

export interface BunPooledConnection {
  readonly reused: boolean;
  readonly socket: BunUnixSocket | undefined;
  readonly isPaused: boolean;
  pause(): void;
  resume(): void;
  release(serverKeepAliveTimeoutMs?: number): void;
  destroy(): void;
}

export interface BunPoolSlot {
  checkout(owner: BunSocketOwner): BunPooledConnection;
  dialFresh(owner: BunSocketOwner): BunPooledConnection;
  releaseSlot(): void;
}

export interface BunUnixPoolConfig {
  readonly socketPath: string;
  readonly maxConnections: number;
  readonly verifyTarget: () => void;
}

export interface BunUnixPool {
  readonly idleCount: number;
  readonly inFlightCount: number;
  acquireSlot(abort: () => void): BunPoolSlot;
  close(): void;
}

interface PoolEntry {
  socket: BunUnixSocket | undefined;
  owner: BunSocketOwner | undefined;
  paused: boolean;
  inIdle: boolean;
  dead: boolean;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

function makeConnectionHandle(
  entry: PoolEntry,
  reused: boolean,
  onRelease: (entry: PoolEntry, serverKeepAliveTimeoutMs?: number) => void,
  onDestroy: (entry: PoolEntry) => void,
): BunPooledConnection {
  let detached = false;
  return {
    reused,
    get socket() {
      return detached ? undefined : entry.socket;
    },
    get isPaused() {
      return detached ? false : entry.paused;
    },
    pause() {
      if (detached || entry.dead || !entry.socket || entry.paused) return;
      entry.paused = true;
      entry.socket.pause();
    },
    resume() {
      if (detached || entry.dead || !entry.socket || !entry.paused) return;
      entry.paused = false;
      entry.socket.resume();
    },
    release(serverKeepAliveTimeoutMs) {
      if (detached) return;
      detached = true;
      onRelease(entry, serverKeepAliveTimeoutMs);
    },
    destroy() {
      if (detached) return;
      detached = true;
      onDestroy(entry);
    },
  };
}

function connectPoolEntry(
  bun: BunUnixRuntime,
  socketPath: string,
  entry: PoolEntry,
  isPoolClosed: () => boolean,
  terminateEntry: (entry: PoolEntry) => void,
): void {
  let pending: Promise<BunUnixSocket>;
  try {
    pending = bun.connect({
      unix: socketPath,
      socket: {
        binaryType: 'uint8array',
        open(active) {
          if (isPoolClosed() || entry.dead || !entry.owner) {
            active.terminate();
            terminateEntry(entry);
            return;
          }
          entry.socket = active;
          entry.owner.onOpen();
        },
        drain() {
          if (entry.dead || !entry.owner) return;
          entry.owner.onDrain();
        },
        data(_active, bytes) {
          if (entry.dead) return;
          if (!entry.owner) {
            terminateEntry(entry);
            return;
          }
          entry.owner.onData(bytes);
        },
        end() {
          if (entry.dead) return;
          if (!entry.owner) {
            terminateEntry(entry);
            return;
          }
          entry.owner.onEnded(undefined, 'ended');
        },
        close(_active, error) {
          if (entry.dead) return;
          if (!entry.owner) {
            terminateEntry(entry);
            return;
          }
          entry.owner.onEnded(error, 'closed');
        },
        error(_active, error) {
          if (entry.dead) return;
          if (!entry.owner) {
            terminateEntry(entry);
            return;
          }
          entry.owner.onFailed(error);
        },
        connectError(_active, error) {
          if (entry.dead) return;
          const currentOwner = entry.owner;
          terminateEntry(entry);
          currentOwner?.onFailed(error);
        },
      },
    });
  } catch (error) {
    terminateEntry(entry);
    throw error;
  }
  void pending.catch((error: unknown) => {
    if (entry.dead) return;
    const currentOwner = entry.owner;
    terminateEntry(entry);
    currentOwner?.onFailed(error);
  });
}

/**
 * Bounded HTTP/1.1 keep-alive connection pool for Bun's raw Unix socket lane.
 *
 * Enforces `inFlight + idle <= maxConnections`, runs `verifyTarget()` only when dialing a
 * new connection, pops idle sockets LIFO, resumes any paused socket before idling so server
 * `FIN`/`close` events evict dead peers promptly, and terminates every active and idle socket
 * on `close()`.
 */
export function createBunUnixPool(config: BunUnixPoolConfig): BunUnixPool {
  const idle: PoolEntry[] = [];
  const entries = new Set<PoolEntry>();
  const activeAborters = new Set<() => void>();
  let inFlight = 0;
  let closed = false;

  const clearIdleTimer = (entry: PoolEntry): void => {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  };

  const removeFromIdle = (entry: PoolEntry): void => {
    if (!entry.inIdle) return;
    entry.inIdle = false;
    const index = idle.indexOf(entry);
    if (index >= 0) idle.splice(index, 1);
  };

  const terminateEntry = (entry: PoolEntry): void => {
    if (entry.dead) return;
    entry.dead = true;
    clearIdleTimer(entry);
    removeFromIdle(entry);
    entry.owner = undefined;
    entries.delete(entry);
    const socket = entry.socket;
    entry.socket = undefined;
    socket?.terminate();
  };

  const effectiveIdleTtlMs = (serverKeepAliveTimeoutMs?: number): number | undefined => {
    if (serverKeepAliveTimeoutMs === undefined) return DEFAULT_IDLE_TTL_MS;
    if (serverKeepAliveTimeoutMs <= IDLE_TTL_SAFETY_MARGIN_MS) return undefined;
    return Math.min(
      DEFAULT_IDLE_TTL_MS,
      serverKeepAliveTimeoutMs - IDLE_TTL_SAFETY_MARGIN_MS,
    );
  };

  const releaseEntry = (entry: PoolEntry, serverKeepAliveTimeoutMs?: number): void => {
    entry.owner = undefined;
    if (closed || entry.dead || !entry.socket) {
      terminateEntry(entry);
      return;
    }
    if (entry.socket.readyState !== undefined && entry.socket.readyState <= 0) {
      terminateEntry(entry);
      return;
    }
    const ttlMs = effectiveIdleTtlMs(serverKeepAliveTimeoutMs);
    if (ttlMs === undefined || inFlight + idle.length >= config.maxConnections) {
      terminateEntry(entry);
      return;
    }
    // A paused Bun socket suppresses `end`/`close` notifications; always resume before idling
    // so server-initiated FINs and unsolicited bytes evict the socket immediately.
    if (entry.paused) {
      entry.paused = false;
      entry.socket.resume();
      if (closed || entry.dead || !entry.socket) return;
    }
    entry.socket.unref?.();
    entry.inIdle = true;
    idle.push(entry);
    entry.idleTimer = setTimeout(() => {
      terminateEntry(entry);
    }, ttlMs);
    entry.idleTimer.unref?.();
  };

  const dial = (owner: BunSocketOwner): BunPooledConnection => {
    while (inFlight + idle.length > config.maxConnections) {
      const evicted = idle.shift();
      if (!evicted) break;
      terminateEntry(evicted);
    }
    config.verifyTarget();
    const bun = runtimeBun();
    if (!bun) throw new Error('Bun Unix runtime is unavailable');
    const entry: PoolEntry = {
      socket: undefined,
      owner,
      paused: false,
      inIdle: false,
      dead: false,
      idleTimer: undefined,
    };
    entries.add(entry);
    connectPoolEntry(bun, config.socketPath, entry, () => closed, terminateEntry);
    return makeConnectionHandle(entry, false, releaseEntry, terminateEntry);
  };

  const checkout = (owner: BunSocketOwner): BunPooledConnection => {
    while (idle.length > 0) {
      const entry = idle.pop();
      if (!entry) break;
      entry.inIdle = false;
      clearIdleTimer(entry);
      if (
        entry.dead ||
        !entry.socket ||
        (entry.socket.readyState !== undefined && entry.socket.readyState <= 0)
      ) {
        terminateEntry(entry);
        continue;
      }
      entry.socket.ref?.();
      entry.owner = owner;
      return makeConnectionHandle(entry, true, releaseEntry, terminateEntry);
    }
    return dial(owner);
  };

  return {
    get idleCount() {
      return idle.length;
    },
    get inFlightCount() {
      return inFlight;
    },
    acquireSlot(abort) {
      if (closed) {
        throw unixTransportError(
          config.socketPath,
          'UNIX_CLIENT_CLOSED',
          'Unix client transport is closed',
          'not-dispatched',
        );
      }
      if (inFlight >= config.maxConnections) {
        throw unixTransportError(
          config.socketPath,
          'UNIX_CONNECTION_LIMIT',
          `Unix client connection limit ${config.maxConnections} reached`,
          'not-dispatched',
        );
      }
      inFlight += 1;
      activeAborters.add(abort);
      let released = false;
      return {
        checkout,
        dialFresh: dial,
        releaseSlot() {
          if (released) return;
          released = true;
          inFlight -= 1;
          activeAborters.delete(abort);
        },
      };
    },
    close() {
      if (closed) return;
      closed = true;
      for (const abort of [...activeAborters]) abort();
      for (const entry of [...idle]) terminateEntry(entry);
      for (const entry of [...entries]) terminateEntry(entry);
      activeAborters.clear();
      idle.length = 0;
      entries.clear();
    },
  };
}
