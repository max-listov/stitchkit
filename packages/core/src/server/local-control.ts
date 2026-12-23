/**
 * Local control-socket guard (`wrapFetch` for `createServer({ unix })`).
 *
 * Enforces request-head size, explicit-length body limits (compatible with
 * body-less `POST` requests from `createUnixClientTransport`), bounded
 * concurrency (counting open SSE / NDJSON streams until they close or abort),
 * and optional metadata-only call-journal logging without ever cloning the
 * incoming `Request` (preserving `http-stream-lifetime.ts` shutdown/timeout
 * tracking) or buffering `2xx` response bodies. → ADR 0346.
 */
import { AppError } from '../contract/errors';
import { readBoundedText } from '../internal/bounded-body';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { isRecord } from '../internal/typed';
import type { LocalControlJournal } from './local-control-journal';
import {
  extractReportedClient,
  type ReportedClientOptions,
} from './local-control-reporter';
import { errorResponse } from './raw';

const DEFAULT_MAX_HEADER_BYTES = 8 * 1024;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 16;
const MAX_ERROR_CODE_SNIFF_BYTES = 8 * 1024;

/** Configuration for {@link createLocalControlGuard}. */
export interface LocalControlGuardConfig {
  /**
   * Maximum estimated UTF-8 bytes of the request line plus headers before
   * refusing with `431 HEADERS_TOO_LARGE`. Default `8192` (8 KiB).
   *
   * Note: Bun's native HTTP parser enforces its own ceiling (~16 KiB) before
   * `fetch` runs; values above that ceiling cannot raise Bun's native limit.
   */
  readonly maxHeaderBytes?: number;
  /**
   * Maximum declared `Content-Length` bytes before refusing with
   * `413 REQUEST_TOO_LARGE`. Requests with `Transfer-Encoding` or a non-null
   * body without `Content-Length` are refused with `400 BAD_REQUEST`, while
   * body-less requests (`req.body === null` and no `Content-Length`, including
   * body-less `POST` from `createUnixClientTransport`) are accepted as 0 bytes.
   * Default `2 MiB`.
   */
  readonly maxBodyBytes?: number;
  /**
   * Maximum concurrent in-flight requests (including open `text/event-stream`
   * and `application/x-ndjson` streams) before refusing with
   * `503 CONTROL_API_BUSY`. Default `16`.
   */
  readonly maxConcurrentRequests?: number;
  /** Header prefix / field mapping for self-reported client attribution. */
  readonly reporter?: ReportedClientOptions;
  /** Optional `0600` JSONL call journal recording metadata only (no bodies or `Authorization`). */
  readonly journal?: LocalControlJournal;
  /** Injectable monotonic clock in ms for tests. Default `Date.now`. */
  readonly now?: () => number;
}

/** Local control-socket wrapper returned by {@link createLocalControlGuard}. */
export interface LocalControlGuard {
  /** Wrap `createServer`'s fetch handler without replacing or cloning the `Request`. */
  wrapFetch<TServer = unknown>(
    next: (request: Request, server: TServer) => Response | Promise<Response>,
  ): (request: Request, server: TServer) => Promise<Response>;
  /** Current number of active requests (including open streaming responses). */
  activeRequests(): number;
}

function measureHeaderBytes(request: Request, pathname: string, search: string): number {
  let bytes = Buffer.byteLength(
    `${request.method} ${pathname}${search} HTTP/1.1\r\n`,
    'utf8',
  );
  request.headers.forEach((value, name) => {
    bytes += Buffer.byteLength(name, 'utf8') + 2 + Buffer.byteLength(value, 'utf8') + 2;
  });
  return bytes + 2;
}

function checkBodyPolicy(request: Request, maxBodyBytes: number): Response | undefined {
  if (request.headers.has('transfer-encoding')) {
    return errorResponse(
      new AppError('BAD_REQUEST', {
        status: 400,
        message: 'Transfer-Encoding is not accepted on the local control socket',
        retryable: false,
      }),
    );
  }
  const rawLength = request.headers.get('content-length');
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      return errorResponse(
        new AppError('BAD_REQUEST', {
          status: 400,
          message: 'Invalid Content-Length header',
          retryable: false,
        }),
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      return errorResponse(
        new AppError('BAD_REQUEST', {
          status: 400,
          message: 'Invalid Content-Length header',
          retryable: false,
        }),
      );
    }
    if (parsed > maxBodyBytes) {
      return errorResponse(
        new AppError('REQUEST_TOO_LARGE', {
          status: 413,
          message: `Request body exceeds ${maxBodyBytes}-byte limit`,
          retryable: false,
        }),
      );
    }
    return undefined;
  }
  if (request.body !== null) {
    return errorResponse(
      new AppError('BAD_REQUEST', {
        status: 400,
        message: 'Content-Length is required for requests with a body',
        retryable: false,
      }),
    );
  }
  return undefined;
}

function isStreamingResponse(response: Response): boolean {
  const ct = response.headers.get('content-type')?.toLowerCase() ?? '';
  return ct.includes('text/event-stream') || ct.includes('application/x-ndjson');
}

function holdStreamSlot(
  response: Response,
  requestSignal: AbortSignal,
  release: () => void,
): Response {
  const source = response.body;
  if (source === null) {
    release();
    return response;
  }
  const reader = source.getReader();
  let released = false;
  const finish = () => {
    if (released) return;
    released = true;
    requestSignal.removeEventListener('abort', onAbort);
    release();
  };
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
    finish();
  };
  if (requestSignal.aborted) {
    onAbort();
  } else {
    requestSignal.addEventListener('abort', onAbort, { once: true });
  }
  // Release immediately if upstream closes or errors even while downstream is paused.
  void reader.closed.then(finish, finish);
  const wrapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        finish();
      }
    },
  });
  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function readErrorCodeFromResponse(
  response: Response,
): Promise<string | undefined> {
  if (response.status < 400) return undefined;
  const ct = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!ct.includes('application/json')) return undefined;
  try {
    const bounded = await readBoundedText(response.clone(), {
      maxBytes: MAX_ERROR_CODE_SNIFF_BYTES,
    });
    if (bounded.kind === 'over-limit') return undefined;
    const parsed: unknown = JSON.parse(bounded.text);
    if (
      isRecord(parsed) &&
      isRecord(parsed.error) &&
      typeof parsed.error.code === 'string' &&
      parsed.error.code.length > 0
    ) {
      return parsed.error.code;
    }
  } catch {
    // Best-effort metadata extraction only.
  }
  return undefined;
}

/**
 * Create a local control-socket fetch guard enforcing header size, explicit
 * body-length limits, bounded request/stream concurrency, and optional
 * metadata-only call-journal logging.
 */
export function createLocalControlGuard(
  config: LocalControlGuardConfig = {},
): LocalControlGuard {
  assertPositiveSafeInteger(
    'createLocalControlGuard maxHeaderBytes',
    config.maxHeaderBytes,
  );
  assertPositiveSafeInteger('createLocalControlGuard maxBodyBytes', config.maxBodyBytes);
  assertPositiveSafeInteger(
    'createLocalControlGuard maxConcurrentRequests',
    config.maxConcurrentRequests,
  );
  const maxHeaderBytes = config.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxConcurrent = config.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS;
  const now = config.now ?? Date.now;

  let active = 0;

  return {
    activeRequests: () => active,

    wrapFetch<TServer = unknown>(
      next: (request: Request, server: TServer) => Response | Promise<Response>,
    ) {
      return async (request: Request, server: TServer): Promise<Response> => {
        const startedAt = now();
        let pathname = '/';
        let search = '';
        try {
          const parsedUrl = new URL(request.url);
          pathname = parsedUrl.pathname;
          search = parsedUrl.search;
        } catch {
          pathname = '/';
        }

        const record = (status: number, errorCode?: string) => {
          if (!config.journal) return;
          const client = extractReportedClient(request, config.reporter);
          void config.journal.append({
            at: new Date(startedAt).toISOString(),
            method: request.method,
            path: pathname,
            status,
            durationMs: Math.max(0, now() - startedAt),
            ...(errorCode !== undefined && { errorCode }),
            client,
          });
        };

        if (measureHeaderBytes(request, pathname, search) > maxHeaderBytes) {
          record(431, 'HEADERS_TOO_LARGE');
          return errorResponse(
            new AppError('HEADERS_TOO_LARGE', {
              status: 431,
              message: `Request headers exceed ${maxHeaderBytes}-byte limit`,
              retryable: false,
            }),
          );
        }

        const bodyRefusal = checkBodyPolicy(request, maxBodyBytes);
        if (bodyRefusal !== undefined) {
          record(
            bodyRefusal.status,
            bodyRefusal.status === 413 ? 'REQUEST_TOO_LARGE' : 'BAD_REQUEST',
          );
          return bodyRefusal;
        }

        if (active >= maxConcurrent) {
          record(503, 'CONTROL_API_BUSY');
          return errorResponse(
            new AppError('CONTROL_API_BUSY', {
              status: 503,
              message: 'Local control API concurrency limit reached',
              retryable: true,
            }),
          );
        }

        active += 1;
        let handedOffToStream = false;
        const release = () => {
          active = Math.max(0, active - 1);
        };
        try {
          const response = await next(request, server);
          const errorCode = await readErrorCodeFromResponse(response);
          if (isStreamingResponse(response) && response.body !== null) {
            const wrapped = holdStreamSlot(response, request.signal, release);
            handedOffToStream = true;
            record(response.status, errorCode);
            return wrapped;
          }
          record(response.status, errorCode);
          return response;
        } catch (error) {
          record(500, 'INTERNAL_SERVER_ERROR');
          throw error;
        } finally {
          if (!handedOffToStream) release();
        }
      };
    },
  };
}
