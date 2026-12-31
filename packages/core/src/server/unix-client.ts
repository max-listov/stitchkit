import type { ClientFetch } from '../browser/transport';
import { abortReason } from '../internal/abort-race';
import { assertTimerMs } from '../internal/deadline';
import type { DeliveryState } from '../internal/delivery-state';
import {
  assertNonNegativeSafeInteger,
  assertPositiveSafeInteger,
} from '../internal/positive-integer';
import {
  UnixClientTransportError,
  unixTransportError,
} from '../internal/unix-client-error';
import {
  assertExpectedOwnerUid,
  assertUnixSocketClientTarget,
  assertUnixSocketPathLength,
} from '../internal/unix-socket-target';
import { cloneRequestBodyBuffer, readBoundedRequestBody } from './unix-client-body';
import { bunUnixRequest, hasBunUnixRuntime } from './unix-client-bun';
import { createBunUnixPool } from './unix-client-bun-pool';
import { createNodeUnixLane } from './unix-client-node';

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_HEADERS_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONNECTIONS = 8;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_HEADER_BYTES = 64 * 1024;

/** Whether response bytes have a finite lifetime total or only bounded buffering. */
export type UnixResponseBodyMode = 'bounded' | 'streaming';

/**
 * Unix transport configuration. Unary responses are cumulatively bounded by
 * default; a long-lived stream must opt into pull-driven streaming explicitly.
 */
export type UnixClientTransportConfig = {
  /** Absolute local socket path selected by deployment configuration. */
  socketPath: string;
  /**
   * Expected POSIX UID owning both the socket directory and the socket inode.
   * Defaults to the calling process UID (`process.getuid()`). Set explicitly (for example `0`
   * for a root-owned service socket accessed via group permissions) to connect across UIDs
   * without weakening symlink, socket-type, or group/other-write directory checks.
   */
  expectedOwnerUid?: number;
  /**
   * Refuse Unix socket files accessible to others (`(mode & 0o007) !== 0`) on the socket inode
   * before dialing. Parent directory rules are unchanged. Default `false`.
   */
  rejectWorldAccessible?: boolean;
  maxRequestBytes?: number;
  headersTimeoutMs?: number;
  maxHeaderBytes?: number;
  maxConnections?: number;
  /** Redirects stay on this Unix transport. Default 5. */
  maxRedirects?: number;
} & (
  | {
      responseBodyMode?: 'bounded';
      maxResponseBytes?: number;
    }
  | {
      responseBodyMode: 'streaming';
      maxResponseBytes?: never;
    }
);

/** Per-request limit overrides for {@link UnixClientTransport.withOptions}, sharing the parent pool and lifecycle. */
export type UnixClientRequestOptions = {
  maxRequestBytes?: number;
  headersTimeoutMs?: number;
} & (
  | {
      responseBodyMode?: 'bounded';
      maxResponseBytes?: number;
    }
  | {
      responseBodyMode: 'streaming';
      maxResponseBytes?: never;
    }
);

/** A `fetch` over one Unix socket, with the connections it owns until `close()`. */
export interface UnixClientTransport {
  readonly fetch: ClientFetch;
  /** Return a `ClientFetch` sharing this transport's connection pool and lifecycle with overridden per-request limits. */
  withOptions(options: UnixClientRequestOptions): ClientFetch;
  readonly closed: boolean;
  close(): Promise<void>;
}

function positiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  assertPositiveSafeInteger(name, resolved);
  return resolved;
}

function nonNegativeInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  assertNonNegativeSafeInteger(name, resolved);
  return resolved;
}

function isRedirect(status: number): boolean {
  return (
    status === 301 || status === 302 || status === 303 || status === 307 || status === 308
  );
}

function redirectedRequest(
  request: Request,
  location: string,
  status: number,
  body: Uint8Array | undefined,
): Request {
  const url = new URL(location, request.url);
  const changesToGet =
    status === 303 || ((status === 301 || status === 302) && request.method === 'POST');
  const headers = new Headers(request.headers);
  if (changesToGet) {
    headers.delete('content-length');
    headers.delete('content-type');
  }
  return new Request(url, {
    method: changesToGet ? 'GET' : request.method,
    headers,
    ...(!changesToGet && body !== undefined && { body: cloneRequestBodyBuffer(body) }),
    redirect: request.redirect,
    signal: request.signal,
  });
}

interface UnixRequestLimits {
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number | undefined;
  readonly headersTimeoutMs: number;
}

interface UnixClientLimits extends UnixRequestLimits {
  readonly expectedOwnerUid: number | undefined;
  readonly rejectWorldAccessible: boolean;
  readonly maxConnections: number;
  readonly maxHeaderBytes: number;
  readonly maxRedirects: number;
}

function assertResponseBodyMode(
  mode: unknown,
  maxResponseBytes: number | undefined,
): void {
  if (mode !== undefined && mode !== 'bounded' && mode !== 'streaming') {
    throw new TypeError("responseBodyMode must be 'bounded' or 'streaming'");
  }
  if (mode === 'streaming' && maxResponseBytes !== undefined) {
    throw new TypeError(
      'maxResponseBytes cannot be combined with responseBodyMode streaming',
    );
  }
}

/** Validate the socket path and resolve every bound, before anything is opened. */
function resolveUnixClientLimits(config: UnixClientTransportConfig): UnixClientLimits {
  if (!config.socketPath.startsWith('/') || config.socketPath.includes('\0')) {
    throw new TypeError('socketPath must be an absolute Unix socket path');
  }
  assertUnixSocketPathLength(config.socketPath, 'createUnixClientTransport');
  assertExpectedOwnerUid(config.expectedOwnerUid, 'createUnixClientTransport');
  if (
    config.rejectWorldAccessible !== undefined &&
    typeof config.rejectWorldAccessible !== 'boolean'
  ) {
    throw new TypeError('rejectWorldAccessible must be a boolean');
  }
  assertResponseBodyMode(config.responseBodyMode, config.maxResponseBytes);
  assertTimerMs('headersTimeoutMs', config.headersTimeoutMs);
  return {
    expectedOwnerUid: config.expectedOwnerUid,
    rejectWorldAccessible: config.rejectWorldAccessible ?? false,
    maxRequestBytes: positiveInteger(
      config.maxRequestBytes,
      DEFAULT_MAX_BODY_BYTES,
      'maxRequestBytes',
    ),
    maxResponseBytes:
      config.responseBodyMode === 'streaming'
        ? undefined
        : positiveInteger(
            config.maxResponseBytes,
            DEFAULT_MAX_BODY_BYTES,
            'maxResponseBytes',
          ),
    headersTimeoutMs: config.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS,
    maxConnections: positiveInteger(
      config.maxConnections,
      DEFAULT_MAX_CONNECTIONS,
      'maxConnections',
    ),
    maxHeaderBytes: positiveInteger(
      config.maxHeaderBytes,
      DEFAULT_MAX_HEADER_BYTES,
      'maxHeaderBytes',
    ),
    maxRedirects: nonNegativeInteger(
      config.maxRedirects,
      DEFAULT_MAX_REDIRECTS,
      'maxRedirects',
    ),
  };
}

/** Validate and merge per-request overrides eagerly when `withOptions()` is called. */
function resolveRequestLimits(
  base: UnixRequestLimits,
  options: UnixClientRequestOptions,
): UnixRequestLimits {
  assertResponseBodyMode(options.responseBodyMode, options.maxResponseBytes);
  assertPositiveSafeInteger('maxRequestBytes', options.maxRequestBytes);
  assertPositiveSafeInteger('maxResponseBytes', options.maxResponseBytes);
  assertTimerMs('headersTimeoutMs', options.headersTimeoutMs);
  let maxResponseBytes: number | undefined;
  if (options.responseBodyMode === 'streaming') {
    maxResponseBytes = undefined;
  } else if (options.maxResponseBytes !== undefined) {
    maxResponseBytes = options.maxResponseBytes;
  } else if (options.responseBodyMode === 'bounded') {
    maxResponseBytes = base.maxResponseBytes ?? DEFAULT_MAX_BODY_BYTES;
  } else {
    maxResponseBytes = base.maxResponseBytes;
  }
  return {
    maxRequestBytes: options.maxRequestBytes ?? base.maxRequestBytes,
    maxResponseBytes,
    headersTimeoutMs: options.headersTimeoutMs ?? base.headersTimeoutMs,
  };
}

/**
 * Whether a redirect response is followed, returned as is, or refused. The two
 * runtime paths share this step; each only releases its own response first.
 */
function redirectStep(
  request: Request,
  status: number,
  location: string | null,
  redirectCount: number,
  maxRedirects: number,
): 'return' | 'follow' {
  if (!location || !isRedirect(status)) return 'return';
  if (request.redirect === 'error' || redirectCount >= maxRedirects) {
    throw new UnixClientTransportError(
      'UNIX_REDIRECT_REFUSED',
      redirectCount >= maxRedirects
        ? `Unix redirect limit ${maxRedirects} exceeded`
        : 'Unix request redirect mode is error',
      'response-received',
    );
  }
  return request.redirect === 'follow' ? 'follow' : 'return';
}

/**
 * A Fetch-compatible Unix transport shared by Bun and Node. Socket selection is
 * structural: every request, including redirects, is dispatched through the
 * configured path and can never fall back to TCP.
 */
export function createUnixClientTransport(
  config: UnixClientTransportConfig,
): UnixClientTransport {
  const limits = resolveUnixClientLimits(config);
  const baseRequestLimits: UnixRequestLimits = {
    maxRequestBytes: limits.maxRequestBytes,
    maxResponseBytes: limits.maxResponseBytes,
    headersTimeoutMs: limits.headersTimeoutMs,
  };
  const closeController = new AbortController();
  let closed = false;
  const closedError = (delivery: DeliveryState): UnixClientTransportError =>
    unixTransportError(
      config.socketPath,
      'UNIX_CLIENT_CLOSED',
      'Unix client transport is closed',
      delivery,
    );
  const verifyTarget = (): void => {
    assertUnixSocketClientTarget(
      config.socketPath,
      'createUnixClientTransport',
      limits.expectedOwnerUid,
      { rejectWorldAccessible: limits.rejectWorldAccessible },
    );
  };
  const bunPool = createBunUnixPool({
    socketPath: config.socketPath,
    maxConnections: limits.maxConnections,
    verifyTarget,
  });
  const nodeLane = createNodeUnixLane({
    socketPath: config.socketPath,
    maxConnections: limits.maxConnections,
    maxHeaderBytes: limits.maxHeaderBytes,
    verifyTarget,
    isClosed: () => closed,
    closedError,
  });

  const dispatch = async (
    request: Request,
    redirectCount: number,
    requestLimits: UnixRequestLimits,
  ): Promise<Response> => {
    if (closed) throw closedError('not-dispatched');
    if (request.signal.aborted) throw abortReason(request.signal);
    const url = new URL(request.url);
    if (url.protocol !== 'http:') {
      throw new TypeError('Unix client transport accepts only http: request URLs');
    }
    const body = await readBoundedRequestBody(
      request,
      requestLimits.maxRequestBytes,
      closeController.signal,
    );
    if (closed) throw closedError('not-dispatched');
    if (hasBunUnixRuntime()) {
      const response = await bunUnixRequest({
        socketPath: config.socketPath,
        request,
        body,
        maxResponseBytes: requestLimits.maxResponseBytes,
        maxHeaderBytes: limits.maxHeaderBytes,
        headersTimeoutMs: requestLimits.headersTimeoutMs,
        pool: bunPool,
      });
      if (closed) {
        await response.body?.cancel().catch(() => undefined);
        throw closedError('response-received');
      }
      const location = response.headers.get('location');
      let step: 'return' | 'follow';
      try {
        step = redirectStep(
          request,
          response.status,
          location,
          redirectCount,
          limits.maxRedirects,
        );
      } catch (error) {
        await response.body?.cancel();
        throw error;
      }
      if (step === 'follow' && location) {
        await response.body?.cancel();
        return dispatch(
          redirectedRequest(request, location, response.status, body),
          redirectCount + 1,
          requestLimits,
        );
      }
      return response;
    }
    const outcome = await nodeLane.dispatch({
      request,
      url,
      body,
      maxResponseBytes: requestLimits.maxResponseBytes,
      headersTimeoutMs: requestLimits.headersTimeoutMs,
      checkRedirect: (status, location) =>
        redirectStep(request, status, location, redirectCount, limits.maxRedirects),
    });
    if (outcome.kind === 'redirect') {
      return dispatch(
        redirectedRequest(request, outcome.location, outcome.status, body),
        redirectCount + 1,
        requestLimits,
      );
    }
    return outcome.response;
  };

  return {
    fetch(input, init) {
      return dispatch(new Request(input, init), 0, baseRequestLimits);
    },
    withOptions(options) {
      const overrideLimits = resolveRequestLimits(baseRequestLimits, options);
      return (input, init) => dispatch(new Request(input, init), 0, overrideLimits);
    },
    get closed() {
      return closed;
    },
    async close() {
      if (closed) return;
      closed = true;
      closeController.abort(closedError('not-dispatched'));
      bunPool.close();
      nodeLane.close();
    },
  };
}

export {
  UnixClientTransportError,
  type UnixClientTransportErrorCode,
} from '../internal/unix-client-error';
