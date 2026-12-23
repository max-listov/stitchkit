/** Bun-owned server adapter and its concrete public types. */
import { createHandler } from './create';
import { noteIdleTimeout } from './idle-timeout';
import { createProxyOrigin, type ProxyOriginConfig } from './proxy-origin';
import {
  createServerLifecycle,
  type ManagedServerHandle,
  type ShutdownAdapter,
} from './shutdown';
import type { SocketIOServerLifecycle } from './socket-io';
import type {
  FetchComposition,
  FetchHandler,
  HandlerConfig,
  RawRoute,
  RawRouteContext,
} from './types';
import {
  createUnixSocketCleanup,
  listenOnUnixSocket,
  type UnixListenConfig,
  type UnixListenTarget,
  unixListenTarget,
} from './unix-listen';

/** The concrete `Bun.serve` server instance passed to Bun raw routes. */
export type BunServer = ReturnType<typeof Bun.serve>;
export type BunRawRoute = RawRoute<BunServer>;
export type BunRawRouteContext = RawRouteContext<BunServer>;
export type BunFetchHandler = FetchHandler<BunServer>;
export type BunFetchComposition = FetchComposition<BunServer>;
export type BunHandlerConfig = HandlerConfig<BunServer>;

type BunServeOptions = Parameters<typeof Bun.serve>[0];
type BunWebSocketHandlers = Bun.WebSocketHandler<unknown>;
type BunDevelopmentOptions = BunServeOptions extends { development?: infer T }
  ? T
  : never;

export type ServerPassthrough = Omit<
  BunServeOptions,
  'fetch' | 'port' | 'hostname' | 'unix' | 'routes' | 'websocket' | 'development'
>;

/** Bun-specific server config layered over the Fetch-clean handler config. */
export interface BunServerConfig extends BunHandlerConfig, BunFetchComposition {
  /**
   * Restore the external scheme behind one trusted TCP ingress, before composition.
   * The ingress must overwrite Host and X-Forwarded-Proto and remove Forwarded,
   * X-Forwarded-Host and X-Forwarded-Port. Trusted requests require exactly one
   * `http` or `https` proto; malformed/conflicting headers receive 400.
   * Host/tenant authorization remains application-owned. Independent of trustProxy.
   */
  proxyOrigin?: ProxyOriginConfig;
  port?: number;
  hostname?: string;
  /**
   * Listen on a unix domain socket instead of a TCP port. Mutually exclusive
   * with `port`/`hostname`. A stale socket file left by a killed process is
   * reclaimed under a per-socket startup lock (only on `ECONNREFUSED`/`ENOENT`);
   * a path answered by a live listener — or any ambiguous probe failure — fails
   * loudly without removing the file. Not compatible with the Socket.IO
   * lifecycle (`socket`): socket.io clients cannot dial a unix socket.
   */
  unix?: UnixListenConfig;
  websocket?: BunWebSocketHandlers;
  /** Full StitchKit Socket.IO lifecycle; route and default websocket are mounted automatically. */
  socket?: SocketIOServerLifecycle;
  development?: BunDevelopmentOptions;
  bun?: ServerPassthrough;
}

export type BunServerHandle = ManagedServerHandle<BunServer>;

/** The limit `Bun.serve` has when none is given. */
const DEFAULT_IDLE_TIMEOUT_SECONDS = 10;

interface UnixServeOptions {
  bunExtra: ServerPassthrough | undefined;
  development: BunDevelopmentOptions | undefined;
  websocket: BunWebSocketHandlers | undefined;
  fetch: BunFetchHandler;
}

/** Start `Bun.serve` on a unix socket; with a `mode`, the socket is born with exactly it. */
function serveOnUnixSocket(
  target: UnixListenTarget,
  { bunExtra, development, websocket, fetch }: UnixServeOptions,
) {
  // The unix branch carries no `port`/`hostname` keys at all — Bun accepts
  // and silently ignores `port` beside `unix`, which would mask config bugs.
  // TCP-only passthrough keys are stripped the same way: Bun's unix options
  // variant types them out, and they are meaningless on a socket file.
  // `idleTimeout` is typed out too, and yet Bun closes a quiet connection on a
  // socket after ten seconds, a slow answer included, and `server.timeout` does
  // not reach it there. A local peer that is gone is seen at once, so there is
  // no limit unless the application names one.
  const { reusePort, ipv6Only, http3, http2, http1, idleTimeout, ...unixExtra } =
    bunExtra ?? {};
  Object.assign(unixExtra, { idleTimeout: idleTimeout ?? 0 });
  void reusePort;
  void ipv6Only;
  void http3;
  void http2;
  void http1;
  return listenOnUnixSocket<BunServer>({
    caller: 'createServer',
    target,
    listen: (path) =>
      websocket
        ? Bun.serve({
            ...unixExtra,
            ...(development && { development }),
            unix: path,
            websocket,
            fetch,
          })
        : Bun.serve({
            ...unixExtra,
            ...(development && { development }),
            unix: path,
            fetch,
          }),
    stop: (server) => {
      void server.stop(true).catch(() => undefined);
    },
  });
}

/**
 * Wait until Bun reports no request in flight.
 *
 * Reporting that is exactly what `stop(false)` is for, and after an upgraded connection its
 * Promise never settles — the same behaviour `forceStop` already records for `stop(true)`. A
 * socket close callback gives `waitForSocketDrain` a real edge to wait on; requests have no
 * such callback here, so the count is polled. The wait is bounded from outside: the shutdown
 * orchestrator races `stopGracefully` against the caller's grace deadline, so work that never
 * finishes ends as a force with a truthful reason rather than as a hang.
 */
async function waitForRequestDrain(server: BunServer): Promise<void> {
  while (server.pendingRequests > 0) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function listenOnTcpPort({
  port,
  hostname,
  bunExtra,
  development,
  websocket,
  fetch,
}: UnixServeOptions & { port: number; hostname: string | undefined }): BunServer {
  return websocket
    ? Bun.serve({
        ...bunExtra,
        ...(development && { development }),
        port,
        hostname,
        websocket,
        fetch,
      })
    : Bun.serve({
        ...bunExtra,
        ...(development && { development }),
        port,
        hostname,
        fetch,
      });
}

/** Start the contract router through `Bun.serve`. */
export function createServer(config: BunServerConfig): BunServerHandle {
  const {
    websocket: configuredWebSocket,
    socket,
    development,
    bun: bunExtra,
    port = 3000,
    hostname,
  } = config;
  const unix = unixListenTarget('createServer', config);
  const socketRoutePrefix = socket?.route.path.replace(/\*socketPath$/, '');
  // Boundary cast: Bun's handler data is opaque to the lifecycle wrapper. The
  // wrapper preserves the same socket object and only observes open/close;
  // consumer and bun-engine handlers retain their own typed data internally.
  // biome-ignore lint/plugin/no-type-assertions: the wrapper hands the socket on untouched, see above.
  const websocket = (configuredWebSocket ?? socket?.websocket) as
    | Bun.WebSocketHandler<unknown>
    | undefined;
  const openSockets = new Set<Bun.ServerWebSocket<unknown>>();
  const socketDrainWaiters = new Set<() => void>();
  let hadWebSockets = false;
  const resolveSocketDrain = () => {
    if (openSockets.size !== 0) return;
    for (const resolve of socketDrainWaiters) resolve();
    socketDrainWaiters.clear();
  };
  const waitForSocketDrain = () => {
    if (openSockets.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => socketDrainWaiters.add(resolve));
  };
  const trackedWebSocket: typeof websocket = websocket
    ? {
        ...websocket,
        open(ws: Bun.ServerWebSocket<unknown>) {
          hadWebSockets = true;
          openSockets.add(ws);
          websocket.open?.(ws);
        },
        close(ws: Bun.ServerWebSocket<unknown>, code: number, reason: string) {
          openSockets.delete(ws);
          resolveSocketDrain();
          websocket.close?.(ws, code, reason);
        },
      }
    : undefined;

  let runtime: BunServer | undefined;
  const unixCleanup = createUnixSocketCleanup();
  const requireRuntime = (): BunServer => {
    if (!runtime)
      throw new Error('[stitchkit] Bun server lifecycle started before Bun.serve');
    return runtime;
  };
  const adapter: ShutdownAdapter = {
    beginShutdown: () => socket?.beginShutdown(),
    pendingRequests: () => runtime?.pendingRequests ?? 0,
    pendingWebSockets: () => openSockets.size,
    async closeRealtime() {
      const logicalClose = socket?.close();
      // bun-engine and raw lanes expose no physical-completion Promise. Start a
      // normal close handshake for every tracked socket, then wait for Bun's
      // close callback. The shared lifecycle deadline owns the fallback to
      // terminate() for any socket Bun still reports as open at that boundary.
      for (const ws of openSockets) ws.close(1001, 'Server shutting down');
      await Promise.all([logicalClose, waitForSocketDrain()]);
    },
    async terminateRealtime() {
      const count = openSockets.size;
      const physicalClose = waitForSocketDrain();
      for (const ws of [...openSockets]) ws.terminate();
      await physicalClose;
      return count;
    },
    async stopGracefully() {
      // After all accepted work and tracked WebSockets are physically gone,
      // stop(true) only closes idle keep-alive transports; it cannot abort
      // application work. Bun's stop(false) otherwise remains pending after an
      // upgraded socket even when pendingWebSockets has already reached zero.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const server = requireRuntime();
      if (server.pendingRequests === 0 && openSockets.size === 0) {
        try {
          const stopping = server.stop(true);
          if (!hadWebSockets) await stopping;
          else void stopping.catch(() => undefined);
        } finally {
          unixCleanup.clean();
        }
        return;
      }
      // Pending work at entry. `stop(false)` still performs the graceful stop — it refuses new
      // connections and lets in-flight requests finish — but its Promise cannot be the
      // completion signal here for the same reason the branch above refuses to await
      // `stop(true)`: one upgrade in this server's lifetime leaves it pending for good, and a
      // finite response in flight beside a WebSocket would turn a clean shutdown into a
      // deadline force.
      try {
        const stopping = server.stop(false);
        if (!hadWebSockets) {
          await stopping;
          return;
        }
        void stopping.catch(() => undefined);
        await waitForRequestDrain(server);
      } finally {
        unixCleanup.clean();
      }
    },
    async forceStop() {
      try {
        const logicalClose = socket?.close();
        const physicalClose = waitForSocketDrain();
        for (const ws of [...openSockets]) ws.terminate();
        const stopping = requireRuntime().stop(true);
        // Bun 1.3.14 closes the listener synchronously and emits the physical
        // server-side WebSocket close callback, but its stop Promise remains
        // pending after an upgraded connection. The tracker callback is therefore
        // the physical completion boundary; awaiting `stopping` would deadlock an
        // otherwise closed server.
        if (!hadWebSockets) await stopping;
        else void stopping.catch(() => undefined);
        await Promise.all([logicalClose, physicalClose]);
      } finally {
        unixCleanup.clean();
      }
    },
  };
  const lifecycle = createServerLifecycle(() => adapter);

  const handler = createHandler(config);
  const consumerFetch = config.wrapFetch ? config.wrapFetch(handler) : handler;
  const admittedFetch = lifecycle.wrapFetch(consumerFetch);
  const proxyOrigin = config.proxyOrigin && createProxyOrigin(config.proxyOrigin);
  const fetch: BunFetchHandler = async (request, server) => {
    const normalized =
      proxyOrigin && server ? proxyOrigin.normalize(request, server) : request;
    if (normalized instanceof Response) return normalized;
    if (socket && socketRoutePrefix) {
      const pathname = new URL(normalized.url).pathname;
      if (pathname.startsWith(socketRoutePrefix)) {
        return await socket.route.handler(normalized, {
          params: { socketPath: pathname.slice(socketRoutePrefix.length) },
          server,
        });
      }
    }
    return admittedFetch(normalized, server);
  };

  if (unix !== undefined) {
    const bound = serveOnUnixSocket(unix, {
      bunExtra,
      development,
      websocket: trackedWebSocket,
      fetch,
    });
    runtime = bound.server;
    unixCleanup.track(bound.owned);
  } else {
    runtime = listenOnTcpPort({
      port,
      hostname,
      bunExtra,
      development,
      websocket: trackedWebSocket,
      fetch,
    });
    noteIdleTimeout(runtime, bunExtra?.idleTimeout ?? DEFAULT_IDLE_TIMEOUT_SECONDS);
  }

  const server = runtime;
  proxyOrigin?.bind(server);
  return {
    // In unix mode this is `unix://<path>` — an identifier, not a fetchable
    // address (clients dial the path via `createUnixClientTransport`).
    url:
      unix !== undefined
        ? `unix://${unix.path}`
        : server.url.toString().replace(/\/$/, ''),
    port: server.port ?? (unix !== undefined ? 0 : port),
    runtime: server,
    get status() {
      return lifecycle.status;
    },
    shutdown: lifecycle.shutdown,
  };
}
