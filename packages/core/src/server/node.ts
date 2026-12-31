import type { Server as HttpServer, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { ServerRequest, Server as SrvxServer } from 'srvx';
import { FastResponse, serve } from 'srvx/node';
import { isFetchBlockedPort } from '../internal/fetch-port';
import { wholeBodyOf } from '../internal/json-response';
import { createHandler } from './create';
import { createNodeUpgrades, type NodeUpgradeHandler } from './node-upgrade';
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
  /**
   * Takes a connection whose caller asks for another protocol (`Connection: Upgrade`), such as
   * plain bytes both ways. No route, hook or `wrapFetch` runs before it, so it decides itself who
   * may come in. `shutdown()` waits `realtimeCloseTimeoutMs` for these connections and then cuts
   * them. Without it such a request goes to the routes like any other. Mutually exclusive with
   * `socket`, which answers every upgrade.
   */
  onUpgrade?: NodeUpgradeHandler;
}

// Type via the root `srvx` entrypoint instead of `ReturnType<typeof serve>` from `srvx/node`:
// `srvx@1.0.10/dist/adapters/node.d.mts` references DOM-only `HeadersInit` on an internal helper,
// breaking strict `--lib ES2023 --skipLibCheck false` consumers without DOM libs.
// biome-ignore lint/plugin/no-useless-type-alias: the public name of a peer's type.
export type NodeRuntimeServer = SrvxServer; // alias: a public name.
export type NodeServerHandle = ManagedServerHandle<NodeRuntimeServer>;

/**
 * A JSON answer in one piece and with its length. srvx reads every `Response` as a stream, and on a Unix
 * socket under Bun each part of the chunked form is a write of its own: five for one small answer.
 */
async function inOnePiece(answer: Promise<Response>): Promise<Response> {
  const response = await answer;
  const body = wholeBodyOf(response);
  if (body === undefined) return response;
  const { status, statusText, headers } = response;
  return new FastResponse(body, { status, statusText, headers });
}

export async function serveNode(config: NodeServerConfig): Promise<NodeServerHandle> {
  const {
    port = 3000,
    hostname,
    socket,
    onUpgrade,
    unix: listenOn,
    wrapFetch,
    ...handlerConfig
  } = config;
  if (socket && onUpgrade)
    throw new Error(
      '[stitchkit] serveNode: `onUpgrade` cannot stand beside `socket`, which answers every upgrade',
    );
  const unix = listenOn === undefined ? undefined : unixListenTarget('serveNode', config);
  const allowedUids = typeof listenOn === 'object' ? listenOn.allowedUids : undefined;
  const acceptor = unix && createUnixAcceptor(unix, allowedUids);
  const handler = createHandler(handlerConfig);

  let runtime: NodeRuntimeServer | undefined;
  let nodeServer: HttpServer | undefined;
  const sockets = new Set<Socket>();
  const upgrades = createNodeUpgrades({
    onUpgrade,
    peerOf: (connection) => acceptor?.peerOf(connection),
  });
  const responses = new Set<ServerResponse>();
  let isStopping = false;
  /**
   * Connections without an answer on its way, also those that have asked nothing: they carry no work
   * a graceful stop waits for. An upgraded one ends in the realtime phase before.
   */
  const closeIdleSockets = () => {
    const busy = new Set([...responses].map((response) => response.req.socket));
    for (const activeSocket of sockets)
      if (!busy.has(activeSocket) && !upgrades.open.has(activeSocket))
        activeSocket.destroy();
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
    beginShutdown() {
      upgrades.beginShutdown();
      socket?.beginShutdown();
    },
    pendingRequests: () => responses.size,
    // Engine.IO drops clientsCount when it initiates close, before the upgraded
    // TCP socket has necessarily emitted `close`. The physical set is the
    // lifecycle truth on Node.
    pendingWebSockets: () => upgrades.open.size,
    closeRealtime: () => socket?.close() ?? upgrades.closed(),
    terminateRealtime: upgrades.terminate,
    async stopGracefully() {
      isStopping = true;
      // Socket.IO owns http.Server.close() when attached.
      const closing =
        acceptor?.close() ?? (socket ? undefined : requireRuntime().close(false));
      // The connection of an answer that is still on its way is closed when it is complete.
      closeIdleSockets();
      await closing;
      // Node's close callback does not wait for upgraded connections, so always wait for the tracked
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
        return inOnePiece(admittedFetch(request));
      }
    : (request: ServerRequest) => inOnePiece(admittedFetch(request));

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
      resolveSocketDrain();
    });
  });
  upgrades.attach(nodeServer);
  nodeServer.prependListener('request', (_request, response) => {
    responses.add(response);
    const complete = () => {
      responses.delete(response);
      // After Node has settled the connection itself.
      if (isStopping) setImmediate(closeIdleSockets);
    };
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
