/**
 * Compose one Bun `websocket` handler from several independent lanes.
 *
 * `Bun.serve` accepts a **single** `websocket` handler. `@socket.io/bun-engine`
 * claims it (via `createSocketIOServer().websocket`). A project that also wants a
 * second, truly-raw binary WebSocket lane on the same server — a high-frequency
 * stream (PCM, video, large transfers) with no Socket.IO framing — has to
 * hand-compose that one handler: route each socket to the engine or to its own
 * raw handlers.
 *
 * The fragile part is the discriminator. Routing *to* Socket.IO means asking
 * "is this an engine socket?", which forces inspecting the engine's opaque
 * `ws.data` — a brittle guard, hard to keep cast-free. The fix here is to invert
 * it: a raw lane stamps **its own** marker onto `ws.data` at upgrade time and is
 * matched positively; Socket.IO is simply the **fallback** lane (matched last,
 * `() => true`). The engine's data is therefore never inspected.
 *
 * Cast-free: each lane carries a type-predicate `match` that narrows
 * `ServerWebSocket<unknown>` to its own data type, so the typed handlers are
 * invoked without a single `as`.
 *
 * Bun-only. On Node, Socket.IO drives sockets through the `node:http.Server`
 * `upgrade` event (`serveNode({ socket })`) — a different model, and a raw lane
 * there would be a separate upgrade handler, not this composition.
 */
import type { ServerWebSocket, WebSocketHandler } from 'bun';

/** One lane of a composed handler — a typed slice of the single Bun websocket. */
export interface WebSocketLane<TData> {
  /**
   * Type-predicate selecting the sockets this lane owns — usually a check on
   * `ws.data` set at upgrade. As a predicate it narrows `ws` to the lane's data
   * type, which is what keeps the handler call cast-free.
   */
  match: (ws: ServerWebSocket<unknown>) => ws is ServerWebSocket<TData>;
  /** Handlers for this lane's sockets — `ws.data` is fully typed as `TData`. */
  handlers: WebSocketHandler<TData>;
}

/** A lane already bridged to the loose (`unknown`) data type, ready to compose. */
export interface ComposedLane {
  match: (ws: ServerWebSocket<unknown>) => boolean;
  handlers: WebSocketHandler<unknown>;
}

/**
 * Server-wide WebSocket tuning for the composed handler. Bun applies these to
 * every socket on the server (they cannot be per-lane), so set them to the most
 * permissive value across lanes — a raw binary lane typically needs a larger
 * `maxPayloadLength` than Socket.IO's default (its `maxHttpBufferSize`, 1 MB).
 */
export type WebSocketComposeConfig = Omit<
  WebSocketHandler<unknown>,
  'open' | 'message' | 'close' | 'drain' | 'ping' | 'pong'
>;

/**
 * Build a `ComposedLane` from typed handlers. Each callback is wrapped so it
 * fires only for sockets the lane's `match` predicate claims — narrowing `ws`
 * to `ServerWebSocket<TData>` for the typed handler. This is the one bridge from
 * Bun's single untyped `websocket` to a typed, per-lane handler, and it holds
 * no casts.
 */
export function webSocketLane<TData>(lane: WebSocketLane<TData>): ComposedLane {
  const { match, handlers } = lane;
  const { backpressureLimit } = handlers;
  return {
    match,
    handlers: {
      ...(backpressureLimit !== undefined && { backpressureLimit }),
      message(ws, message) {
        if (match(ws)) handlers.message?.(ws, message);
      },
      open(ws) {
        if (match(ws)) handlers.open?.(ws);
      },
      close(ws, code, reason) {
        if (match(ws)) handlers.close?.(ws, code, reason);
      },
      drain(ws) {
        if (match(ws)) handlers.drain?.(ws);
      },
      ping(ws, data) {
        if (match(ws)) handlers.ping?.(ws, data);
      },
      pong(ws, data) {
        if (match(ws)) handlers.pong?.(ws, data);
      },
    },
  };
}

/**
 * Bun has one limit for all lanes and drops what is above it. A lane that closes its connections at a
 * limit of its own, as Socket.IO does, never gets there when Bun drops first.
 */
function sharedBackpressureLimit(
  lanes: readonly ComposedLane[],
  given: number | undefined,
): number | undefined {
  const largest = lanes.reduce<number | undefined>((most, { handlers }) => {
    const limit = handlers.backpressureLimit;
    // `0` is no limit at all.
    if (limit === undefined || most === 0) return most;
    return limit === 0 ? 0 : Math.max(most ?? 0, limit);
  }, undefined);
  if (given === undefined || given === 0) return given ?? largest;
  if (largest !== undefined && (largest === 0 || given < largest)) {
    throw new RangeError(
      `[stitchkit] composeWebSocketHandlers: backpressureLimit ${given} is less than the ${largest === 0 ? 'unlimited one' : largest} of a lane, so Bun would drop its messages without a word. Leave it out, or lower the limit of the lane (\`unsent.limitBytes\` of createSocketIOServer).`,
    );
  }
  return given;
}

/**
 * Compose lanes into the single `websocket` handler for `createServer`. On each
 * callback the first lane whose `match` claims the socket handles it — so put
 * specific lanes (raw markers) first and the catch-all (Socket.IO,
 * `socketIoLane`) last. `config` carries the server-wide tuning; without a `backpressureLimit` in it
 * the largest one of the lanes holds.
 *
 * ```ts
 * const ws = composeWebSocketHandlers(
 *   [webSocketLane({ match: isPcmSocket, handlers: pcmHandlers }), socketIoLane(socket.websocket)],
 *   { maxPayloadLength: 16 * 1024 * 1024 },
 * )
 * createServer({ socket, websocket: ws, rawRoutes: [pcmUpgradeRoute] })
 * ```
 */
export function composeWebSocketHandlers(
  lanes: ComposedLane[],
  config?: WebSocketComposeConfig,
): WebSocketHandler<unknown> {
  const pick = (ws: ServerWebSocket<unknown>): ComposedLane | undefined =>
    lanes.find((lane) => lane.match(ws));

  const backpressureLimit = sharedBackpressureLimit(lanes, config?.backpressureLimit);

  return {
    ...config,
    ...(backpressureLimit !== undefined && { backpressureLimit }),
    message(ws, message) {
      pick(ws)?.handlers.message?.(ws, message);
    },
    open(ws) {
      pick(ws)?.handlers.open?.(ws);
    },
    close(ws, code, reason) {
      pick(ws)?.handlers.close?.(ws, code, reason);
    },
    drain(ws) {
      pick(ws)?.handlers.drain?.(ws);
    },
    ping(ws, data) {
      pick(ws)?.handlers.ping?.(ws, data);
    },
    pong(ws, data) {
      pick(ws)?.handlers.pong?.(ws, data);
    },
  };
}
