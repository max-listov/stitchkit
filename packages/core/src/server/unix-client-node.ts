import { Agent, request as httpRequest, type IncomingMessage } from 'node:http';
import type { DeliveryState } from '../internal/delivery-state';
import { errnoOf } from '../internal/errno';
import {
  UnixClientTransportError,
  unixTransportError,
} from '../internal/unix-client-error';
import {
  exceedsDeclaredResponseBytes,
  incomingResponseBody,
  incomingResponseHeaders,
} from './unix-client-body';

interface NodeUnixRequestInput {
  readonly socketPath: string;
  readonly url: URL;
  readonly request: Request;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array | undefined;
  readonly agent: Agent;
  readonly maxHeaderBytes: number;
  readonly headersTimeoutMs: number;
  readonly activeRequests: Set<() => void>;
}

/**
 * Create a keep-alive Node `Agent` that runs `verifyTarget()` right before dialing a new socket.
 *
 * Subclassed lazily inside the factory rather than at module top level so browser bundlers that
 * replace `node:http` with an empty shim can load `stitchkit/server` without evaluating
 * `extends undefined`, and Bun never allocates a Node `Agent` at all.
 */
function createVerifiedNodeAgent(
  maxConnections: number,
  verifyTarget: () => void,
): Agent {
  class VerifiedUnixAgent extends Agent {
    override createConnection(
      options: Parameters<Agent['createConnection']>[0],
      callback?: Parameters<Agent['createConnection']>[1],
    ): ReturnType<Agent['createConnection']> {
      try {
        verifyTarget();
      } catch (error) {
        if (typeof callback === 'function') {
          Reflect.apply(callback, undefined, [error]);
          return undefined;
        }
        throw error;
      }
      return super.createConnection(options, callback);
    }
  }
  return new VerifiedUnixAgent({ keepAlive: true, maxSockets: maxConnections });
}

/**
 * One `node:http` request over the socket, resolved at the response head. The
 * failure is classified by whether this request could have reached the server.
 */
function nodeUnixRequest(input: NodeUnixRequestInput): Promise<IncomingMessage> {
  const { request, url, headersTimeoutMs, maxHeaderBytes, activeRequests, socketPath } =
    input;
  return new Promise<IncomingMessage>((resolve, reject) => {
    let settled = false;
    const resolveOnce = (response: IncomingMessage): void => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    const rejectOnce = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const outgoing = httpRequest(
      {
        socketPath,
        path: `${url.pathname}${url.search}`,
        method: request.method,
        headers: input.headers,
        agent: input.agent,
        signal: request.signal,
        // Node's parser enforces this before exposing an IncomingMessage.
        // The limit counts the complete HTTP response head in wire bytes.
        maxHeaderSize: maxHeaderBytes,
      },
      resolveOnce,
    );
    let connected = false;
    let requestStartBytes = 0;
    outgoing.once('socket', (socket) => {
      requestStartBytes = socket.bytesWritten;
      if (!socket.connecting && !socket.destroyed) connected = true;
      else {
        socket.once('connect', () => {
          connected = true;
        });
      }
    });
    const isDispatched = (): boolean =>
      connected &&
      (outgoing.socket?.bytesWritten ?? requestStartBytes) > requestStartBytes;
    const abortOnClose = (): void => {
      const delivery = isDispatched() ? 'possibly-dispatched' : 'not-dispatched';
      const error = unixTransportError(
        socketPath,
        'UNIX_CLIENT_CLOSED',
        'Unix client transport is closed',
        delivery,
      );
      rejectOnce(error);
      outgoing.destroy(error);
    };
    activeRequests.add(abortOnClose);
    const timer = setTimeout(() => {
      const error = unixTransportError(
        socketPath,
        'UNIX_HEADERS_TIMEOUT',
        `Unix response headers did not arrive within ${headersTimeoutMs}ms`,
        'possibly-dispatched',
      );
      rejectOnce(error);
      outgoing.destroy(error);
    }, headersTimeoutMs);
    timer.unref();
    outgoing.once('response', () => clearTimeout(timer));
    outgoing.once('error', (error) => {
      if (error instanceof UnixClientTransportError) return rejectOnce(error);
      const code = errnoOf(error);
      if (code === 'HPE_HEADER_OVERFLOW') {
        return rejectOnce(
          unixTransportError(
            socketPath,
            'UNIX_HEADERS_TOO_LARGE',
            `Unix response headers exceed the ${maxHeaderBytes} byte limit`,
            'response-received',
            error,
          ),
        );
      }
      if (code?.startsWith('HPE_')) {
        return rejectOnce(
          unixTransportError(
            socketPath,
            'UNIX_RESPONSE_ABORTED',
            'Unix response failed before completion',
            'response-received',
            error,
          ),
        );
      }
      // `bytesWritten` includes data buffered before a failed connect on Node, and is
      // cumulative on a pooled socket. Delivery is ambiguous only after connect + writes.
      const dispatched = isDispatched();
      rejectOnce(
        unixTransportError(
          socketPath,
          dispatched ? 'UNIX_DELIVERY_UNCERTAIN' : 'UNIX_CONNECT_FAILED',
          dispatched
            ? 'Unix request transport failed after dispatch may have begun'
            : 'Unix socket connection failed before request dispatch',
          dispatched ? 'possibly-dispatched' : 'not-dispatched',
          error,
        ),
      );
    });
    outgoing.once('close', () => {
      clearTimeout(timer);
      activeRequests.delete(abortOnClose);
    });
    outgoing.end(input.body);
  });
}

export interface NodeUnixLaneConfig {
  readonly socketPath: string;
  readonly maxConnections: number;
  readonly maxHeaderBytes: number;
  readonly verifyTarget: () => void;
  readonly isClosed: () => boolean;
  readonly closedError: (delivery: DeliveryState) => UnixClientTransportError;
}

export type NodeUnixDispatchOutcome =
  | { readonly kind: 'response'; readonly response: Response }
  | { readonly kind: 'redirect'; readonly location: string; readonly status: number };

export interface NodeUnixDispatchInput {
  readonly request: Request;
  readonly url: URL;
  readonly body: Uint8Array | undefined;
  readonly maxResponseBytes: number | undefined;
  readonly headersTimeoutMs: number;
  readonly checkRedirect: (
    status: number,
    location: string | null,
  ) => 'return' | 'follow';
}

export interface NodeUnixLane {
  dispatch(input: NodeUnixDispatchInput): Promise<NodeUnixDispatchOutcome>;
  close(): void;
}

/** Lazy Node `http.Agent` lane for `createUnixClientTransport`. */
export function createNodeUnixLane(config: NodeUnixLaneConfig): NodeUnixLane {
  let agent: Agent | undefined;
  const activeRequests = new Set<() => void>();
  const activeResponses = new Set<IncomingMessage>();

  const getAgent = (): Agent => {
    agent ??= createVerifiedNodeAgent(config.maxConnections, config.verifyTarget);
    return agent;
  };

  return {
    async dispatch(input) {
      const headers = Object.fromEntries(input.request.headers.entries());
      if (!Object.keys(headers).some((name) => name.toLowerCase() === 'host')) {
        headers.host = input.url.host;
      }
      const incoming = await nodeUnixRequest({
        socketPath: config.socketPath,
        url: input.url,
        request: input.request,
        headers,
        body: input.body,
        agent: getAgent(),
        maxHeaderBytes: config.maxHeaderBytes,
        headersTimeoutMs: input.headersTimeoutMs,
        activeRequests,
      });
      if (config.isClosed()) {
        incoming.destroy();
        throw config.closedError('response-received');
      }
      activeResponses.add(incoming);
      const releaseResponse = (): void => {
        activeResponses.delete(incoming);
      };
      const status = incoming.statusCode ?? 0;
      const responseHeadersValue = incomingResponseHeaders(incoming);
      if (exceedsDeclaredResponseBytes(responseHeadersValue, input.maxResponseBytes)) {
        incoming.destroy();
        releaseResponse();
        throw new UnixClientTransportError(
          'UNIX_RESPONSE_TOO_LARGE',
          `Unix response body exceeds the ${input.maxResponseBytes} byte limit`,
          'response-received',
        );
      }
      const location = responseHeadersValue.get('location');
      let step: 'return' | 'follow';
      try {
        step = input.checkRedirect(status, location);
      } catch (error) {
        incoming.destroy();
        releaseResponse();
        throw error;
      }
      if (step === 'follow' && location) {
        incoming.destroy();
        releaseResponse();
        return { kind: 'redirect', location, status };
      }

      const bodyless =
        input.request.method === 'HEAD' ||
        status === 204 ||
        status === 205 ||
        status === 304;
      if (bodyless) {
        incoming.resume();
        incoming.once('end', releaseResponse);
        incoming.once('close', releaseResponse);
        return {
          kind: 'response',
          response: new Response(null, {
            status,
            statusText: incoming.statusMessage,
            headers: responseHeadersValue,
          }),
        };
      }
      return {
        kind: 'response',
        response: new Response(
          incomingResponseBody(incoming, input.maxResponseBytes, releaseResponse),
          {
            status,
            statusText: incoming.statusMessage,
            headers: responseHeadersValue,
          },
        ),
      };
    },
    close() {
      for (const abort of [...activeRequests]) abort();
      for (const response of activeResponses) response.destroy();
      activeRequests.clear();
      activeResponses.clear();
      agent?.destroy();
    },
  };
}
