/**
 * Which process on this machine holds the other end of a loopback TCP connection.
 *
 * TCP has no counterpart of `LOCAL_PEERPID`, so the answer is searched for: the system lists the
 * sockets of each process, and the client's socket is the one whose own address is the peer's and
 * whose remote port is the server's. The server's end is another socket and never matches.
 */

import { bunFfi } from './bun-ffi';
import type { LoopbackPeer } from './local-peer';
import { darwinTable } from './loopback-peer-darwin';
import { linuxTable } from './loopback-peer-linux';
import { findHolder, loopbackBytes, type ProcessTable } from './loopback-peer-search';

/** One TCP connection as the server sees it. */
export interface LoopbackConnection {
  /** The address of the socket peer: `server.requestIP(request)?.address`, `socket.remoteAddress`. */
  readonly address: string;
  /** The port of the socket peer, from the same place. */
  readonly port: number;
  /** The port this server listens on: `server.port`, `socket.localPort`. */
  readonly serverPort: number;
}

const isPort = (value: number) => Number.isInteger(value) && value > 0 && value <= 65_535;

/** A program that calls once calls again, so its processes are looked at first. */
const RECENT_LIMIT = 16;
const recent: number[] = [];
function remember(pid: number): void {
  const known = recent.indexOf(pid);
  if (known >= 0) recent.splice(known, 1);
  recent.unshift(pid);
  recent.length = Math.min(recent.length, RECENT_LIMIT);
}

/**
 * Names the process that opened a TCP connection to this server from this machine. `undefined`
 * when the address is not a loopback one, when the connection is already closed, when the system
 * does not show the process to this account, and where there is nobody to ask: on Windows, and on
 * Node on macOS.
 *
 * Hand over the address of the socket, not one that `trustProxy` read from a header. Behind a
 * reverse proxy on this machine the proxy is the process that is named. Each call asks the system
 * again; an answer kept by port would name the next program that gets the port.
 *
 * The search looks at the connection as it is now, while `unixPeerOf` has what the kernel noted
 * when it was opened. For what only one program may do, let that program call over a Unix socket.
 */
export function loopbackPeerOf(connection: LoopbackConnection): LoopbackPeer | undefined {
  const { port, serverPort } = connection;
  const address = loopbackBytes(connection.address);
  if (!address || !isPort(port) || !isPort(serverPort)) return undefined;
  const search = { address, port, serverPort };
  let table: ProcessTable | undefined;
  if (process.platform === 'linux') table = linuxTable(search);
  else if (process.platform === 'darwin') {
    const ffi = bunFfi();
    table = ffi && darwinTable(ffi, search);
  }
  const peer = table && findHolder(table, recent);
  if (peer) remember(peer.pid);
  return peer;
}
