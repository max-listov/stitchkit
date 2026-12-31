import { isHTTPError, isNetworkError, type Options } from 'ky';
import { assertNonNegativeSafeInteger } from '../internal/positive-integer';
import { ApiError } from './api-error';
import { RequestCancellationError } from './cancellation';
import { refusesRepeat } from './final-answer';
import type { ApiEvent, HttpClientConfig } from './http';
import { responseTraceId } from './request-id';

const DEFAULT_RETRY_METHODS: readonly string[] = ['get', 'head'];

/** Validated, immutable retry configuration snapshot for `createHttpClient`. */
export interface NormalizedClientRetry {
  readonly limit: number;
  readonly methods: readonly string[];
  readonly methodSet: ReadonlySet<string>;
  readonly statusCodes: readonly number[];
}

/**
 * Validate `HttpClientConfig.retry` upfront so non-retriable calls (which pass
 * `retry: { limit: 0 }` to skip Ky's `Request.clone()`) never mask an invalid
 * client retry configuration, and caller array mutations never drift from Ky.
 */
export function normalizeClientRetryConfig(
  retry: HttpClientConfig['retry'],
): NormalizedClientRetry {
  if (
    retry !== undefined &&
    (typeof retry !== 'object' || retry === null || Array.isArray(retry))
  ) {
    throw new TypeError('HttpClientConfig.retry must be an object');
  }
  assertNonNegativeSafeInteger('HttpClientConfig.retry.limit', retry?.limit);
  const limit = retry?.limit ?? 2;
  const rawMethods = retry?.methods ?? DEFAULT_RETRY_METHODS;
  if (
    !Array.isArray(rawMethods) ||
    !rawMethods.every((entry) => typeof entry === 'string')
  ) {
    throw new TypeError('HttpClientConfig.retry.methods must be an array of strings');
  }
  const methods = rawMethods.map((entry) => entry.toLowerCase());
  const rawStatusCodes = retry?.statusCodes ?? [];
  if (
    !Array.isArray(rawStatusCodes) ||
    !rawStatusCodes.every((code) => Number.isSafeInteger(code))
  ) {
    throw new TypeError(
      'HttpClientConfig.retry.statusCodes must be an array of integers',
    );
  }
  return {
    limit,
    methods,
    methodSet: new Set(methods),
    statusCodes: [...rawStatusCodes],
  };
}

/**
 * Per-call Ky `retry` override: non-retriable calls pass `{ limit: 0 }` so Ky
 * skips `Request.prototype.clone()`, keeping the request body as direct bytes
 * in browsers; `idempotent: true` adds the call's method while keeping the
 * client's limit and status codes.
 */
export function resolveCallRetry(
  retry: NormalizedClientRetry,
  method: string,
  idempotent: boolean | undefined,
): Options['retry'] | undefined {
  const methodRetries = idempotent ?? retry.methodSet.has(method);
  if (!methodRetries) return { limit: 0 };
  if (idempotent === true) return { methods: [method] };
  return undefined;
}

/** `fetch` and `unix` are two transports; a unix socket needs Bun's own fetch. */
export function assertTransportChoice(config: HttpClientConfig): void {
  if (config.fetch && config.unix) {
    throw new TypeError('HttpClientConfig.fetch and unix are mutually exclusive');
  }
  if (config.unix !== undefined) {
    if (!config.unix.startsWith('/') || config.unix.includes('\0')) {
      throw new TypeError('HttpClientConfig.unix must be an absolute Unix socket path');
    }
    if (typeof Reflect.get(globalThis, 'Bun') !== 'object') {
      throw new TypeError(
        'HttpClientConfig.unix requires Bun; on Bun or Node use createUnixClientTransport().fetch for an explicit portable transport',
      );
    }
  }
}

/** Ky wraps what looks like a failed `fetch`; the word of the transport is on the error inside. */
export const transportRefusesRepeat = (error: unknown): boolean =>
  refusesRepeat(isNetworkError(error) ? error.cause : error);

/**
 * The `ApiError` a failed request becomes. A cancellation is the caller's own
 * and emits nothing; anything else that is not already an `ApiError` is a
 * transport failure and emits `network_error`.
 */
export function requestFailure(
  error: unknown,
  emit: (event: ApiEvent) => void,
): ApiError {
  if (error instanceof RequestCancellationError) {
    return new ApiError(
      error.origin === 'caller' ? 'REQUEST_ABORTED' : 'REQUEST_TIMEOUT',
      {
        status: 0,
        message: error.message,
        ...(error.cause !== undefined && { cause: error.cause }),
      },
    );
  }
  if (ApiError.is(error)) return error;
  emit({ type: 'network_error' });
  const response = isHTTPError(error) ? error.response : undefined;
  const status = response?.status ?? 0;
  const msg = error instanceof Error ? error.message : undefined;
  return new ApiError('UNKNOWN_ERROR', {
    status,
    details: msg ? { message: msg } : undefined,
    message: msg,
    traceId: responseTraceId(response),
    cause: error,
    ...(transportRefusesRepeat(error) && { retryable: false }),
  });
}

/** The body Ky sends for `json`, as the React Native upload route must send it. */
export function jsonBodyOf(data: unknown): string | null {
  return data === undefined ? null : JSON.stringify(data);
}

/** Ky's pre-read error body: parsed JSON, or text a server sent without a JSON type. */
export function errorBodyOf(data: unknown): unknown {
  if (typeof data !== 'string') return data ?? null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}
