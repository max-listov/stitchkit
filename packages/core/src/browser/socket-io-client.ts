import type { RealtimeContract, RealtimeEventRegistry } from '../realtime/contract';
import {
  RealtimeRequestDisconnectedError,
  type RealtimeRequestPhaseHook,
} from '../realtime/request';
import { bindRealtimeClient } from './realtime-client';
import {
  awaitAcknowledgement,
  connectErrorReport,
  createPeerRetry,
  createRecycle,
  createStickyEvents,
  ioOptions,
  reportPeerFailure,
} from './socket-io-connection';
import type {
  RealtimeClient,
  RealtimeClientOptions,
  SocketEventMap,
  SocketIOClient,
  SocketIOClientConfig,
} from './socket-io-contract';
import { createIoResolver, type IoFn, isTerminalPeerLoadError } from './socket-io-peer';
import { createRequestTracer, realtimeRequestTraces } from './socket-io-trace';

type ClientSocket = ReturnType<IoFn>;

export function createRealtimeClientWithPeer<
  const TServerToClient extends RealtimeEventRegistry,
  const TClientToServer extends RealtimeEventRegistry,
>(
  contract: RealtimeContract<TServerToClient, TClientToServer>,
  {
    onRejected,
    logger,
    onRequestPhase,
    ...config
  }: RealtimeClientOptions<TServerToClient>,
  defaultIo: () => Promise<IoFn>,
): RealtimeClient<TServerToClient, TClientToServer> {
  const transport = createSocketIOClientInternal<SocketEventMap, SocketEventMap>(
    config,
    defaultIo,
    onRequestPhase,
  );
  const bound = bindRealtimeClient(contract, transport, { onRejected, logger });
  return {
    ...bound,
    get connected() {
      return bound.connected;
    },
    get id() {
      return bound.id;
    },
    connect: transport.connect,
    disconnect: transport.disconnect,
  };
}

export function createSocketIOClientWithPeer<
  TServerEvents extends SocketEventMap,
  TClientEvents extends SocketEventMap,
>(
  config: SocketIOClientConfig<TServerEvents>,
  defaultIo: () => Promise<IoFn>,
): SocketIOClient<TServerEvents, TClientEvents> {
  return createSocketIOClientInternal(config, defaultIo);
}

function createPeerLoadController(input: {
  config: Pick<
    SocketIOClientConfig,
    | 'onConnectError'
    | 'reconnectionAttempts'
    | 'reconnectionDelay'
    | 'reconnectionDelayMax'
  >;
  resolveIo: () => Promise<IoFn>;
  isWanted: () => boolean;
  onTerminal: () => void;
  onLoaded: (io: IoFn) => void;
}) {
  const retry = createPeerRetry(input.config);
  // Prevents attaching a second handler to an in-flight `resolveIo()` across
  // `connect() -> disconnect() -> connect()` while the load is still running.
  let loading = false;
  // Incremented on `disconnect()` so a re-entrant teardown/reconnect inside
  // `onConnectError` cannot arm a stale peer-retry timer.
  let epoch = 0;

  function load(): void {
    if (!input.isWanted() || loading) return;
    loading = true;
    void input.resolveIo().then(
      (io) => {
        loading = false;
        retry.reset();
        input.onLoaded(io);
      },
      (error: unknown) => {
        loading = false;
        if (!input.isWanted()) return;
        const wait = isTerminalPeerLoadError(error) ? null : retry.nextRetryDelay();
        if (wait === null) {
          retry.reset();
          input.onTerminal();
          reportPeerFailure(input.config, error, true);
          return;
        }
        const epochBefore = epoch;
        try {
          reportPeerFailure(input.config, error, false);
        } finally {
          if (input.isWanted() && !loading && epoch === epochBefore) {
            retry.schedule(wait, load);
          }
        }
      },
    );
  }

  return {
    load,
    cancel(): void {
      epoch += 1;
      retry.reset();
    },
  };
}

function createSocketIOClientInternal<
  TServerEvents extends SocketEventMap,
  TClientEvents extends SocketEventMap,
>(
  config: SocketIOClientConfig<TServerEvents>,
  defaultIo: () => Promise<IoFn>,
  onRequestPhase?: RealtimeRequestPhaseHook,
): SocketIOClient<TServerEvents, TClientEvents> {
  // The internal socket keeps Socket.IO's default (loose) event typing — the
  // public methods below are the fully-typed surface. Socket.IO's emitter is a
  // conditional-typed API that cannot be forwarded through a generic wrapper;
  // the default-typed socket lets the delegation stay cast-free.
  let socket: ClientSocket | null = null;
  const resolveIo = createIoResolver(config.peers?.client, defaultIo);
  // Source of truth the async peer load reconciles against; `disconnect()` clears it.
  let desiredConnected = false;
  const recycle = createRecycle(config.reconnectOnServerDisconnect ?? 1000);
  const pendingRequestDisconnects = new Set<() => void>();
  const tracer = createRequestTracer(onRequestPhase);
  const connectionListeners = new Set<(connected: boolean, reason?: string) => void>();
  // Durable event subscriptions — each re-attaches itself onto a fresh socket.
  const subscriptions = new Set<(socket: ClientSocket) => void>();
  const sticky = createStickyEvents(config.retain);

  function notifyConnection(connected: boolean, reason?: string): void {
    for (const listener of connectionListeners) listener(connected, reason);
  }

  // Build the underlying socket once the peer `io` factory has loaded. A
  // `disconnect()` (or a second `connect()` that already built one) may have
  // raced the async load — so only build when a connection is still wanted and
  // none exists yet.
  function openSocket(io: IoFn): void {
    if (!desiredConnected || socket) return;

    socket = io(config.url, ioOptions(config));

    tracer.observeEachOpen(socket, () => socket);

    socket.on('connect', () => notifyConnection(true));
    socket.on('disconnect', (reason) => {
      notifyConnection(false, reason);
      // A server-initiated disconnect halts Socket.IO's own reconnection.
      // Recycle manually so the client recovers (re-reading `auth`). Capture
      // the current socket so a later disconnect()/connect() can't be recycled
      // onto a stale instance.
      if (reason === 'io server disconnect') {
        const current = socket;
        recycle.schedule(() => {
          if (socket === current && current && !current.connected) current.connect();
        });
      }
    });
    socket.io.on('reconnect_failed', () => {
      desiredConnected = false;
    });
    socket.on('connect_error', (error: Error) => {
      const report = connectErrorReport(error, socket);
      if (report.terminal) desiredConnected = false;
      config.onConnectError?.(report);
    });
    sticky.record(socket);
    // Re-attach every registered handler BEFORE connecting — nothing emitted
    // during the handshake (e.g. an `authenticated` reply) can be missed.
    for (const attach of subscriptions) attach(socket);

    socket.connect();
  }

  const peerLoader = createPeerLoadController({
    config,
    resolveIo,
    isWanted: () => desiredConnected && socket === null,
    onTerminal: () => {
      desiredConnected = false;
    },
    onLoaded: openSocket,
  });

  return {
    get connected() {
      return socket?.connected ?? false;
    },
    get id() {
      return socket?.connected ? socket.id : undefined;
    },

    connect() {
      if (socket?.connected || desiredConnected) return;
      desiredConnected = true;
      if (socket) {
        socket.connect();
        return;
      }
      peerLoader.load();
    },

    disconnect() {
      desiredConnected = false;
      peerLoader.cancel();
      recycle.clear();
      for (const reject of [...pendingRequestDisconnects]) reject();
      if (!socket) return;
      const wasConnected = socket.connected;
      socket.removeAllListeners();
      socket.disconnect();
      socket = null;
      if (wasConnected) notifyConnection(false);
    },

    on(event, handler) {
      // Widen the event to a plain `string` — Socket.IO's `.on` listener type
      // is a conditional over the event name that a generic forward can't
      // resolve; `string` collapses it to the loose `EventsMap` listener,
      // which `handler` already satisfies. Plain assignment, not a cast.
      const name: string = event;
      const attach = (s: ClientSocket): void => {
        s.on(name, handler);
      };
      subscriptions.add(attach);
      if (socket) attach(socket);

      // Sticky replay — a late subscriber to a retained topic gets the last
      // value immediately. `fn` widens the (any-typed) listener to a loose call
      // signature by plain assignment, no cast (as with `name` above).
      const fn: (...args: unknown[]) => void = handler;
      sticky.replay(name, fn);

      return () => {
        subscriptions.delete(attach);
        socket?.off(name, handler);
      };
    },

    emit(event, ...args) {
      const name: string = event;
      if (!socket?.connected) {
        config.onDroppedEmit?.({ event: name, args });
        return false;
      }
      socket.emit(name, ...args);
      return true;
    },

    emitWithAck(event, args, options) {
      const trace = tracer.start(event, options.onPhase);
      const closeTrace = (phase: 'timeout' | 'disconnected') =>
        tracer.close(trace, phase);
      const active = socket;
      if (!active?.connected) {
        const pending = Promise.reject(new RealtimeRequestDisconnectedError(event));
        closeTrace('disconnected');
        if (trace) realtimeRequestTraces.set(pending, trace);
        return pending;
      }
      if (trace) tracer.observe(active);
      const pending = awaitAcknowledgement({
        active,
        event,
        args,
        timeoutMs: options.timeoutMs,
        pendingRequestDisconnects,
        closeTrace,
        emit: () =>
          tracer.starting(trace, () =>
            active.timeout(options.timeoutMs).emitWithAck(event, ...args),
          ),
      });
      if (trace) realtimeRequestTraces.set(pending, trace);
      return pending;
    },

    onConnectionChange(listener) {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
  };
}
