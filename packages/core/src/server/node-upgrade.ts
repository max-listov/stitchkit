/**
 * The connections of `serveNode` that stopped being HTTP: who may take one, and how they end.
 *
 * The runtime holds a request that asks for an upgrade as soon as one listener for it exists, and
 * answers it like any other request when none does. So nothing listens here until something can
 * answer: without `onUpgrade` and without a realtime server the routes give the answer.
 */
import { type Server as HttpServer, type IncomingMessage, STATUS_CODES } from 'node:http';
import type { Socket } from 'node:net';
import type { UnixPeer } from '../internal/local-peer';

/** A connection whose caller asked for another protocol than HTTP. */
export interface NodeUpgrade {
  /** The request as the runtime parsed it. No route, hook or `wrapFetch` has seen it. */
  readonly request: IncomingMessage;
  /**
   * The connection itself. Write the answer (`HTTP/1.1 101 Switching Protocols`) and then your
   * bytes; the first bytes of the caller are already in it. Either side may end first and still
   * read what the other sends.
   */
  readonly socket: Socket;
  /** The calling process, as `unixPeerOf` names it; `undefined` where nobody could tell. */
  readonly peer: UnixPeer | undefined;
}

export type NodeUpgradeHandler = (upgrade: NodeUpgrade) => void | Promise<void>;

export interface NodeUpgrades {
  /** The connections still open. */
  readonly open: ReadonlySet<Socket>;
  attach(server: HttpServer): void;
  /** Refuses every further upgrade. */
  beginShutdown(): void;
  /** Resolves when the connections open now have closed. */
  closed(): Promise<void>;
  /** Cuts the open connections and resolves with their number when they have closed. */
  terminate(): Promise<number>;
}

/** An answer in place of the protocol, for a socket the HTTP server has let go of. */
function refuse(socket: Socket, status: 500 | 503): void {
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    () => socket.destroy(),
  );
}

export function createNodeUpgrades(config: {
  readonly onUpgrade: NodeUpgradeHandler | undefined;
  readonly peerOf: (socket: Socket) => UnixPeer | undefined;
}): NodeUpgrades {
  const { onUpgrade, peerOf } = config;
  const open = new Set<Socket>();
  let isStopping = false;

  const track = ({ socket }: IncomingMessage) => {
    open.add(socket);
    socket.once('close', () => open.delete(socket));
  };
  const closed = () =>
    Promise.all(
      [...open].map(
        (socket) =>
          new Promise<void>((resolve) => {
            if (socket.closed) resolve();
            else socket.once('close', () => resolve());
          }),
      ),
    ).then(() => undefined);

  const handOver = async (
    handler: NodeUpgradeHandler,
    request: IncomingMessage,
    head: Buffer,
  ): Promise<void> => {
    const { socket } = request;
    // The HTTP server took its own listener away, and an `error` nobody hears ends the process:
    // a caller that dies would take the service with it. `close` follows and tells the handler.
    socket.on('error', () => undefined);
    if (isStopping) {
      refuse(socket, 503);
      return;
    }
    if (head.length > 0) socket.unshift(head);
    const written = socket.bytesWritten;
    try {
      await handler({ request, socket, peer: peerOf(socket) });
    } catch (error) {
      console.error('[stitchkit] serveNode: onUpgrade failed', error);
      if (socket.bytesWritten === written && socket.writable) refuse(socket, 500);
      else socket.destroy();
    }
  };

  return {
    open,
    attach(server) {
      const whenListened = (event: string | symbol) => {
        if (event !== 'upgrade') return;
        server.off('newListener', whenListened);
        server.prependListener('upgrade', track);
      };
      server.on('newListener', whenListened);
      if (onUpgrade)
        server.on('upgrade', (request, _socket, head) => {
          void handOver(onUpgrade, request, head);
        });
    },
    beginShutdown() {
      isStopping = true;
    },
    closed,
    async terminate() {
      const count = open.size;
      const ended = closed();
      for (const socket of [...open]) socket.destroy();
      await ended;
      return count;
    },
  };
}
