/**
 * The two ways a typed client method reaches the server: through the Ky-based
 * HTTP adapter, or through a bare `fetch` — each planning the request from the
 * endpoint, applying its timeout and response mode, and turning an error
 * response into an `ApiError` with the same message and cause.
 */

import { z } from 'zod';
import type { ClientRequestOptions } from '../contract/client-types';
import type { EndpointDef } from '../contract/define';
import { isReadOnlyOperation } from '../contract/operation-read';
import type { EndpointToolAnnotations } from '../contract/tool-options';
import { linkAbortSignals } from '../internal/abort-race';
import type { BackoffPolicy } from '../internal/backoff';
import { backoffDelay } from '../internal/backoff-delay';
import { assertTimerMs } from '../internal/deadline';
import {
  applyOutboundDeadlineHeader,
  DEADLINE_BUDGET_HEADER,
} from '../internal/deadline-budget';
import { sleep } from '../internal/timers';
import { ApiError } from './api-error';
import { classifyBridgeTransportRetry } from './bridge-errors';
import {
  createRequestCancellation,
  isAbortLikeError,
  RequestCancellationError,
} from './cancellation';
import type { ClientConfig, ContractClientConfig } from './client';
import { buildMultipartForm } from './client-multipart';
import { joinClientBaseUrl, planClientRequest } from './client-url';
import { parseContractStream } from './contract-stream';
import { refusesRepeat } from './final-answer';
import {
  classifyUnixTransportRetry,
  type HttpClient,
  parseApiErrorBody,
  type RequestOptions,
} from './http';
import { resolveClientFetch } from './native-fetch';
import { responseTraceId } from './request-id';
import { parseClientResponse } from './response-contract';
import { attachResponseMismatchOperation } from './response-mismatch';
import type { ClientFetch } from './transport';
import { uploadProgressRoute, withUploadProgress } from './upload-progress';

/** The contract decides whether the caller reads JSON, an empty reply or the wire bytes. */
function contractResponseType(endpoint: EndpointDef): RequestOptions['responseType'] {
  if (endpoint.rawResponse || 'stream' in endpoint) return 'response';
  return endpoint.output ? undefined : 'void';
}

/** Merge an endpoint's timeout and response mode into request options. */
function withTimeout(
  options: RequestOptions | undefined,
  endpoint: EndpointDef,
): RequestOptions | undefined {
  const responseType = contractResponseType(endpoint);
  const idempotent = declaredReplay(endpoint);
  const effectiveTimeout = options?.timeout ?? endpoint.timeout;
  if (
    effectiveTimeout === undefined &&
    responseType === undefined &&
    idempotent === undefined
  )
    return options;
  return {
    ...options,
    ...(effectiveTimeout !== undefined && { timeout: effectiveTimeout }),
    ...(responseType && { responseType }),
    ...(idempotent !== undefined && { idempotent }),
  };
}

function endpointAnnotations(endpoint: EndpointDef): EndpointToolAnnotations | undefined {
  return 'tool' in endpoint ? endpoint.tool?.annotations : undefined;
}

/**
 * What the contract itself says about sending a call again: explicit
 * `idempotent` wins; otherwise the single canonical {@link isReadOnlyOperation}
 * rule decides so `readOnlyHint: false`, `destructiveHint: true` and
 * `effect: 'write'` all disable retry on `GET`/`HEAD`, while a non-`GET`/`HEAD`
 * read (`effect: 'read'` or `readOnlyHint: true`) enables replay unless opted
 * out. Ordinary `GET`/`HEAD` reads and ordinary unflagged non-`GET`/`HEAD`
 * mutations return `undefined` so `createHttpClient({ retry: { methods } })`
 * keeps its configured method policy.
 */
function declaredReplay(endpoint: EndpointDef): boolean | undefined {
  if (endpoint.idempotent !== undefined) return endpoint.idempotent;
  const annotations = endpointAnnotations(endpoint);
  const readOnly = isReadOnlyOperation({
    method: endpoint.method,
    effect: endpoint.effect,
    annotations,
  });
  const isGetOrHead = endpoint.method === 'GET' || endpoint.method === 'HEAD';
  if (readOnly) return isGetOrHead ? undefined : true;
  if (
    isGetOrHead ||
    endpoint.effect === 'write' ||
    annotations?.readOnlyHint === false ||
    annotations?.destructiveHint === true
  ) {
    return false;
  }
  return undefined;
}

/**
 * Whether a call that never got an answer may be sent again: explicit
 * `idempotent` wins, otherwise the canonical {@link isReadOnlyOperation} rule.
 */
export function replaysAfterNetworkFailure(endpoint: EndpointDef): boolean {
  if (endpoint.idempotent !== undefined) return endpoint.idempotent;
  return isReadOnlyOperation({
    method: endpoint.method,
    effect: endpoint.effect,
    annotations: endpointAnnotations(endpoint),
  });
}

/** `ClientConfig.retry.limit`: how many more sends, a non-negative integer. Default 2. */
function checkedReplayLimit(limit: number | undefined): number {
  if (limit === undefined) return 2;
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new TypeError('[stitchkit] client: retry.limit is a non-negative integer');
  return limit;
}

/** The pause before the next send of a call that never got an answer. */
const REPLAY_BACKOFF: BackoffPolicy = { minDelayMs: 100, maxDelayMs: 2_000, jitter: 0.2 };

/**
 * Send `init` through `deliver`, again after a network failure when the
 * endpoint allows it, at most `limit` more times. A response — any status — is
 * an answer and is never repeated; a cancellation is never repeated either, nor
 * a failure that says `retryable: false`.
 */
async function deliverWithReplay(
  deliver: ClientFetch,
  url: string,
  init: RequestInit,
  replay: boolean,
  limit: number,
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await deliver(url, init);
    } catch (error) {
      if (
        !replay ||
        attempt >= limit ||
        isAbortLikeError(error) ||
        init.signal?.aborted ||
        refusesRepeat(error) ||
        classifyUnixTransportRetry(error) === false ||
        classifyBridgeTransportRetry(error) === false
      )
        throw error;
      // A cancellation during the pause ends it at once, with the failure that started it.
      await sleep(
        backoffDelay(REPLAY_BACKOFF, attempt + 1),
        init.signal ?? undefined,
      ).catch(() => {
        throw error;
      });
    }
  }
}

/** The adapter's method names: the declared verbs, lower-cased. */
const AdapterMethodSchema = z.enum(['get', 'head', 'post', 'put', 'patch', 'delete']);

/**
 * Validate a resolved response through the endpoint's `output` schema when it
 * declares one — stripping unknown object keys while enforcing declared types
 * and refinements, and classifying any remaining contract mismatch as
 * `RESPONSE_CONTRACT_MISMATCH`. Applied on both client paths so the guarantee
 * cannot depend on which one a project wired. → ADR 0356.
 */
function withOutput(
  endpoint: EndpointDef,
  result: Promise<unknown>,
  operation: string,
  abortStream?: () => void,
): Promise<unknown> {
  if (endpoint.rawResponse) return result;
  if ('stream' in endpoint && endpoint.stream) {
    const streamDescriptor = endpoint.stream;
    return result.then(
      (value) =>
        parseContractStream(
          value,
          streamDescriptor,
          abortStream ?? (() => undefined),
          operation,
        ),
      (error: unknown) => {
        abortStream?.();
        throw error;
      },
    );
  }
  return result.then(
    (value) => parseClientResponse(endpoint, value, operation),
    (error: unknown) => {
      throw attachResponseMismatchOperation(error, operation);
    },
  );
}

export type ClientRequestExecutor = (
  requestArgs: Record<string, unknown>,
  options?: ClientRequestOptions,
) => Promise<unknown>;

export function createHttpExecutor<K extends string>(
  endpoint: EndpointDef,
  prefix: string,
  client: HttpClient,
  operation: string,
  config?: ContractClientConfig<K>,
): ClientRequestExecutor {
  const httpMethod = AdapterMethodSchema.parse(endpoint.method.toLowerCase());
  return (requestArgs, options) => {
    const plan = planClientRequest(endpoint, prefix, requestArgs, config);
    const streamAbort = 'stream' in endpoint ? new AbortController() : undefined;
    const requestOptions = streamAbort
      ? {
          ...options,
          signal: options?.signal
            ? linkAbortSignals(options.signal, streamAbort.signal).signal
            : streamAbort.signal,
        }
      : options;
    const finishStream = streamAbort ? () => streamAbort.abort() : undefined;

    if (endpoint.multipart) {
      // Multipart uses the endpoint's declared body verb — a `PUT` upload must
      // not silently become a `POST` (the bare-fetch path already honours it).
      if (httpMethod === 'get' || httpMethod === 'head' || httpMethod === 'delete') {
        throw new Error(
          `Multipart endpoint ${endpoint.method} ${endpoint.path} must be POST / PUT / PATCH`,
        );
      }
      const formData = buildMultipartForm(endpoint.multipart, plan.remainingArgs);
      return withOutput(
        endpoint,
        client[httpMethod](
          plan.relativeUrl,
          formData,
          withTimeout(requestOptions, endpoint),
        ),
        operation,
        finishStream,
      );
    }

    if (httpMethod === 'get' || httpMethod === 'head') {
      return withOutput(
        endpoint,
        client[httpMethod](plan.relativeUrl, withTimeout(requestOptions, endpoint)),
        operation,
        finishStream,
      );
    }

    if (httpMethod === 'delete') {
      return withOutput(
        endpoint,
        client.delete(plan.relativeUrl, withTimeout(requestOptions, endpoint)),
        operation,
        finishStream,
      );
    }

    return withOutput(
      endpoint,
      client[httpMethod](
        plan.relativeUrl,
        Object.keys(plan.remainingArgs).length > 0 ? plan.remainingArgs : undefined,
        withTimeout(requestOptions, endpoint),
      ),
      operation,
      finishStream,
    );
  };
}

export function createFetchExecutor<K extends string>(
  endpoint: EndpointDef,
  prefix: string,
  config: ClientConfig,
  operation: string,
  contractConfig?: ContractClientConfig<K>,
): ClientRequestExecutor {
  const executeFetch = resolveClientFetch(config.fetch);
  const replayLimit = checkedReplayLimit(config.retry?.limit);
  assertTimerMs('HTTP client timeout', config.timeout);
  return async (requestArgs, options) => {
    const plan = planClientRequest(endpoint, prefix, requestArgs, contractConfig);
    const url = joinClientBaseUrl(config.baseUrl, plan.relativeUrl);

    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(typeof config.headers === 'function' ? config.headers() : config.headers),
    };

    const hasBody =
      endpoint.method !== 'GET' &&
      endpoint.method !== 'HEAD' &&
      endpoint.method !== 'DELETE' &&
      !endpoint.multipart &&
      endpoint.input &&
      Object.keys(plan.remainingArgs).length > 0;

    if (hasBody) headers['Content-Type'] = 'application/json';
    // Chosen before starting the timeout so a refused route throws the caller's TypeError without leaking a timer.
    const progressRoute = options?.onUploadProgress
      ? uploadProgressRoute(config.fetch !== undefined)
      : undefined;

    // Apply the endpoint's declared `timeout` — the HttpClient path already did;
    // the bare-fetch path used to ignore it, so a declared timeout silently did
    // nothing here.
    // A stream's caller link lives until the stream ends: ending it aborts `streamAbort`, which
    // releases the links that follow it.
    const streamAbort = 'stream' in endpoint ? new AbortController() : undefined;
    const callerSignal =
      streamAbort && options?.signal
        ? linkAbortSignals(options.signal, streamAbort.signal).signal
        : (streamAbort?.signal ?? options?.signal);
    const openTimeoutMs =
      options?.timeout ?? endpoint.timeout ?? config.timeout ?? 30_000;
    const cancellation = createRequestCancellation(callerSignal, openTimeoutMs);
    const shouldPropagateDeadline =
      options?.propagateDeadline ?? config.propagateDeadline ?? false;
    const deadlineAt = shouldPropagateDeadline
      ? performance.now() + openTimeoutMs
      : undefined;
    const hasCallerDeadlineHeader = Object.keys(headers).some(
      (key) => key.toLowerCase() === DEADLINE_BUDGET_HEADER,
    );
    const bodyLifetime = endpoint.rawResponse || streamAbort ? 'handed-out' : 'read';

    try {
      const value = await cancellation.run(async (signal) => {
        const body = endpoint.multipart
          ? buildMultipartForm(endpoint.multipart, plan.remainingArgs)
          : hasBody
            ? JSON.stringify(plan.remainingArgs)
            : undefined;
        const baseDeliver =
          options?.onUploadProgress && progressRoute
            ? withUploadProgress(executeFetch, options.onUploadProgress, {
                route: progressRoute,
                responseType: contractResponseType(endpoint),
              })
            : executeFetch;
        const deliver: ClientFetch =
          deadlineAt !== undefined && !hasCallerDeadlineHeader
            ? (targetUrl, reqInit) => {
                const next = applyOutboundDeadlineHeader(targetUrl, reqInit, deadlineAt);
                return baseDeliver(next.input, next.init);
              }
            : baseDeliver;
        const res = await deliverWithReplay(
          deliver,
          url,
          {
            method: endpoint.method,
            headers,
            credentials: config.credentials,
            signal,
            ...(body !== undefined && { body }),
          },
          replaysAfterNetworkFailure(endpoint),
          replayLimit,
        );

        if (!res.ok) {
          await throwForErrorResponse(res, config, { error: res.statusText });
        }

        if (endpoint.rawResponse || ('stream' in endpoint && endpoint.stream)) return res;

        if (!endpoint.output) {
          const text = await res.text();
          return parseClientResponse(
            endpoint,
            text.length > 0 ? text : undefined,
            operation,
            responseTraceId(res),
          );
        }

        const decoded =
          res.status === 204 || res.headers.get('content-length') === '0'
            ? undefined
            : await res.json();
        return parseClientResponse(endpoint, decoded, operation, responseTraceId(res));
      }, bodyLifetime);
      // The stream is read after the open, as the HttpClient path does: `streamAbort` follows into
      // the caller signal, so its own abort on a refused response inside `run` read as the caller's.
      if ('stream' in endpoint && endpoint.stream) {
        return parseContractStream(
          value,
          endpoint.stream,
          () => streamAbort?.abort(),
          operation,
        );
      }
      return value;
    } catch (error) {
      streamAbort?.abort();
      if (error instanceof RequestCancellationError) {
        throw new ApiError(
          error.origin === 'caller' ? 'REQUEST_ABORTED' : 'REQUEST_TIMEOUT',
          {
            status: 0,
            message: error.message,
            ...(error.cause !== undefined && { cause: error.cause }),
          },
        );
      }
      if (ApiError.is(error)) throw error;
      const message = error instanceof Error ? error.message : undefined;
      throw new ApiError('UNKNOWN_ERROR', {
        status: 0,
        details: message ? { message } : undefined,
        message,
        cause: error,
        ...(refusesRepeat(error) && { retryable: false }),
      });
    }
  };
}

/** Read an error response, fire `onError`, throw a typed `ApiError` — never returns. */
async function throwForErrorResponse(
  res: Response,
  config: ClientConfig,
  fallbackBody: unknown,
): Promise<never> {
  const body = await res.json().catch(() => fallbackBody);
  config.onError?.(res.status, body);
  const parsed = parseApiErrorBody(body);
  if (parsed) {
    throw new ApiError(parsed.code, {
      status: res.status,
      details: parsed.details,
      message: parsed.message,
      hint: parsed.hint,
      traceId: responseTraceId(res),
      retryable: parsed.retryable,
    });
  }
  throw new ApiError('HTTP_ERROR', {
    status: res.status,
    details: { body },
    traceId: responseTraceId(res),
  });
}
