import { abortReason, raceAbort } from '../../internal/abort-race';
import type { OpenRouterFetch } from './openrouter-http';
import { parseOpenRouterError } from './openrouter-response';
import { AgentProviderError } from './provider-failure';
import {
  buildProviderHttpError,
  DEFAULT_MAX_ERROR_BODY_BYTES,
  headersToRecord,
} from './provider-http';

/** One OpenRouter HTTP exchange: what goes on the wire, already resolved and validated. */
export interface OpenRouterExchange {
  /** Resolved by `resolveOpenRouterUrl`, so it already passed the baseUrl rule. */
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  readonly body?: string | FormData;
  readonly signal: AbortSignal;
  /** Injected Web Fetch transport; global `fetch` when omitted. */
  readonly fetch?: OpenRouterFetch;
  /** Largest error body prefix read for diagnostics (default 64 KiB). */
  readonly maxErrorBytes?: number;
}

async function refuseRedirect(response: Response): Promise<void> {
  if (
    response.redirected ||
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new AgentProviderError(
      `OpenRouter redirected response refused (HTTP ${response.status})`,
      {
        provider: 'openrouter',
        statusCode: response.status,
        retryable: false,
        responseHeaders: headersToRecord(response.headers),
      },
    );
  }
}

/**
 * The one place an OpenRouter request reaches the network — chat, catalog, spend and every
 * non-chat endpoint. Redirects are refused (the key goes to the configured origin and nowhere
 * else), a response that lands after the signal is cancelled, and a non-2xx answer becomes an
 * `AgentProviderError` with a bounded, redacted body, `statusCode`, `Retry-After` and request id.
 * Returns the 2xx response with its body unread.
 */
export async function sendOpenRouterRequest(
  exchange: OpenRouterExchange,
): Promise<Response> {
  const { signal } = exchange;
  const fetch = exchange.fetch ?? globalThis.fetch;
  const response = await raceAbort(
    fetch(exchange.url, {
      method: exchange.method,
      headers: exchange.headers,
      ...(exchange.body !== undefined && { body: exchange.body }),
      redirect: 'error',
      signal,
    }),
    signal,
    (late) => {
      void late.body?.cancel(abortReason(signal)).catch(() => undefined);
    },
  );
  if (signal.aborted) {
    await response.body?.cancel(abortReason(signal)).catch(() => undefined);
    signal.throwIfAborted();
  }
  await refuseRedirect(response);
  if (!response.ok) {
    throw await buildProviderHttpError({
      provider: 'openrouter',
      response,
      signal,
      parseError: parseOpenRouterError,
      maxErrorBytes: exchange.maxErrorBytes ?? DEFAULT_MAX_ERROR_BODY_BYTES,
    });
  }
  return response;
}
