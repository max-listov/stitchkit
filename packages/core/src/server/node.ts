import type { Server as HttpServer, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { ServerRequest, Server as SrvxServer } from 'srvx';
import { serve } from 'srvx/node';
import { isFetchBlockedPort } from '../internal/fetch-port';
import { createHandler } from './create';
import {
  createServerLifecycle,
  type ManagedServerHandle,
  type ShutdownAdapter,
} from './shutdown';
import type { FetchComposition, HandlerConfig } from './types';
import { createUnixAcceptor } from './unix-accept';
import { type NodeUnixListenConfig, unixListenTarget } from './unix-listen';

export interface NodeSocketLifecycle {
  attach(server: HttpServer): void;
  beginShutdown(): void;
  close(): Promise<void>;
  connections(): number;
}

export interface NodeServerConfig extends HandlerConfig, FetchComposition {
  port?: number;
  hostname?: string;
  /**
   * Listen on a unix domain socket instead of a TCP port, with the same rules for the file as
   * `createServer({ unix })`. Mutually exclusive with `port`, `hostname` and `socket`. On Bun the
   * process behind each request is known: read it with `unixPeerOf(ctx)`.
   */
  unix?: NodeUnixListenConfig;
  /** A full Socket.IO lifecycle from `createSocketIOServer`. */
  socket?: NodeSocketLifecycle;
}

// Type via the root `srvx` entrypoint instead of `ReturnType<typeof serve>` from `srvx/node`:
// `srvx@1.0.10/dist/adapters/node.d.mts` references DOM-only `HeadersInit` on an internal helper,
// breaking strict `--lib ES2023 --skipLibCheck false` consumers without DOM libs.
// biome-ignore lint/plugin/no-useless-type-alias: the public name of a peer's type.
export type NodeRuntimeServer = SrvxServer; // alias: a public name.
export type NodeServerHandle = ManagedServerHandle<NodeRuntimeServer>;

export async function serveNode(config: NodeServerConfig): Promise<NodeServerHandle> {
  const {
    port = 3000,
    hostname,
    socket,
    unix: listenOn,
    wrapFetch,
    ...handlerConfig
  } = config;
  const unix = listenOn === undefined ? undefined : unixListenTarget('serveNode', config);
  const allowedUids = typeof listenOn === 'object' ? listenOn.allowedUids : undefined;
  const acceptor = unix && createUnixAcceptor(unix, allowedUids);
  const handler = createHandler(handlerConfig);

  let runtime: NodeRuntimeServer | undefined;
  let nodeServer: HttpServer | undefined;
  const sockets = new Set<Socket>();
  const upgradedSockets = new Set<Socket>();
  const responses = new Set<ServerResponse>();
  /** Connections without a request in flight: they carry no work a graceful stop waits for. */
  const closeIdleSockets = () => {
    const busy = new Set([...responses].map((response) => response.req.socket));
    for (const activeSocket of sockets)
      if (!busy.has(activeSocket)) activeSocket.destroy();
  };
  const socketDrainWaiters = new Set<() => void>();
  const resolveSocketDrain = () => {
    if (sockets.size !== 0) return;
    for (const resolve of socketDrainWaiters) resolve();
    socketDrainWaiters.clear();
  };
  const waitForSocketDrain = () => {
    if (sockets.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => socketDrainWaiters.add(resolve));
  };
  const waitForUpgradedSocketDrain = () => {
    if (upgradedSockets.size === 0) return Promise.resolve();
    return Promise.all(
      [...upgradedSockets].map(
        (activeSocket) =>
          new Promise<void>((resolve) => {
            if (activeSocket.closed) resolve();
            else activeSocket.once('close', () => resolve());
          }),
      ),
    ).then(() => undefined);
  };
  const requireRuntime = (): NodeRuntimeServer => {
    if (!runtime)
      throw new Error('[stitchkit] Node server lifecycle started before srvx');
    return runtime;
  };
  const requireNodeServer = (): HttpServer => {
    if (!nodeServer) throw new Error('[stitchkit] Node HTTP server is unavailable');
    return nodeServer;
  };

  const adapter: ShutdownAdapter = {
    beginShutdown: () => socket?.beginShutdown(),
    pendingRequests: () => responses.size,
    // Engine.IO drops clientsCount when it initiates close, before the upgraded
    // TCP socket has necessarily emitted `close`. The physical set is the
    // lifecycle truth on Node.
    pendingWebSockets: () => upgradedSockets.size,
    closeRealtime: () => socket?.close() ?? Promise.resolve(),
    async terminateRealtime() {
      const count = upgradedSockets.size;
      const physicalClose = waitForUpgradedSocketDrain();
      for (const activeSocket of [...upgradedSockets]) activeSocket.destroy();
      await physicalClose;
      return count;
    },
    async stopGracefully() {
      if (acceptor) {
        const accepting = acceptor.close();
        closeIdleSockets();
        await waitForSocketDrain();
        await accepting;
        return;
      }
      const runtimeClose = socket ? Promise.resolve() : requireRuntime().close(false);
      // Once listener close has begun, proactively close idle keep-alive
      // connections. They carry no response work and otherwise can outlive the
      // managed result even though all application work is complete.
      requireNodeServer().closeIdleConnections?.();
      await runtimeClose;
      // Socket.IO owns http.Server.close() when attached. Node's close callback
      // does not wait for upgraded connections, so always wait for the tracked
      // transport sockets as a separate physical completion barrier.
      await waitForSocketDrain();
    },
    async forceStop() {
      const activeServer = requireNodeServer();
      const accepting = acceptor?.close();
      const logicalClose = socket?.close();
      const physicalClosures = [...sockets].map(
        (activeSocket) =>
          new Promise<void>((resolve) => {
            if (activeSocket.closed) resolve();
            else activeSocket.once('close', () => resolve());
          }),
      );
      activeServer.closeAllConnections?.();
      for (const activeSocket of sockets) activeSocket.destroy();
      if (logicalClose) await logicalClose;
      else await requireRuntime().close(true);
      await Promise.all([...physicalClosures, accepting]);
      // A force result is emitted only after every tracked transport socket is
      // closed. Some runtimes do not emit ServerResponse.close after destroy;
      // the at-force snapshot already preserves those aborted responses.
      responses.clear();
    },
  };
  const lifecycle = createServerLifecycle(() => adapter);
  const consumerFetch = wrapFetch ? wrapFetch(handler) : handler;
  const admittedFetch = lifecycle.wrapFetch(consumerFetch);
  const fetch = acceptor
    ? (request: ServerRequest) => {
        acceptor.identify(request);
        return admittedFetch(request);
      }
    : admittedFetch;

  // The kernel may assign a WHATWG Fetch-blocked port (4045 is one real
  // example) even though it is a perfectly valid free TCP port. Reject only
  // those port-0 allocations before attaching provider lifecycles or exposing
  // the handle; explicit consumer ports remain consumer-owned configuration.
  for (;;) {
    runtime = serve({
      ...(unix ? { manual: true } : { port, hostname }),
      fetch,
      gracefulShutdown: false,
    });
    if (!unix) await runtime.ready();

    const candidate = runtime.node?.server;
    if (!candidate || !('maxRequestsPerSocket' in candidate)) {
      await runtime.close(true);
      throw new Error(
        '[stitchkit] serveNode: expected a node:http.Server for the managed lifecycle.',
      );
    }

    if (unix) {
      nodeServer = candidate;
      break;
    }

    const candidateUrl = runtime.url ?? `http://${hostname ?? 'localhost'}:${port}`;
    const candidatePort = Number(new URL(candidateUrl).port) || port;
    if (port === 0 && isFetchBlockedPort(candidatePort)) {
      await runtime.close(true);
      continue;
    }

    nodeServer = candidate;
    break;
  }
  nodeServer.on('connection', (activeSocket) => {
    sockets.add(activeSocket);
    activeSocket.once('close', () => {
      sockets.delete(activeSocket);
      upgradedSockets.delete(activeSocket);
      resolveSocketDrain();
    });
  });
  nodeServer.on('upgrade', (request) => upgradedSockets.add(request.socket));
  nodeServer.prependListener('request', (_request, response) => {
    responses.add(response);
    const complete = () => responses.delete(response);
    response.once('finish', complete);
    response.once('close', complete);
  });

  socket?.attach(nodeServer);
  acceptor?.listen(nodeServer);

  const listenUrl = runtime.url ?? `http://${hostname ?? 'localhost'}:${port}`;
  const resolvedPort = Number(new URL(listenUrl).port) || port;
  const resolvedHost = hostname ?? 'localhost';
  const server = runtime;

  return {
    // In unix mode an identifier, not an address to fetch, as for `createServer({ unix })`.
    url: unix ? `unix://${unix.path}` : `http://${resolvedHost}:${resolvedPort}`,
    port: unix ? 0 : resolvedPort,
    runtime: server,
    get status() {
      return lifecycle.status;
    },
    shutdown: lifecycle.shutdown,
  };
}
