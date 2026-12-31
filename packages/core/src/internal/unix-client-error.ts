import type { DeliveryState } from './delivery-state';

/** Own `name` tag on `UnixClientTransportError` instances. */
export const UNIX_CLIENT_TRANSPORT_ERROR_NAME = 'UnixClientTransportError' as const;

/** Every failure code the explicit Unix client transport emits: the one list its readers share. */
export const UNIX_CLIENT_TRANSPORT_ERROR_CODES = [
  'UNIX_CLIENT_CLOSED',
  'UNIX_CONNECT_FAILED',
  'UNIX_DELIVERY_UNCERTAIN',
  'UNIX_HEADERS_TIMEOUT',
  'UNIX_HEADERS_TOO_LARGE',
  'UNIX_CONNECTION_LIMIT',
  'UNIX_REDIRECT_REFUSED',
  'UNIX_REQUEST_TOO_LARGE',
  'UNIX_RESPONSE_TOO_LARGE',
  'UNIX_RESPONSE_ABORTED',
  'UNIX_TARGET_REFUSED',
] as const;

/** Stable failure codes emitted by the explicit Unix client transport. */
export type UnixClientTransportErrorCode =
  (typeof UNIX_CLIENT_TRANSPORT_ERROR_CODES)[number];

/** Cross-chunk brand for `UnixClientTransportError`, mirroring `AppError` and `ApiError`. */
const UNIX_CLIENT_TRANSPORT_ERROR_BRAND = Symbol.for(
  'stitchkit.UnixClientTransportError',
);

/** A failed call over a Unix socket: its `code`, and in `delivery` whether the service may have received it. */
export class UnixClientTransportError extends Error {
  public readonly socketPath?: string;

  constructor(
    public readonly code: UnixClientTransportErrorCode,
    message: string,
    public readonly delivery: DeliveryState = 'possibly-dispatched',
    options?: ErrorOptions & { readonly socketPath?: string },
  ) {
    super(message, options);
    this.name = UNIX_CLIENT_TRANSPORT_ERROR_NAME;
    if (options?.socketPath !== undefined) this.socketPath = options.socketPath;
    // Non-enumerable own brand — invisible to JSON / spread, survives bundler chunk splits.
    Object.defineProperty(this, UNIX_CLIENT_TRANSPORT_ERROR_BRAND, { value: true });
  }

  /** Cross-chunk/realm predicate that rejects prototype-delegated fakes (`Object.create`). */
  static is(error: unknown): error is UnixClientTransportError {
    return (
      typeof error === 'object' &&
      error !== null &&
      Object.hasOwn(error, UNIX_CLIENT_TRANSPORT_ERROR_BRAND)
    );
  }

  /** Brand-backed `instanceof` so separate bundle chunks recognize each other's instances. */
  static [Symbol.hasInstance](value: unknown): boolean {
    return UnixClientTransportError.is(value);
  }
}

/** Construct a `UnixClientTransportError` with `socketPath` and optional `cause` attached. */
export function unixTransportError(
  socketPath: string,
  code: UnixClientTransportErrorCode,
  message: string,
  delivery: DeliveryState = 'possibly-dispatched',
  cause?: unknown,
): UnixClientTransportError {
  return new UnixClientTransportError(code, message, delivery, {
    socketPath,
    ...(cause !== undefined && { cause }),
  });
}
