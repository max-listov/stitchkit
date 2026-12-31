/**
 * What a connection has not sent yet, and its limit, for `createSocketIOServer`.
 *
 * Neither engine keeps one. Bun drops a message above its own limit and only the result of `send`
 * says so, which `@socket.io/bun-engine` does not read: the connection lives on without the message.
 * On Node the queue grows until the memory is full. So the amount is looked at before each packet, on
 * both in the same way, and a connection that has reached the limit is cut off.
 */
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import type { SocketIOUnsentConfig } from './socket-io-config';

/** What Bun keeps for a connection when nothing is said. */
const DEFAULT_LIMIT_BYTES = 16 * 1024 * 1024;
/** The largest limit Bun can hold; it makes a larger one smaller without a word. */
const MAX_LIMIT_BYTES = 0xffff_ffff;

/** The part of an Engine.IO connection both engines have. */
interface EngineConnection {
  readonly transport: { readonly name: string };
  close(discard?: boolean): unknown;
  on(event: 'packetCreate', listener: (packet: { data?: unknown }) => void): unknown;
  on(event: 'flush', listener: () => void): unknown;
}

interface Engine {
  on(event: 'connection', listener: (connection: EngineConnection) => void): unknown;
}

/** The socket below a WebSocket transport: `ServerWebSocket` of Bun, or `WebSocket` of `ws`. */
interface WireSocket {
  readonly unsentBytes: number;
  /**
   * Ends the connection and forgets what is unsent. `close` would put its frame behind all of it: a
   * client with 500 KB/s sees the end of 64 MB after two minutes, and on Bun nothing can cut the
   * connection off once `close` was called.
   */
  terminate(): void;
}

/** Neither engine gives its socket away, so what is needed of it is checked here. */
function wireSocketOf(connection: EngineConnection): WireSocket | undefined {
  const socket: unknown = Reflect.get(connection.transport, 'socket');
  if (typeof socket !== 'object' || socket === null) return undefined;
  if (!('terminate' in socket) || typeof socket.terminate !== 'function')
    return undefined;
  const { terminate } = socket;
  const unsent: unknown =
    'getBufferedAmount' in socket && typeof socket.getBufferedAmount === 'function'
      ? socket.getBufferedAmount()
      : Reflect.get(socket, 'bufferedAmount');
  return {
    unsentBytes: typeof unsent === 'number' ? unsent : 0,
    terminate: () => terminate.call(socket),
  };
}

function bytesOf(data: unknown): number {
  if (typeof data === 'string') return Buffer.byteLength(data);
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return data.byteLength;
  return 0;
}

/** The namespaces of a server with their sockets, by which a connection gets its name. */
type Namespaces<TData> = ReadonlyMap<
  string,
  {
    readonly sockets: ReadonlyMap<
      string,
      { readonly id: string; readonly data: TData; readonly conn: unknown }
    >;
  }
>;

/** Who is behind a connection. Its own id is a secret of the session, so it is told to nobody. */
function peerOf<TData>(connection: unknown, namespaces: Namespaces<TData>) {
  for (const { sockets } of namespaces.values()) {
    for (const socket of sockets.values()) if (socket.conn === connection) return socket;
  }
  return undefined;
}

/** The limit of every connection of one server, and the watch over it. */
export interface UnsentGuard<TData> {
  /** The same limit for Bun itself, so it drops nothing before the connection is closed. */
  readonly tuning: { readonly backpressureLimit: number };
  /** Watches every connection that comes to this engine. */
  watch(engine: Engine, io: { readonly _nsps: Namespaces<TData> }): void;
}

export function createUnsentGuard<TData>(
  config: SocketIOUnsentConfig<TData> = {},
): UnsentGuard<TData> {
  const { limitBytes = DEFAULT_LIMIT_BYTES, onExceeded } = config;
  const name = 'SocketIOServerConfig.unsent.limitBytes';
  assertPositiveSafeInteger(name, limitBytes);
  if (limitBytes > MAX_LIMIT_BYTES) {
    throw new RangeError(`[stitchkit] ${name} must be at most ${MAX_LIMIT_BYTES}`);
  }

  const watchConnection = (
    connection: EngineConnection,
    namespaces: Namespaces<TData>,
  ): void => {
    /** What the engine keeps itself while its transport cannot write. */
    let queuedBytes = 0;
    let isClosed = false;
    connection.on('flush', () => {
      queuedBytes = 0;
    });
    connection.on('packetCreate', ({ data }) => {
      if (isClosed) return;
      const wire = wireSocketOf(connection);
      const unsentBytes = queuedBytes + (wire?.unsentBytes ?? 0);
      queuedBytes += bytesOf(data);
      // The packet that goes over the limit is still sent, so one larger than all of it arrives.
      if (unsentBytes < limitBytes) return;
      isClosed = true;
      const peer = peerOf(connection, namespaces);
      const event = {
        socketId: peer?.id,
        transport: connection.transport.name,
        unsentBytes,
        limitBytes,
      };
      try {
        if (onExceeded) onExceeded({ ...event, identity: peer?.data });
        else {
          console.warn(
            '[stitchkit] a Socket.IO connection was closed: it reads too slowly and has reached `unsent.limitBytes`',
            event,
          );
        }
      } catch (error) {
        console.error('[stitchkit] SocketIOServerConfig.unsent.onExceeded threw', error);
      } finally {
        wire?.terminate();
        // A reader of polling gets what is queued with its next request, and is closed after it.
        connection.close(wire !== undefined);
      }
    });
  };

  return {
    tuning: { backpressureLimit: limitBytes },
    watch(engine, { _nsps }) {
      engine.on('connection', (connection) => watchConnection(connection, _nsps));
    },
  };
}
