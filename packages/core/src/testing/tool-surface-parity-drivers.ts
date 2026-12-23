/**
 * Peer-free HTTP, MCP, AGENT, and CLI transport drivers for Check 5 (`transportParity`).
 */
import { inputIsQuery } from '../internal/http-input';
import { joinRoutePath, parseRoutePattern } from '../internal/route-pattern';
import { isRecord } from '../internal/typed';
import type { FetchHandler, MethodDef, ServiceDef } from '../server/types';
import type { CliInvocationResult, CliInvoker } from '../tools/cli/invoke';
import { type ToolResult, toolErrorMessageFromResult } from '../tools/execute-result';
import { applyToolViewDefaults, projectToolView } from '../tools/internal/tool-view';
import type { ToolInvocationOptions, ToolInvoker } from '../tools/invoker';

/** Transport names compared by Check 5 (`transportParity`). */
export type ToolSurfaceParityTransport = 'HTTP' | 'MCP' | 'AGENT' | 'CLI';

/** HTTP transport target driven by `transportParity`. */
export interface ToolSurfaceHttpParityTarget {
  readonly handler: FetchHandler<unknown>;
  readonly pathPrefix?: string;
  readonly scopePrefixes?: Readonly<Record<string, string>>;
  readonly origin?: string;
  readonly headers?:
    | Readonly<Record<string, string>>
    | (() => Readonly<Record<string, string>>);
}

/** Streamable HTTP MCP target driven by `transportParity`. */
export interface ToolSurfaceMcpParityTarget {
  /** Either a FetchHandler function or StitchKit's `{ fetch(request) }` `McpHttpHandler`. */
  readonly handler:
    | FetchHandler<unknown>
    | { readonly fetch: (request: Request) => Promise<Response> | Response };
  /** MCP endpoint URL. Default `'http://127.0.0.1/mcp'`. */
  readonly url?: string;
  readonly headers?:
    | Readonly<Record<string, string>>
    | (() => Readonly<Record<string, string>>);
  readonly protocolVersion?: string;
}

/** Peer-free agent tool invoker target driven by `transportParity`. */
export interface ToolSurfaceAgentParityTarget {
  readonly invoker: Pick<ToolInvoker, 'invoke'>;
  readonly options?: ToolInvocationOptions;
}

/** In-process CLI invoker target driven by `transportParity`. */
export interface ToolSurfaceCliParityTarget {
  readonly invoker: Pick<CliInvoker, 'invoke'>;
}

export interface NormalizedParityOutcome {
  readonly transport: ToolSurfaceParityTransport;
  readonly ok: boolean;
  readonly data?: unknown;
  readonly code?: string;
  readonly message?: string;
  /**
   * True when an MCP wire error carries structured `details` without a `message`
   * field (StitchKit's `formatToolError` omits `AppError.message` on the MCP
   * wire when structured `details` are present).
   */
  readonly omittedMessageForStructuredDetails?: boolean;
}

export interface McpSessionState {
  initialized: boolean;
  sessionId?: string;
  nextId: number;
}

function resolveHeaders(
  input:
    | Readonly<Record<string, string>>
    | (() => Readonly<Record<string, string>>)
    | undefined,
): Headers {
  const headers = new Headers();
  const entries = typeof input === 'function' ? input() : input;
  if (entries) {
    for (const [key, value] of Object.entries(entries)) headers.set(key, value);
  }
  return headers;
}

function toWireJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function extractWireError(payload: unknown): {
  code?: string;
  message?: string;
  omittedMessageForStructuredDetails?: boolean;
} {
  if (!isRecord(payload)) return {};
  const hasStructuredDetailsWithoutMessage =
    isRecord(payload.details) &&
    !('message' in payload.details) &&
    Object.keys(payload.details).length > 0;
  const detailsMessage =
    isRecord(payload.details) && typeof payload.details.message === 'string'
      ? payload.details.message
      : undefined;
  if (typeof payload.error === 'string') {
    const message =
      typeof payload.message === 'string' ? payload.message : detailsMessage;
    return {
      code: payload.error,
      ...(message !== undefined && { message }),
      ...(message === undefined &&
        payload.message === undefined &&
        hasStructuredDetailsWithoutMessage && {
          omittedMessageForStructuredDetails: true,
        }),
    };
  }
  if (isRecord(payload.error)) {
    const nestedDetailsMsg =
      isRecord(payload.error.details) && typeof payload.error.details.message === 'string'
        ? payload.error.details.message
        : undefined;
    const message =
      typeof payload.error.message === 'string'
        ? payload.error.message
        : nestedDetailsMsg;
    return {
      ...(typeof payload.error.code === 'string' && { code: payload.error.code }),
      ...(message !== undefined && { message }),
    };
  }
  if (typeof payload.code === 'string') {
    const message =
      typeof payload.message === 'string' ? payload.message : detailsMessage;
    return {
      code: payload.code,
      ...(message !== undefined && { message }),
    };
  }
  return {};
}

function interpolateRoutePath(
  template: string,
  params: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): { path: string; consumedKeys: Set<string> } {
  const consumedKeys = new Set<string>();
  const routeParams = parseRoutePattern(template);
  let path = template;
  for (const param of routeParams) {
    const hasExplicit = Object.hasOwn(params, param.name);
    const raw = hasExplicit ? params[param.name] : args[param.name];
    if (!hasExplicit && Object.hasOwn(args, param.name)) consumedKeys.add(param.name);
    const value = raw === undefined ? '' : String(raw);
    if (param.kind === 'wildcard') {
      const encoded = value
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/');
      path = path.replace(`*${param.name}`, encoded);
    } else {
      path = path.replace(`:${param.name}`, encodeURIComponent(value));
    }
  }
  return { path, consumedKeys };
}

export async function callHttpParityTarget(
  target: ToolSurfaceHttpParityTarget,
  service: ServiceDef,
  action: string,
  methodDef: MethodDef,
  params: Readonly<Record<string, unknown>>,
  rawArgs: Readonly<Record<string, unknown>>,
): Promise<NormalizedParityOutcome> {
  const scopePrefix = methodDef.scope
    ? target.scopePrefixes?.[methodDef.scope]
    : undefined;
  const template = joinRoutePath(
    target.pathPrefix,
    scopePrefix,
    service.prefix,
    methodDef.path,
  );
  const { path, consumedKeys } = interpolateRoutePath(template, params, rawArgs);

  const bodyOrQueryArgs: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (!consumedKeys.has(key)) bodyOrQueryArgs[key] = value;
  }
  const httpArgs = methodDef.toolView?.defaults
    ? applyToolViewDefaults(bodyOrQueryArgs, methodDef.toolView.defaults)
    : bodyOrQueryArgs;

  const url = new URL(path, target.origin ?? 'http://127.0.0.1');
  const headers = resolveHeaders(target.headers);
  let request: Request;

  if (inputIsQuery(methodDef.method)) {
    for (const [key, value] of Object.entries(httpArgs)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          url.searchParams.append(
            key,
            typeof item === 'object' && item !== null
              ? JSON.stringify(item)
              : String(item),
          );
        }
      } else if (typeof value === 'object' && value !== null) {
        url.searchParams.set(key, JSON.stringify(value));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    request = new Request(url.toString(), { method: methodDef.method, headers });
  } else {
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    request = new Request(url.toString(), {
      method: methodDef.method,
      headers,
      body: JSON.stringify(httpArgs),
    });
  }

  const response = await target.handler(request, undefined);
  const text = await response.text();
  let parsed: unknown;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!response.ok) {
    const err = extractWireError(parsed);
    return {
      transport: 'HTTP',
      ok: false,
      code: err.code ?? `HTTP_${response.status}`,
      ...(err.message !== undefined && { message: err.message }),
    };
  }

  let data = parsed;
  if (methodDef.toolView && methodDef.outputSchema) {
    const parsedInput = methodDef.inputSchema?.safeParse(httpArgs);
    const viewInput = parsedInput?.success ? parsedInput.data : httpArgs;
    const projected = projectToolView({
      view: methodDef.toolView,
      fullSchema: methodDef.outputSchema,
      full: data,
      call: { input: viewInput, source: 'mcp' },
      operation: `${service.name}.${action}`,
    });
    if (!projected.ok) {
      return {
        transport: 'HTTP',
        ok: false,
        code: 'TOOL_VIEW_PROJECTION_ERROR',
        message: projected.message,
      };
    }
    data = projected.data;
  }

  return { transport: 'HTTP', ok: true, data: toWireJson(data) };
}

function invokeMcpHandler(
  target: ToolSurfaceMcpParityTarget,
  request: Request,
): Promise<Response> | Response {
  return typeof target.handler === 'function'
    ? target.handler(request, undefined)
    : target.handler.fetch(request);
}

async function parseMcpJsonRpcResponse(response: Response, id: number): Promise<unknown> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  const body = await response.text();
  if (contentType.includes('text/event-stream')) {
    let matched: unknown;
    let last: unknown;
    for (const line of body.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw) continue;
      try {
        const msg: unknown = JSON.parse(raw);
        last = msg;
        if (isRecord(msg) && msg.id === id) matched = msg;
      } catch {
        // Ignore non-JSON SSE heartbeat/comment payloads.
      }
    }
    return matched ?? last;
  }
  if (!body) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

async function ensureMcpInitialized(
  target: ToolSurfaceMcpParityTarget,
  state: McpSessionState,
): Promise<void> {
  if (state.initialized) return;
  state.initialized = true;
  const url = target.url ?? 'http://127.0.0.1/mcp';
  const protocolVersion = target.protocolVersion ?? '2025-03-26';
  const headers = resolveHeaders(target.headers);
  headers.set('content-type', 'application/json');
  headers.set('accept', 'application/json, text/event-stream');
  headers.set('mcp-protocol-version', protocolVersion);

  const initId = state.nextId++;
  const initRes = await invokeMcpHandler(
    target,
    new Request(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: 'stitchkit-surface-parity', version: '1.0.0' },
        },
      }),
    }),
  );
  const sessionId = initRes.headers.get('mcp-session-id') ?? undefined;
  await initRes.text().catch(() => undefined);
  if (sessionId) {
    state.sessionId = sessionId;
    const notifyHeaders = resolveHeaders(target.headers);
    notifyHeaders.set('content-type', 'application/json');
    notifyHeaders.set('accept', 'application/json, text/event-stream');
    notifyHeaders.set('mcp-protocol-version', protocolVersion);
    notifyHeaders.set('mcp-session-id', sessionId);
    const notifyRes = await invokeMcpHandler(
      target,
      new Request(url, {
        method: 'POST',
        headers: notifyHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }),
    );
    await notifyRes.text().catch(() => undefined);
  }
}

export async function callMcpParityTarget(
  target: ToolSurfaceMcpParityTarget,
  state: McpSessionState,
  toolName: string,
  toolArgs: Record<string, unknown>,
): Promise<NormalizedParityOutcome> {
  await ensureMcpInitialized(target, state);
  const url = target.url ?? 'http://127.0.0.1/mcp';
  const protocolVersion = target.protocolVersion ?? '2025-03-26';
  const headers = resolveHeaders(target.headers);
  headers.set('content-type', 'application/json');
  headers.set('accept', 'application/json, text/event-stream');
  headers.set('mcp-protocol-version', protocolVersion);
  if (state.sessionId) headers.set('mcp-session-id', state.sessionId);

  const id = state.nextId++;
  const response = await invokeMcpHandler(
    target,
    new Request(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: toolName, arguments: toolArgs },
      }),
    }),
  );
  const rpc = await parseMcpJsonRpcResponse(response, id);
  if (!response.ok && !isRecord(rpc)) {
    return { transport: 'MCP', ok: false, code: `HTTP_${response.status}` };
  }
  if (isRecord(rpc) && isRecord(rpc.error)) {
    return {
      transport: 'MCP',
      ok: false,
      code: String(rpc.error.code ?? 'MCP_RPC_ERROR'),
      ...(typeof rpc.error.message === 'string' && { message: rpc.error.message }),
    };
  }
  const result = isRecord(rpc) && isRecord(rpc.result) ? rpc.result : undefined;
  if (!result) {
    return {
      transport: 'MCP',
      ok: false,
      code: 'MCP_INVALID_RESPONSE',
      message: 'MCP response omitted result envelope',
    };
  }

  const content = Array.isArray(result.content) ? result.content : [];
  const firstText = content.find(
    (block): block is { type: 'text'; text: string } =>
      isRecord(block) && block.type === 'text' && typeof block.text === 'string',
  )?.text;

  if (result.isError === true) {
    let parsedErr: unknown = firstText;
    if (firstText !== undefined) {
      try {
        parsedErr = JSON.parse(firstText);
      } catch {
        parsedErr = firstText;
      }
    }
    const err = extractWireError(parsedErr);
    return {
      transport: 'MCP',
      ok: false,
      code: err.code ?? 'MCP_TOOL_ERROR',
      ...(err.message !== undefined
        ? { message: err.message }
        : err.omittedMessageForStructuredDetails
          ? { omittedMessageForStructuredDetails: true }
          : err.code === undefined && typeof firstText === 'string'
            ? { message: firstText }
            : {}),
    };
  }

  if (result.structuredContent !== undefined) {
    return { transport: 'MCP', ok: true, data: toWireJson(result.structuredContent) };
  }
  if (firstText !== undefined) {
    try {
      return { transport: 'MCP', ok: true, data: toWireJson(JSON.parse(firstText)) };
    } catch {
      return { transport: 'MCP', ok: true, data: firstText };
    }
  }
  return { transport: 'MCP', ok: true, data: undefined };
}

export async function callAgentParityTarget(
  target: ToolSurfaceAgentParityTarget,
  toolName: string,
  toolArgs: Record<string, unknown>,
): Promise<NormalizedParityOutcome> {
  const result: ToolResult = await target.invoker.invoke(
    toolName,
    toolArgs,
    target.options,
  );
  if (result.ok) {
    return { transport: 'AGENT', ok: true, data: toWireJson(result.data) };
  }
  const message = toolErrorMessageFromResult(result);
  return {
    transport: 'AGENT',
    ok: false,
    code: result.code,
    ...(message !== undefined && { message }),
  };
}

export async function callCliParityTarget(
  target: ToolSurfaceCliParityTarget,
  commandName: string,
  toolArgs: Record<string, unknown>,
): Promise<NormalizedParityOutcome> {
  const result: CliInvocationResult = await target.invoker.invoke(commandName, toolArgs);
  if (result.ok) {
    return { transport: 'CLI', ok: true, data: toWireJson(result.data) };
  }
  return {
    transport: 'CLI',
    ok: false,
    code: result.error?.code ?? `CLI_EXIT_${result.exitCode}`,
    ...(result.error?.message !== undefined && { message: result.error.message }),
  };
}
