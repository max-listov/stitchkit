import type { z } from 'zod';
import { abortError } from '../../internal/abort-error';
import { readBoundedText } from '../../internal/bounded-body';
import { assertTimerMs, withSignalDeadline } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { redactProviderFailureText } from '../../internal/provider-redaction';
import { isRecord } from '../../internal/typed';
import { nonEmptyTrimmed } from './openrouter-models';
import { sendOpenRouterRequest } from './openrouter-request';
import { normalizeOpenRouterUsageDetails } from './openrouter-response';
import {
  OPENROUTER_API_BASE_URL,
  type OpenRouterQueryParams,
  resolveOpenRouterUrl,
} from './openrouter-url';
import { AgentProviderError } from './provider-failure';
import {
  DEFAULT_MAX_ERROR_BODY_BYTES,
  DEFAULT_MAX_JSON_BODY_BYTES,
  extractProviderRequestId,
  headersToRecord,
} from './provider-http';

/** The `timeoutMs` of an OpenRouter request that states none. */
export const DEFAULT_OPENROUTER_REQUEST_TIMEOUT_MS = 30_000;
/** A JSON media type (`application/json`, `application/problem+json`, with or without parameters). */
export const JSON_CONTENT_TYPE = /^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/iu;

/**
 * Web Fetch-compatible transport every OpenRouter path accepts — chat, catalog, spend and non-chat
 * endpoints. It receives the resolved request `URL`; global `fetch` and `gateway.fetchFor('openrouter')` fit.
 */
export type OpenRouterFetch = (input: URL, init?: RequestInit) => Promise<Response>;

/** Supported HTTP methods for generic OpenRouter non-chat requests. */
export type OpenRouterHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Shared transport options for non-chat OpenRouter HTTP calls. */
export interface OpenRouterTransportOptions {
  /** Static API key or per-call resolver; omit when `fetch` injects credentials (for example `gateway.fetchFor('openrouter')`). */
  readonly apiKey?: string | (() => string | Promise<string>);
  /** OpenRouter API v1 root URL override (defaults to `OPENROUTER_API_BASE_URL`). */
  readonly baseUrl?: string;
  /** Additional HTTP headers merged after OpenRouter attribution headers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional `X-OpenRouter-Title` attribution header. */
  readonly appName?: string;
  /** Optional `HTTP-Referer` attribution header. */
  readonly appUrl?: string;
  /** Optional BYOK upstream keys sent in `X-Provider-API-Keys`. */
  readonly providerApiKeys?: Readonly<Record<string, string>>;
  /** Injected Web Fetch transport (defaults to global `fetch`). */
  readonly fetch?: OpenRouterFetch;
  /** Caller cancellation signal. */
  readonly signal?: AbortSignal;
  /** Request timeout in milliseconds (validated via `assertTimerMs`, default 30 s). */
  readonly timeoutMs?: number;
  /** Maximum error response bytes read for diagnostics (default 64 KiB). */
  readonly maxErrorBytes?: number;
}

/** Input options for {@link openRouterRequestJson}. */
export interface OpenRouterRequestJsonOptions extends OpenRouterTransportOptions {
  /** Relative OpenRouter API v1 path such as `'/systemone'`, `'/credits'`, or `'/embeddings'`. */
  readonly path: string;
  /** HTTP method (defaults to `'POST'` when `body` is supplied, otherwise `'GET'`). */
  readonly method?: OpenRouterHttpMethod;
  /** Optional query string parameters merged onto the resolved URL. */
  readonly query?: OpenRouterQueryParams;
  /** JSON-serializable body or `FormData` multipart payload. */
  readonly body?: unknown;
  /** Optional Zod schema that validates and types the parsed JSON response body. */
  readonly schema?: z.ZodType;
  /** Maximum JSON response size in bytes (default 16 MiB). */
  readonly maxResponseBytes?: number;
}

/** Parsed response and OpenRouter metadata returned by {@link openRouterRequestJson}. */
export interface OpenRouterJsonResponse<T = unknown> {
  readonly data: T;
  readonly status: number;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly costUsd?: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** Validate that a required string parameter is non-empty after trimming. */
export function assertNonEmptyOpenRouterField(
  caller: string,
  name: string,
  value: string,
): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length === 0) {
    throw new TypeError(`${caller}: ${name} must be a non-empty string`);
  }
  return trimmed;
}

/** Pick shared transport fields from a typed endpoint input object. */
export function pickOpenRouterTransport(
  input: OpenRouterTransportOptions & { readonly maxResponseBytes?: number },
): OpenRouterTransportOptions & { readonly maxResponseBytes?: number } {
  return {
    ...(input.apiKey !== undefined && { apiKey: input.apiKey }),
    ...(input.baseUrl !== undefined && { baseUrl: input.baseUrl }),
    ...(input.headers !== undefined && { headers: input.headers }),
    ...(input.appName !== undefined && { appName: input.appName }),
    ...(input.appUrl !== undefined && { appUrl: input.appUrl }),
    ...(input.providerApiKeys !== undefined && {
      providerApiKeys: input.providerApiKeys,
    }),
    ...(input.fetch !== undefined && { fetch: input.fetch }),
    ...(input.signal !== undefined && { signal: input.signal }),
    ...(input.timeoutMs !== undefined && { timeoutMs: input.timeoutMs }),
    ...(input.maxErrorBytes !== undefined && { maxErrorBytes: input.maxErrorBytes }),
    ...(input.maxResponseBytes !== undefined && {
      maxResponseBytes: input.maxResponseBytes,
    }),
  };
}

function validateApiKeyString(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new TypeError('OpenRouter apiKey must resolve to a non-empty string');
  }
  if (/[\r\n]/u.test(raw)) {
    throw new TypeError('OpenRouter apiKey must not contain CR or LF characters');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new TypeError('OpenRouter apiKey must be a non-empty string when provided');
  }
  return trimmed;
}

/** Validate a static OpenRouter API key eagerly before any network call. */
export function assertValidOpenRouterApiKey(
  apiKey: string | (() => string | Promise<string>) | undefined,
): void {
  if (apiKey === undefined || typeof apiKey === 'function') return;
  validateApiKeyString(apiKey);
}

/** Resolve a static or async OpenRouter API key when supplied. */
export async function resolveOptionalOpenRouterApiKey(
  apiKey: string | (() => string | Promise<string>) | undefined,
): Promise<string | undefined> {
  if (apiKey === undefined) return undefined;
  const resolved = typeof apiKey === 'function' ? await apiKey() : apiKey;
  return validateApiKeyString(resolved);
}

function hasHeaderIgnoreCase(
  headers: Readonly<Record<string, string>> | undefined,
  targetLower: string,
): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((key) => key.toLowerCase() === targetLower);
}

const OPENROUTER_API_HOST = new URL(OPENROUTER_API_BASE_URL).hostname;

/** A `baseUrl` that names a host of its own (a gateway or proxy that may inject credentials), not OpenRouter's. */
function isForeignBaseUrl(baseUrl: string | undefined): boolean {
  if (baseUrl === undefined || !URL.canParse(baseUrl)) return baseUrl !== undefined;
  // `openrouter.ai.` (the fully qualified name) is the same host as `openrouter.ai`.
  return (
    new URL(baseUrl).hostname.toLowerCase().replace(/\.$/u, '') !== OPENROUTER_API_HOST
  );
}

/**
 * Fail fast, before any request, when a paid OpenRouter endpoint would be called without credentials:
 * no `apiKey`, no `Authorization` header, no custom `fetch`, and a `baseUrl` that is OpenRouter's own
 * host (omitted, or `OPENROUTER_API_BASE_URL`). A `baseUrl` on another host may inject credentials itself.
 */
export function assertOpenRouterDirectAuth(input: OpenRouterTransportOptions): void {
  if (
    input.apiKey === undefined &&
    input.fetch === undefined &&
    !isForeignBaseUrl(input.baseUrl) &&
    !hasHeaderIgnoreCase(input.headers, 'authorization')
  ) {
    throw new TypeError(
      `OpenRouter apiKey is required for ${OPENROUTER_API_HOST} unless an Authorization header, a custom fetch transport or a baseUrl on another host is provided`,
    );
  }
}

/** Assemble OpenRouter authentication and attribution headers (shared across chat and non-chat transports). */
export function buildOpenRouterBaseHeaders(
  settings: {
    readonly appUrl?: string;
    readonly appName?: string;
    readonly providerApiKeys?: Readonly<Record<string, string>>;
  },
  apiKey?: string,
): Record<string, string> {
  return {
    ...(apiKey !== undefined && { authorization: `Bearer ${apiKey}` }),
    ...(settings.appUrl !== undefined && { 'HTTP-Referer': settings.appUrl }),
    ...(settings.appName !== undefined && { 'X-OpenRouter-Title': settings.appName }),
    ...(settings.providerApiKeys !== undefined && {
      'X-Provider-API-Keys': JSON.stringify(settings.providerApiKeys),
    }),
  };
}

export interface PreparedOpenRouterRequest {
  readonly url: URL;
  readonly method: OpenRouterHttpMethod;
  readonly isFormData: boolean;
  readonly serializedBody?: string | FormData;
  readonly timeoutMs: number;
  readonly maxErrorBytes: number;
  readonly fetch?: OpenRouterFetch;
}

export function prepareOpenRouterRequest(
  input: OpenRouterTransportOptions & {
    readonly path: string;
    readonly method?: OpenRouterHttpMethod;
    readonly query?: OpenRouterQueryParams;
    readonly body?: unknown;
  },
): PreparedOpenRouterRequest {
  const url = resolveOpenRouterUrl(input.baseUrl, input.path, input.query);
  const method: OpenRouterHttpMethod =
    input.method ?? (input.body !== undefined ? 'POST' : 'GET');
  if (method === 'GET' && input.body !== undefined) {
    throw new TypeError('OpenRouter GET request must not include a request body');
  }
  assertValidOpenRouterApiKey(input.apiKey);
  if (input.apiKey !== undefined && hasHeaderIgnoreCase(input.headers, 'authorization')) {
    throw new TypeError(
      'OpenRouter request cannot specify both apiKey and Authorization header',
    );
  }
  const isFormData = typeof FormData === 'function' && input.body instanceof FormData;
  if (isFormData && hasHeaderIgnoreCase(input.headers, 'content-type')) {
    throw new TypeError(
      'OpenRouter FormData request must not specify a Content-Type header (multipart boundary is generated automatically)',
    );
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_OPENROUTER_REQUEST_TIMEOUT_MS;
  assertTimerMs('timeoutMs', timeoutMs);
  const maxErrorBytes = input.maxErrorBytes ?? DEFAULT_MAX_ERROR_BODY_BYTES;
  assertPositiveSafeInteger('maxErrorBytes', maxErrorBytes);
  let serializedBody: string | FormData | undefined;
  if (input.body !== undefined) {
    if (isFormData) {
      serializedBody = input.body;
    } else {
      const encoded = JSON.stringify(input.body);
      if (encoded === undefined) {
        throw new TypeError('OpenRouter request body is not JSON-serializable');
      }
      serializedBody = encoded;
    }
  }
  return {
    url,
    method,
    isFormData,
    ...(serializedBody !== undefined && { serializedBody }),
    timeoutMs,
    maxErrorBytes,
    ...(input.fetch !== undefined && { fetch: input.fetch }),
  };
}

export function assembleOpenRouterRequestHeaders(
  input: OpenRouterTransportOptions,
  prepared: PreparedOpenRouterRequest,
  apiKey: string | undefined,
  defaultAccept: string | undefined,
): Headers {
  const headers = new Headers();
  if (defaultAccept !== undefined) headers.set('accept', defaultAccept);
  if (prepared.serializedBody !== undefined && !prepared.isFormData) {
    headers.set('content-type', 'application/json');
  }
  for (const [k, v] of Object.entries(buildOpenRouterBaseHeaders(input, apiKey))) {
    headers.set(k, v);
  }
  if (input.headers) {
    for (const [k, v] of Object.entries(input.headers)) {
      headers.set(k, v);
    }
  }
  return headers;
}

/** The wire exchange of a prepared request under the signal that bounds it. */
export function openRouterExchange(
  prepared: PreparedOpenRouterRequest,
  headers: Headers,
  signal: AbortSignal,
) {
  return {
    url: prepared.url,
    method: prepared.method,
    headers,
    ...(prepared.serializedBody !== undefined && { body: prepared.serializedBody }),
    signal,
    ...(prepared.fetch !== undefined && { fetch: prepared.fetch }),
    maxErrorBytes: prepared.maxErrorBytes,
  };
}

export function extractOpenRouterGenerationId(
  headers: Headers,
  parsedBody?: unknown,
): string | undefined {
  const fromHeader = nonEmptyTrimmed(headers.get('x-generation-id'));
  if (fromHeader !== undefined) return fromHeader;
  if (!isRecord(parsedBody)) return undefined;
  const genId = nonEmptyTrimmed(
    typeof parsedBody.generation_id === 'string' ? parsedBody.generation_id : undefined,
  );
  if (genId !== undefined) return genId;
  const bodyId = nonEmptyTrimmed(
    typeof parsedBody.id === 'string' ? parsedBody.id : undefined,
  );
  return bodyId?.startsWith('gen-') ? bodyId : undefined;
}

function extractCostUsd(parsedBody: unknown): number | undefined {
  if (!isRecord(parsedBody)) return undefined;
  const cost = normalizeOpenRouterUsageDetails(parsedBody.usage).usage.cost;
  return cost?.value;
}

/** Issue a validated JSON or multipart request to any OpenRouter API v1 endpoint, returning schema-parsed data and metadata. */
export function openRouterRequestJson<T>(
  input: OpenRouterRequestJsonOptions & { readonly schema: z.ZodType<T> },
): Promise<OpenRouterJsonResponse<T>>;
/** Issue a validated JSON or multipart request to any OpenRouter API v1 endpoint, returning parsed JSON data and metadata. */
export function openRouterRequestJson(
  input: OpenRouterRequestJsonOptions & { readonly schema?: undefined },
): Promise<OpenRouterJsonResponse<unknown>>;
export async function openRouterRequestJson(
  input: OpenRouterRequestJsonOptions,
): Promise<OpenRouterJsonResponse<unknown>> {
  const prepared = prepareOpenRouterRequest(input);
  const maxResponseBytes = input.maxResponseBytes ?? DEFAULT_MAX_JSON_BODY_BYTES;
  assertPositiveSafeInteger('maxResponseBytes', maxResponseBytes);

  input.signal?.throwIfAborted();
  const apiKey = await resolveOptionalOpenRouterApiKey(input.apiKey);
  input.signal?.throwIfAborted();

  return withSignalDeadline(
    prepared.timeoutMs,
    input.signal,
    () =>
      abortError(
        `OpenRouter request ${input.path} timed out after ${prepared.timeoutMs} ms`,
        'TimeoutError',
      ),
    async (signal) => {
      const headers = assembleOpenRouterRequestHeaders(
        input,
        prepared,
        apiKey,
        'application/json',
      );
      const response = await sendOpenRouterRequest(
        openRouterExchange(prepared, headers, signal),
      );

      const requestId = extractProviderRequestId(response.headers);
      const responseHeaders = headersToRecord(response.headers);
      const contentType = response.headers.get('content-type')?.trim() ?? '';
      if (contentType.length > 0 && !JSON_CONTENT_TYPE.test(contentType)) {
        const preview = await readBoundedText(response, { maxBytes: 4096, signal }).catch(
          () => ({
            kind: 'complete' as const,
            text: '',
          }),
        );
        if (signal.aborted) signal.throwIfAborted();
        const snippet =
          preview.kind === 'complete' && preview.text.length > 0
            ? `: ${redactProviderFailureText(preview.text, 256)}`
            : '';
        throw new AgentProviderError(
          `OpenRouter returned unexpected content-type "${redactProviderFailureText(contentType, 128)}"${snippet}`,
          {
            provider: 'openrouter',
            statusCode: response.status,
            retryable: false,
            ...(requestId !== undefined && { requestId }),
            responseHeaders,
          },
        );
      }

      const bodyResult = await readBoundedText(response, {
        maxBytes: maxResponseBytes,
        signal,
        checkContentLength: true,
      });
      if (signal.aborted) signal.throwIfAborted();
      if (bodyResult.kind === 'over-limit') {
        throw new AgentProviderError(
          `OpenRouter JSON response exceeded ${maxResponseBytes} byte limit`,
          {
            provider: 'openrouter',
            statusCode: response.status,
            retryable: false,
            ...(requestId !== undefined && { requestId }),
            responseHeaders,
          },
        );
      }
      if (bodyResult.text.trim().length === 0) {
        throw new AgentProviderError('OpenRouter returned an empty JSON response body', {
          provider: 'openrouter',
          statusCode: response.status,
          retryable: false,
          ...(requestId !== undefined && { requestId }),
          responseHeaders,
        });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyResult.text);
      } catch (error) {
        throw new AgentProviderError(
          `OpenRouter returned invalid JSON body: ${redactProviderFailureText(bodyResult.text, 256)}`,
          {
            provider: 'openrouter',
            statusCode: response.status,
            retryable: false,
            ...(requestId !== undefined && { requestId }),
            responseHeaders,
            cause: error,
          },
        );
      }

      let data: unknown = parsed;
      if (input.schema !== undefined) {
        const validated = input.schema.safeParse(parsed);
        if (!validated.success) {
          throw new AgentProviderError(
            `OpenRouter response failed schema validation: ${redactProviderFailureText(validated.error.message, 512)}`,
            {
              provider: 'openrouter',
              statusCode: response.status,
              retryable: false,
              ...(requestId !== undefined && { requestId }),
              responseHeaders,
              cause: validated.error,
            },
          );
        }
        data = validated.data;
      }

      const generationId = extractOpenRouterGenerationId(response.headers, parsed);
      const costUsd = extractCostUsd(parsed);
      return {
        data,
        status: response.status,
        ...(generationId !== undefined && { generationId }),
        ...(requestId !== undefined && { requestId }),
        ...(costUsd !== undefined && { costUsd }),
        headers: responseHeaders,
      };
    },
  );
}
