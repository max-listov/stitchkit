/**
 * Who sent a request over a Unix socket. It stands apart from the accepting side, which needs
 * `node:net`, so a handler that only asks brings nothing of a runtime along.
 */
import type { UnixPeer } from '../internal/local-peer';
import { defineRequestIngress, type RequestIngressSource } from './request-ingress';

/** Where the accepting side leaves the peer of a request. */
export const unixPeers = defineRequestIngress<UnixPeer>('unix-peer');

/**
 * The process that sent this request over the Unix socket of `serveNode({ unix })`, as the kernel
 * names it. `undefined` for a request that came another way, and on Node, which cannot ask the
 * kernel: treat it as a caller nobody knows.
 */
export function unixPeerOf(ctx: RequestIngressSource): UnixPeer | undefined {
  return unixPeers.from(ctx);
}
