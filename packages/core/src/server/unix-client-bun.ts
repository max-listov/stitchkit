import { abortReason } from '../internal/abort-race';
import {
  UnixClientTransportError,
  unixTransportError,
} from '../internal/unix-client-error';
import {
  type BunPooledConnection,
  type BunPoolSlot,
  type BunSocketOwner,
  type BunUnixPool,
  type BunUnixSocket,
  runtimeBun,
} from './unix-client-bun-pool';
import {
  BodyDecoder,
  type ResponseHead,
  readResponseHead,
  requestBytes,
  requestClosesConnection,
  WireBuffer,
} from './unix-client-http1';

export function hasBunUnixRuntime(): boolean {
  return runtimeBun() !== undefined;
}

export interface BunUnixRequestOptions {
  readonly socketPath: string;
  readonly request: Request;
  readonly body?: Uint8Array;
  readonly maxResponseBytes: number | undefined;
  readonly maxHeaderBytes: number;
  readonly headersTimeoutMs: number;
  readonly pool: BunUnixPool;
}

/**
 * What a failure means for the request. After the head arrived it is an
 * aborted response; before, it is uncertain delivery once any request byte was
 * written, and a clean connection failure otherwise.
 */
function classifyTransportFailure(
  error: unknown,
  headersReceived: boolean,
  dispatched: boolean,
  socketPath: string,
): UnixClientTransportError {
  if (error instanceof UnixClientTransportError) return error;
  if (headersReceived) {
    return new UnixClientTransportError(
      'UNIX_RESPONSE_ABORTED',
      'Unix response failed before completion',
      'response-received',
      { cause: error, socketPath },
    );
  }
  return new UnixClientTransportError(
    dispatched ? 'UNIX_DELIVERY_UNCERTAIN' : 'UNIX_CONNECT_FAILED',
    dispatched
      ? 'Unix request transport failed after dispatch may have begun'
      : 'Unix socket connection failed before request dispatch',
    dispatched ? 'possibly-dispatched' : 'not-dispatched',
    { cause: error, socketPath },
  );
}

function limitError(
  limit: 'headers' | 'body',
  what: string,
  bytes: number,
): UnixClientTransportError {
  return limit === 'body'
    ? new UnixClientTransportError(
        'UNIX_RESPONSE_TOO_LARGE',
        `Unix response body exceeds the ${bytes} byte limit`,
        'response-received',
      )
    : new UnixClientTransportError(
        'UNIX_HEADERS_TOO_LARGE',
        `Unix response ${what} exceed the ${bytes} byte limit`,
        'response-received',
      );
}

function closedError(socketPath: string, dispatched: boolean): UnixClientTransportError {
  return unixTransportError(
    socketPath,
    'UNIX_CLIENT_CLOSED',
    'Unix client transport is closed',
    dispatched ? 'possibly-dispatched' : 'not-dispatched',
  );
}

function headersTimeoutError(
  socketPath: string,
  timeoutMs: number,
): UnixClientTransportError {
  return unixTransportError(
    socketPath,
    'UNIX_HEADERS_TIMEOUT',
    `Unix response headers did not arrive within ${timeoutMs}ms`,
  );
}

/**
 * Write as much of the request as the socket takes now; the new offset, or
 * `closed`. The complete HTTP message is delimited by Content-Length (or by the
 * empty body after CRLFCRLF), leaving the socket open for keep-alive reuse.
 */
function writeAvailable(
  active: BunUnixSocket,
  bytes: Uint8Array,
  offset: number,
): { readonly written: number; readonly closed: boolean } {
  let written = offset;
  while (written < bytes.byteLength) {
    let count: number;
    try {
      count = active.write(bytes, written, bytes.byteLength - written);
    } catch {
      return { written, closed: true };
    }
    if (count < 0) return { written, closed: true };
    if (count === 0) break;
    written += count;
  }
  return { written, closed: false };
}

function isBodylessResponse(method: string, status: number): boolean {
  return method === 'HEAD' || status === 204 || status === 205 || status === 304;
}

class BunUnixExchange implements BunSocketOwner {
  private readonly wire = new WireBuffer();
  private readonly outgoing: Uint8Array;
  private readonly requestWantsClose: boolean;
  private readonly onRequestAbort: () => void;
  private readonly response: Promise<Response>;
  private resolveResponse: (response: Response) => void = () => undefined;
  private rejectResponse: (error: unknown) => void = () => undefined;
  private slot: BunPoolSlot | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private activeConn: BunPooledConnection | undefined;
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  private decoder: BodyDecoder | undefined;
  private responseHead: ResponseHead | undefined;
  private responseBodyless = false;
  private responseResolved = false;
  private headersReceived = false;
  private headerBytesConsumed = 0;
  private settled = false;
  private bodyComplete = false;
  private peerEnded = false;
  private pumping = false;
  private pumpAgain = false;
  private received = 0;
  private writeOffset = 0;

  constructor(
    private readonly options: BunUnixRequestOptions,
    private readonly pool: BunUnixPool,
  ) {
    this.requestWantsClose = requestClosesConnection(options.request);
    this.outgoing = requestBytes(options.request, options.body, {
      keepAlive: !this.requestWantsClose,
    });
    this.onRequestAbort = () => {
      this.fail(abortReason(this.options.request.signal));
    };
    this.response = new Promise<Response>((resolve, reject) => {
      this.resolveResponse = resolve;
      this.rejectResponse = reject;
    });
  }

  start(): Promise<Response> {
    try {
      this.slot = this.pool.acquireSlot(() =>
        this.fail(closedError(this.options.socketPath, this.writeOffset > 0)),
      );
    } catch (error) {
      return Promise.reject(error);
    }
    this.timer = setTimeout(
      () =>
        this.fail(
          headersTimeoutError(this.options.socketPath, this.options.headersTimeoutMs),
        ),
      this.options.headersTimeoutMs,
    );
    this.timer.unref();
    this.options.request.signal.addEventListener('abort', this.onRequestAbort, {
      once: true,
    });
    try {
      this.activeConn = this.slot.checkout(this);
    } catch (error) {
      this.fail(this.transportFailure(error));
      return this.response;
    }
    if (this.activeConn.reused) this.flushRequest();
    return this.response;
  }

  onOpen(): void {
    this.flushRequest();
  }

  onDrain(): void {
    this.flushRequest();
  }

  onData(data: Uint8Array): void {
    if (this.settled) return;
    this.wire.append(data);
    if (!this.responseResolved) this.parseHeaders();
    else this.pump();
  }

  onEnded(error: Error | undefined, how: 'ended' | 'closed'): void {
    this.peerEnded = true;
    if (this.settled) return;
    if (error) this.fail(this.transportFailure(error));
    else if (!this.responseResolved) {
      this.fail(
        this.transportFailure(
          new Error(`Unix connection ${how} before response headers`),
        ),
      );
    } else this.pump();
  }

  onFailed(error: unknown): void {
    this.fail(this.transportFailure(error));
  }

  private transportFailure(error: unknown): UnixClientTransportError {
    return classifyTransportFailure(
      error,
      this.headersReceived,
      this.writeOffset > 0,
      this.options.socketPath,
    );
  }

  private canReuse(): boolean {
    const head = this.responseHead;
    if (!head?.keepAlive) return false;
    return (
      !this.settled &&
      !this.requestWantsClose &&
      (this.responseBodyless || head.chunked || head.contentLength !== undefined) &&
      this.bodyComplete &&
      !this.peerEnded &&
      this.wire.byteLength === 0
    );
  }

  private finish(reusable = false, keepAliveTimeoutMs?: number): void {
    if (this.settled) return;
    this.settled = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.options.request.signal.removeEventListener('abort', this.onRequestAbort);
    const conn = this.activeConn;
    this.activeConn = undefined;
    this.slot?.releaseSlot();
    if (conn) {
      if (reusable) conn.release(keepAliveTimeoutMs);
      else conn.destroy();
    }
  }

  private fail(error: unknown): void {
    if (this.settled) return;
    if (this.responseResolved) this.controller?.error(error);
    else this.rejectResponse(error);
    this.finish(false);
  }

  private completeBody(): void {
    if (this.bodyComplete || this.settled) return;
    this.bodyComplete = true;
    this.controller?.close();
    this.finish(this.canReuse(), this.responseHead?.keepAliveTimeoutMs);
  }

  private resumeForData(): void {
    if (this.settled || this.bodyComplete || this.peerEnded) return;
    this.activeConn?.resume();
  }

  private enqueue(value: Uint8Array): void {
    const maxBytes = this.options.maxResponseBytes;
    if (maxBytes !== undefined) this.received += value.byteLength;
    if (maxBytes !== undefined && this.received > maxBytes) {
      this.fail(limitError('body', 'body', maxBytes));
      return;
    }
    this.controller?.enqueue(value);
  }

  private pump(): void {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        while (this.controller && this.decoder && !this.settled && !this.bodyComplete) {
          if ((this.controller.desiredSize ?? 1) <= 0) {
            this.activeConn?.pause();
            return;
          }
          const step = this.decoder.next(this.wire, this.peerEnded);
          if (step.kind === 'data') {
            this.enqueue(step.value);
            if (!this.settled && this.decoder.plainComplete) {
              this.completeBody();
              return;
            }
            continue;
          }
          if (step.kind === 'more') {
            this.resumeForData();
            break;
          }
          if (step.kind === 'complete') {
            this.completeBody();
            return;
          }
          if (step.kind === 'malformed') {
            this.fail(this.transportFailure(step.error));
            return;
          }
          this.fail(limitError('headers', 'trailers', this.options.maxHeaderBytes));
          return;
        }
      } while (this.pumpAgain && !this.settled && !this.bodyComplete);
    } finally {
      this.pumping = false;
    }
  }

  private parseHeaders(): void {
    for (;;) {
      const remainingBudget = this.options.maxHeaderBytes - this.headerBytesConsumed;
      const beforeBytes = this.wire.byteLength;
      const head = readResponseHead(this.wire, remainingBudget);
      if (head.kind !== 'head') {
        if (head.kind === 'malformed') this.headersReceived = true;
        if (head.kind === 'more') this.resumeForData();
        else if (head.kind === 'too-large') {
          this.fail(limitError('headers', 'headers', this.options.maxHeaderBytes));
        } else this.fail(this.transportFailure(head.error));
        return;
      }
      this.headerBytesConsumed += beforeBytes - this.wire.byteLength;
      if (head.status >= 100 && head.status < 200) continue;
      this.headersReceived = true;
      this.responseHead = head;
      const { status, statusText, headers, contentLength } = head;
      if (
        this.options.maxResponseBytes !== undefined &&
        contentLength !== undefined &&
        contentLength > this.options.maxResponseBytes
      ) {
        this.fail(limitError('body', 'body', this.options.maxResponseBytes));
        return;
      }
      this.decoder = new BodyDecoder(
        head.chunked,
        contentLength,
        this.options.maxHeaderBytes,
      );
      this.responseBodyless = isBodylessResponse(this.options.request.method, status);
      if (this.timer !== undefined) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      this.responseResolved = true;
      if (this.responseBodyless || contentLength === 0) {
        this.bodyComplete = true;
        const reusable = this.canReuse();
        this.resolveResponse(new Response(null, { status, statusText, headers }));
        this.finish(reusable, head.keepAliveTimeoutMs);
        return;
      }
      const body = new ReadableStream<Uint8Array>(
        {
          start: (value) => {
            this.controller = value;
            this.pump();
          },
          pull: () => {
            this.pump();
          },
          cancel: () => {
            this.finish(false);
          },
        },
        { highWaterMark: 1 },
      );
      this.resolveResponse(new Response(body, { status, statusText, headers }));
      return;
    }
  }

  private flushRequest(): void {
    const conn = this.activeConn;
    const socket = conn?.socket;
    if (!conn || !socket || this.settled) return;
    const result = writeAvailable(socket, this.outgoing, this.writeOffset);
    this.writeOffset = result.written;
    if (this.settled) return;
    if (result.closed) {
      if (conn.reused && this.writeOffset === 0 && this.slot) {
        this.activeConn = undefined;
        conn.destroy();
        try {
          this.activeConn = this.slot.dialFresh(this);
        } catch (error) {
          this.fail(this.transportFailure(error));
        }
        return;
      }
      this.fail(
        this.transportFailure(new Error('Unix request socket closed while writing')),
      );
    }
  }
}

/** Bun's raw socket lane: keep-alive pooled with pull-driven backpressure. */
export function bunUnixRequest(options: BunUnixRequestOptions): Promise<Response> {
  if (!runtimeBun()) return Promise.reject(new Error('Bun Unix runtime is unavailable'));
  if (options.request.signal.aborted) {
    return Promise.reject(abortReason(options.request.signal));
  }
  return new BunUnixExchange(options, options.pool).start();
}
