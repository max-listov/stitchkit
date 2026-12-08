import type { ZodType } from 'zod';
import type { EndpointStreamDescriptor } from '../contract/define';
import {
  ContractStreamFrameSchema,
  DEFAULT_CONTRACT_STREAM_FRAME_BYTES,
} from '../contract/stream';
import { isStreamResponse } from '../internal/stream-chunks';
import { isRecord } from '../internal/typed';
import { ApiError } from './api-error';
import { responseTraceId } from './request-id';
import { parseClientStreamItem } from './response-contract';
import { parseNDJSON, parseSSE } from './stream';

function sourceFor(
  body: ReadableStream<Uint8Array>,
  descriptor: EndpointStreamDescriptor,
): AsyncGenerator<unknown> {
  const options = {
    maxLineBytes: descriptor.maxFrameBytes ?? DEFAULT_CONTRACT_STREAM_FRAME_BYTES,
    finalLine: descriptor.finalLine,
  };
  return descriptor.format === 'sse'
    ? parseSSE<unknown>(body, options)
    : parseNDJSON<unknown>(body, options);
}

function streamResponseTraceId(response: unknown): string | undefined {
  if (response instanceof Response) return responseTraceId(response);
  if (!isRecord(response) || !('headers' in response)) return undefined;
  const headers = response.headers;
  if (!isRecord(headers) || typeof headers.get !== 'function') return undefined;
  const value: unknown = Reflect.apply(headers.get, headers, ['x-request-id']);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Read protocol frames into schema-derived items. */
async function* readContractStream<T>(
  body: ReadableStream<Uint8Array>,
  descriptor: EndpointStreamDescriptor<ZodType<T>>,
  abort: () => void,
  operation?: string,
  traceId?: string,
): AsyncGenerator<T> {
  let ended = false;
  let terminalSeen = descriptor.terminal === undefined;
  const source = sourceFor(body, descriptor);
  try {
    for (;;) {
      const next = await source.next();
      if (next.done) break;
      let candidate: unknown = next.value;
      if (descriptor.framing !== 'item') {
        const parsedFrame = ContractStreamFrameSchema.safeParse(candidate);
        if (!parsedFrame.success) {
          throw new ApiError('STREAM_PROTOCOL_ERROR', {
            status: 0,
            message: 'Stream frame did not match the protocol envelope',
          });
        }
        const frame = parsedFrame.data;
        if (frame.type === 'error') {
          throw new ApiError(frame.error.code, {
            status: 0,
            details: frame.error.details,
            message: frame.error.message,
            hint: frame.error.hint,
            retryable: frame.error.retryable,
          });
        }
        if (frame.type === 'end') {
          if (!terminalSeen) {
            throw new ApiError('STREAM_TERMINAL_MISSING', {
              status: 0,
              message: 'Stream completed before its declared terminal item',
            });
          }
          ended = true;
          return;
        }
        candidate = frame.data;
      }
      const item = parseClientStreamItem(descriptor.item, candidate, operation, traceId);
      const terminal = descriptor.terminal?.safeParse(item).success ?? false;
      if (terminal) terminalSeen = true;
      if (terminal && descriptor.completion === 'terminal') {
        abort();
        await source.return(undefined);
        ended = true;
      }
      yield item;
      if (ended) return;
    }
    if (descriptor.framing === 'item') {
      if (terminalSeen) return;
      throw new ApiError('STREAM_TERMINAL_MISSING', {
        status: 0,
        message: 'Stream completed before its declared terminal item',
      });
    }
    if (!ended) {
      throw new ApiError('STREAM_TRUNCATED', {
        status: 0,
        message: 'Stream ended without its protocol terminal frame',
      });
    }
  } finally {
    abort();
    await source.return(undefined);
  }
}

class OwnedContractStream<T> implements AsyncIterableIterator<T> {
  readonly #inner: AsyncGenerator<T>;
  readonly #abort: () => void;

  constructor(inner: AsyncGenerator<T>, abort: () => void) {
    this.#inner = inner;
    this.#abort = abort;
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this;
  }

  next(): Promise<IteratorResult<T>> {
    return this.#inner.next();
  }

  return(): Promise<IteratorResult<T>> {
    // An async generator's body has not started before its first `next()`, so
    // its own `finally` cannot own this path. Abort synchronously here as well.
    this.#abort();
    return this.#inner.return(undefined);
  }

  throw(error?: unknown): Promise<IteratorResult<T>> {
    this.#abort();
    return this.#inner.throw(error);
  }
}

/**
 * Convert a streaming endpoint's response into an immediately-owned schema-derived iterator. The
 * response is recognised by its shape — a `body` with `getReader()` — so the response class of
 * another runtime's fetch (`expo/fetch` in React Native) streams like the global `Response`; one
 * without a readable body is refused by name, and the request is aborted.
 */
export function parseContractStream<T>(
  response: unknown,
  descriptor: EndpointStreamDescriptor<ZodType<T>>,
  abort: () => void,
  operation?: string,
): AsyncIterableIterator<T> {
  if (!isStreamResponse(response)) {
    abort();
    throw new Error('Streaming endpoint did not return a Response');
  }
  const traceId = streamResponseTraceId(response);
  return new OwnedContractStream(
    readContractStream(response.body, descriptor, abort, operation, traceId),
    abort,
  );
}
