import {
  isInitializeRequest,
  isJSONRPCRequest,
  isJsonContentType,
} from '@modelcontextprotocol/server';
import { readBoundedText } from '../../internal/bounded-body';
import { jsonResponse } from '../../internal/json-response';

const SSE_OPEN_COMMENT = new TextEncoder().encode(':\n\n');
const MAX_INITIALIZE_BODY_BYTES = 4 * 1024 * 1024;

export function mcpSessionJsonRpcError(
  code: number,
  message: string,
  status: number,
  headers?: Record<string, string>,
): Response {
  return jsonResponse(
    { jsonrpc: '2.0', error: { code, message }, id: null },
    { status, headers },
  );
}

/**
 * Wrap an SSE response stream to optionally emit an immediate comment preamble (so HTTP runtimes
 * such as Bun.serve flush 200 OK headers before the first notification) and/or observe stream end.
 */
export function wrapMcpSseStream(
  response: Response,
  options: { readonly flushHeaders?: boolean; readonly onEnd?: () => void },
): Response {
  let ended = false;
  const notifyEnd = (): void => {
    if (ended) return;
    ended = true;
    options.onEnd?.();
  };
  if (
    response.body === null ||
    !response.headers.get('content-type')?.includes('text/event-stream')
  ) {
    notifyEnd();
    return response;
  }
  const reader = response.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.flushHeaders) controller.enqueue(SSE_OPEN_COMMENT);
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          notifyEnd();
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        notifyEnd();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason).catch(() => undefined);
      } finally {
        notifyEnd();
      }
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Validate Streamable HTTP wire headers and parse a bounded `POST` initialize request body before
 * reserving a session slot.
 */
export async function parseMcpInitializeBody(
  request: Request,
  isClosed: () => boolean,
): Promise<{ ok: true; parsedBody: unknown } | { ok: false; response: Response }> {
  const acceptHeader = request.headers.get('accept');
  if (
    !acceptHeader?.includes('application/json') ||
    !acceptHeader.includes('text/event-stream')
  ) {
    return {
      ok: false,
      response: mcpSessionJsonRpcError(
        -32000,
        'Not Acceptable: Client must accept both application/json and text/event-stream',
        406,
      ),
    };
  }
  if (!isJsonContentType(request.headers.get('content-type'))) {
    return {
      ok: false,
      response: mcpSessionJsonRpcError(
        -32000,
        'Unsupported Media Type: Content-Type must be application/json',
        415,
      ),
    };
  }
  const body = await readBoundedText(request, {
    maxBytes: MAX_INITIALIZE_BODY_BYTES,
    checkContentLength: true,
  });
  if (isClosed()) {
    return {
      ok: false,
      response: mcpSessionJsonRpcError(-32000, 'MCP handler is closed', 503),
    };
  }
  if (body.kind === 'over-limit') {
    return {
      ok: false,
      response: mcpSessionJsonRpcError(
        -32000,
        `Request body too large (max ${MAX_INITIALIZE_BODY_BYTES} bytes)`,
        413,
      ),
    };
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body.text);
  } catch {
    return {
      ok: false,
      response: mcpSessionJsonRpcError(-32700, 'Parse error: Invalid JSON', 400),
    };
  }
  if (
    Array.isArray(parsedBody) ||
    !isJSONRPCRequest(parsedBody) ||
    !isInitializeRequest(parsedBody)
  ) {
    return {
      ok: false,
      response: mcpSessionJsonRpcError(
        -32000,
        'Bad Request: Server not initialized',
        400,
      ),
    };
  }
  return { ok: true, parsedBody };
}
