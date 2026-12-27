/**
 * The time after which the runtime closes a connection on which nothing moves.
 *
 * Bun does this after ten seconds by default, also while a handler still works on the answer.
 */

import { resolveLifecycleRequest } from './http-stream-lifetime';

/**
 * Set the limit of the connection this request came on; `0` is none.
 *
 * Duck-typed on purpose: `createHandler` is Web Fetch-clean (→ ADR 0013), so
 * this file must not name a Bun type. A runtime without per-request timeouts
 * simply has no such method and needs nothing done.
 */
export function applyIdleTimeout(
  server: unknown,
  request: Request,
  seconds: number,
): void {
  if (typeof server !== 'object' || server === null) return;
  const timeout = Reflect.get(server, 'timeout');
  if (typeof timeout !== 'function') return;
  try {
    Reflect.apply(timeout, server, [resolveLifecycleRequest(request), seconds]);
  } catch {
    // A runtime that has the method but refuses this request is not a reason to
    // fail the call. A subscription has its heartbeat as the portable half of the defence.
  }
}

const limits = new WeakMap<object, number>();

/** Remembers the limit a server was started with: the runtime does not tell it back. */
export function noteIdleTimeout(server: object, seconds: number): void {
  limits.set(server, seconds);
}

/**
 * Lifts the limit while an operation that declares its own `timeout` is answered, and gives back
 * the call that restores it: the connection is kept for the next request, and an idle one has to
 * end. Call it when the body has arrived, because from then on the connection is quiet for a good
 * reason. A stream sets a limit of its own, and a server that `createServer` did not start keeps
 * the one its application gave it.
 */
export function suspendIdleTimeout(
  server: unknown,
  request: Request,
  operation: { readonly timeout?: number; readonly stream?: unknown },
): () => void {
  const limit =
    typeof server === 'object' && server !== null ? limits.get(server) : undefined;
  if (!limit || operation.timeout === undefined || operation.stream)
    return () => undefined;
  applyIdleTimeout(server, request, 0);
  return () => applyIdleTimeout(server, request, limit);
}
