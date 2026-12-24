/**
 * Accepts connections on a Unix socket and gives each one to the HTTP server of the runtime.
 *
 * `srvx` always resolves a TCP port, and an HTTP server that listens itself hides the accepted
 * socket. `node:http` takes a connection somebody else accepted, so the accepting side stands
 * here, asks the kernel for the peer, and no byte of HTTP is read outside the runtime's parser.
 */
import type { Server as HttpServer } from 'node:http';
import { createServer, type Server } from 'node:net';
import type { ServerRequest } from 'srvx';
import type { UnixPeer } from '../internal/local-peer';
import { unixPeerReader } from '../internal/unix-peer';
import { defineRequestIngress, type RequestIngressSource } from './request-ingress';
import {
  createUnixSocketCleanup,
  listenOnUnixSocket,
  type UnixListenTarget,
} from './unix-listen';

const MAX_UID = 0xffff_ffff;
const peers = defineRequestIngress<UnixPeer>('unix-peer');

/**
 * The process that sent this request over the Unix socket of `serveNode({ unix })`, as the kernel
 * names it. `undefined` for a request that came another way, and on Node, which cannot ask the
 * kernel: treat it as a caller nobody knows.
 */
export function unixPeerOf(ctx: RequestIngressSource): UnixPeer | undefined {
  return peers.from(ctx);
}

/** The peers of one listener, by connection. */
export interface UnixAcceptor {
  /** Puts the peer of the request's connection on the request, before anything handles it. */
  identify(request: ServerRequest): void;
  /** Starts accepting for `http`. */
  listen(http: HttpServer): void;
  /** Accepts no more, removes the socket file, and resolves when the last connection has ended. */
  close(): Promise<void>;
}

/** Binds nothing until `listen`. */
export function createUnixAcceptor(
  target: UnixListenTarget,
  allowedUids?: readonly number[],
): UnixAcceptor {
  const allowed = allowedUids && new Set(allowedUids);
  for (const uid of allowed ?? [])
    if (!Number.isInteger(uid) || uid < 0 || uid > MAX_UID)
      throw new Error(
        `[stitchkit] serveNode: \`allowedUids\` holds ${uid}, which is no user ID`,
      );
  if (allowed && !unixPeerReader())
    throw new Error(
      '[stitchkit] serveNode: `allowedUids` needs a runtime that can ask the kernel who connects: Bun on macOS or Linux',
    );
  const file = createUnixSocketCleanup();
  const known = new WeakMap<object, UnixPeer>();
  let acceptor: Server | undefined;
  let closed: Promise<void> | undefined;
  return {
    identify(request) {
      const connection = request.runtime?.node?.req.socket;
      const peer = connection && known.get(connection);
      if (peer) peers.attach(request, peer);
    },
    listen(http) {
      const readPeer = unixPeerReader();
      const { server, owned } = listenOnUnixSocket<Server>({
        caller: 'serveNode',
        target,
        listen: (path) =>
          // An HTTP client may end its side and still read the answer.
          createServer({ allowHalfOpen: true }, (connection) => {
            const peer = readPeer?.(connection);
            if (allowed && !(peer && allowed.has(peer.uid))) {
              connection.destroy();
              return;
            }
            if (peer) known.set(connection, peer);
            http.emit('connection', connection);
          }).listen(path),
        stop: (started) => void started.close(),
      });
      acceptor = server;
      file.track(owned);
    },
    close() {
      closed ??= new Promise<void>((resolve) => {
        if (acceptor) acceptor.close(() => resolve());
        else resolve();
        file.clean();
      });
      return closed;
    },
  };
}
