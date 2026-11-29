import { abortError } from '../../internal/abort-error';
import { abortReason, linkAbortSignals, raceAbort } from '../../internal/abort-race';
import {
  assembleOpenRouterRequestHeaders,
  assertNotRedirectedResponse,
  extractOpenRouterGenerationId,
  type OpenRouterHttpMethod,
  type OpenRouterTransportOptions,
  prepareOpenRouterRequest,
  resolveOptionalOpenRouterApiKey,
} from './openrouter-http';
import { parseOpenRouterError } from './openrouter-response';
import type { OpenRouterQueryParams } from './openrouter-url';
import { AgentProviderError } from './provider-failure';
import {
  buildProviderHttpError,
  extractProviderRequestId,
  headersToRecord,
} from './provider-http';

/** Input options for {@link openRouterRequestStream}. */
export interface OpenRouterRequestStreamOptions extends OpenRouterTransportOptions {
  /** Relative OpenRouter API v1 path such as `'/audio/speech'` or `'/videos/{id}/content'`. */
  readonly path: string;
  /** HTTP method (defaults to `'POST'` when `body` is supplied, otherwise `'GET'`). */
  readonly method?: OpenRouterHttpMethod;
  /** Optional query string parameters merged onto the resolved URL. */
  readonly query?: OpenRouterQueryParams;
  /** JSON-serializable body or `FormData` multipart payload. */
  readonly body?: unknown;
}

/** Streaming response and OpenRouter metadata returned by {@link openRouterRequestStream}. */
export interface OpenRouterStreamResponse {
  readonly body: ReadableStream<Uint8Array>;
  readonly contentType: string;
  readonly status: number;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly headers: Readonly<Record<string, string>>;
}

function wrapStreamWithCallerAbort(
  source: ReadableStream<Uint8Array>,
  callerSignal: AbortSignal | undefined,
  onRelease: () => void,
): ReadableStream<Uint8Array> {
  if (!callerSignal) {
    onRelease();
    return source;
  }
  const reader = source.getReader();
  let settled = false;
  const detach = (): void => {
    if (settled) return;
    settled = true;
    callerSignal.removeEventListener('abort', onAbort);
    onRelease();
  };
  const onAbort = (): void => {
    detach();
    void reader.cancel(abortReason(callerSignal)).catch(() => undefined);
  };
  if (callerSignal.aborted) {
    onAbort();
  } else {
    callerSignal.addEventListener('abort', onAbort, { once: true });
    void reader.closed.then(detach, detach);
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (callerSignal.aborted) {
        detach();
        await reader.cancel(abortReason(callerSignal)).catch(() => undefined);
        controller.error(abortReason(callerSignal));
        return;
      }
      try {
        const chunk = await raceAbort(reader.read(), callerSignal);
        if (chunk.done) {
          detach();
          reader.releaseLock();
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      } catch (error) {
        detach();
        await reader.cancel(error).catch(() => undefined);
        controller.error(error);
      }
    },
    async cancel(reason) {
      detach();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/**
 * Issue a streaming request to any OpenRouter API v1 endpoint (such as `/audio/speech` or `/videos/{id}/content`).
 * `timeoutMs` bounds opening the response headers and reading any non-2xx error body, and is disarmed once the
 * 2xx stream opens; caller `signal` continues to cancel the stream until completion or cancel.
 */
export async function openRouterRequestStream(
  input: OpenRouterRequestStreamOptions,
): Promise<OpenRouterStreamResponse> {
  const prepared = prepareOpenRouterRequest(input);
  input.signal?.throwIfAborted();
  const apiKey = await resolveOptionalOpenRouterApiKey(input.apiKey);
  input.signal?.throwIfAborted();

  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        abortError(
          `OpenRouter stream ${input.path} timed out after ${prepared.timeoutMs} ms`,
          'TimeoutError',
        ),
      ),
    prepared.timeoutMs,
  );
  const openLink = linkAbortSignals(input.signal, deadline.signal);
  const disarmOpenPhase = (): void => {
    clearTimeout(timer);
    openLink.release();
  };

  let response: Response;
  try {
    const headers = assembleOpenRouterRequestHeaders(input, prepared, apiKey, undefined);
    response = await raceAbort(
      prepared.fetcher(prepared.url, {
        method: prepared.method,
        headers,
        ...(prepared.serializedBody !== undefined && { body: prepared.serializedBody }),
        redirect: 'error',
        signal: openLink.signal,
      }),
      openLink.signal,
      (late) => {
        void late.body?.cancel(abortReason(openLink.signal)).catch(() => undefined);
      },
    );
    if (openLink.signal.aborted) {
      await response.body?.cancel(abortReason(openLink.signal)).catch(() => undefined);
      openLink.signal.throwIfAborted();
    }
    await assertNotRedirectedResponse(response);
    if (!response.ok) {
      throw await buildProviderHttpError({
        provider: 'openrouter',
        response,
        signal: openLink.signal,
        parseError: parseOpenRouterError,
        maxErrorBytes: prepared.maxErrorBytes,
      });
    }
  } catch (error) {
    disarmOpenPhase();
    throw error;
  }

  // Disarm the open-phase timeout now that 2xx headers arrived; keep `openLink`
  // attached until the body settles so downstream transports still observe caller aborts.
  clearTimeout(timer);
  const requestId = extractProviderRequestId(response.headers);
  const responseHeaders = headersToRecord(response.headers);
  if (!response.body) {
    openLink.release();
    throw new AgentProviderError('OpenRouter returned an empty streaming response body', {
      provider: 'openrouter',
      statusCode: response.status,
      retryable: false,
      ...(requestId !== undefined && { requestId }),
      responseHeaders,
    });
  }
  const generationId = extractOpenRouterGenerationId(response.headers);
  const contentType =
    response.headers.get('content-type')?.trim() || 'application/octet-stream';
  return {
    body: wrapStreamWithCallerAbort(response.body, input.signal, openLink.release),
    contentType,
    status: response.status,
    ...(generationId !== undefined && { generationId }),
    ...(requestId !== undefined && { requestId }),
    headers: responseHeaders,
  };
}
