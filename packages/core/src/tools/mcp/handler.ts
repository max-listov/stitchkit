import {
  type AuthInfo,
  createMcpHandler as createSdkMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  type McpServer,
  originValidationResponse,
} from '@modelcontextprotocol/server';
import { assertErrorCodeMapping } from '../../contract/error-mapping';
import { raceAbort } from '../../internal/abort-race';
import { assertTimerMs } from '../../internal/deadline';
import { jsonResponse } from '../../internal/json-response';
import {
  type ProtectedResourceConfig,
  wwwAuthenticateHeader,
} from '../../server/oauth/metadata';
import { markProtocolOutcome } from '../../server/protocol-outcome';
import type { RawRoute } from '../../server/types';
import { resolveToolAccess } from '../access';
import {
  MCP_CATALOG_HEADER,
  type McpCatalogStamp,
  mcpCatalogHeaderValue,
} from './catalog-stamp';
import {
  createMcpHttpSessionRuntime,
  type McpHttpSessionConfig,
  type McpHttpSessionRuntime,
} from './http-sessions';
import {
  type McpLazyDiscoveryConfig,
  validateMcpLazyDiscovery,
  validateMcpLazyDiscoveryShape,
} from './lazy-discovery';
import {
  buildMcpServer,
  buildMcpServerFromPrepared,
  type DirectMcpSurfaceConfig,
  type FiniteMcpSurfaceConfig,
  type McpServerBuildConfig,
  type McpServerSharedConfig,
  servedMcpCatalog,
} from './mount';
import {
  type McpSurfaceRegistry,
  type PreparedMcpServerSurface,
  prepareMcpServerSurface,
} from './prepare';

/** Compatibility posture for protocol revisions predating 2026-07-28. */
export type McpLegacyPolicy = 'serve' | 'reject';

/** DNS-rebinding policy applied before authentication and SDK dispatch. */
export interface McpHttpSecurityConfig {
  /** Allowed `Host` header hostnames. Defaults to loopback hostnames only. */
  allowedHosts?: readonly string[];
  /** Allowed browser `Origin` hostnames. Defaults to loopback hostnames only. */
  allowedOrigins?: readonly string[];
}

export type { McpHttpSessionConfig };

/** Below the 10 s after which `Bun.serve` closes a silent connection by default. */
const DEFAULT_KEEP_ALIVE_MS = 5_000;

/**
 * HTTP-only part of an MCP endpoint config: `auth` resolves a request to an identity (null
 * gives 401); legacy policy and Host/Origin rules are optional.
 */
export interface McpHttpConfig<TAuth> {
  /** Resolve an incoming request to an identity. Return `null` → 401. */
  auth: (req: Request) => TAuth | null | Promise<TAuth | null>;
  /** OAuth 2.0 Protected Resource metadata used by the 401 challenge. */
  protectedResource?: ProtectedResourceConfig;
  /** Serve legacy stateless requests or reject them. Default: `serve`. */
  legacy?: McpLegacyPolicy;
  /** Optional Fetch-boundary Host and Origin policy. */
  security?: McpHttpSecurityConfig;
  /**
   * Milliseconds between `: keepalive` comments on every open SSE response: a running call and the
   * `GET` stream of a session. Keep it below the server's or proxy's idle timeout. Default `5000`,
   * below the 10 s default of `Bun.serve`; `0` sends none.
   */
  keepAliveMs?: number;
  /** Observe a protocol/security rejection without entering lifecycle or tool hooks. */
  onTransportRejected?: (event: {
    request: Request;
    response: Response;
  }) => void | Promise<void>;
}

/**
 * Full config for `createMcpHandler`: stateless by default (`sessions` omitted, `discovery`
 * refused) or opt-in bounded stateful Streamable HTTP sessions (`sessions` configured, enabling
 * lazy `discovery` and `notifications/tools/list_changed` over `GET` SSE).
 */
export type McpHandlerConfig<
  TAuth,
  TSurfaces extends McpSurfaceRegistry = McpSurfaceRegistry,
> = Omit<McpServerSharedConfig<TAuth>, 'discovery'> &
  (DirectMcpSurfaceConfig<TAuth> | FiniteMcpSurfaceConfig<TAuth, TSurfaces>) &
  Omit<McpHttpConfig<TAuth>, 'legacy'> &
  (
    | {
        /** Omit `sessions` to stay stateless on the official SDK v2 request factory. */
        readonly sessions?: undefined;
        /** Lazy tool discovery requires `sessions` and is refused on stateless HTTP handlers. */
        readonly discovery?: never;
        /** Serve legacy stateless requests or reject them. Default: `serve`. */
        readonly legacy?: McpLegacyPolicy;
      }
    | {
        /** Opt into bounded in-memory Streamable HTTP sessions bound to `principal(auth)`. */
        readonly sessions: McpHttpSessionConfig<TAuth>;
        /** Opt-in lazy tool discovery hiding non-initial contract tools behind a built-in search tool. */
        readonly discovery?: McpLazyDiscoveryConfig;
        /** Stateful Streamable HTTP sessions use the `initialize` handshake and refuse `legacy: 'reject'`. */
        readonly legacy?: Exclude<McpLegacyPolicy, 'reject'>;
      }
  );

/** Framework-owned Fetch face for one MCP HTTP endpoint (stateless or opt-in stateful). */
export interface McpHttpHandler {
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
}

function jsonRpcError(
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

function hostValidationResponse(
  request: Request,
  allowedHosts: readonly string[],
): Response | undefined {
  if (request.headers.has('host')) {
    return hostHeaderValidationResponse(request, [...allowedHosts]);
  }

  // Fetch API callers construct a Request without a Host header. The real
  // Bun/Node adapters always provide one, but the transport-neutral handler is
  // also a public Fetch face, so validate its URL hostname against the same
  // configured source of truth instead of rejecting an otherwise valid call.
  const hostname = new URL(request.url).hostname;
  if (allowedHosts.includes(hostname)) return undefined;
  return jsonRpcError(-32000, 'Invalid Host header', 403);
}

function validateDiscoveryOnPrepared(
  discovery: McpLazyDiscoveryConfig,
  prepared: PreparedMcpServerSurface,
): void {
  validateMcpLazyDiscovery(
    discovery,
    prepared.contractTools.map((descriptor) => descriptor.mountable.name),
    prepared.runtimeTools.map((entry) => entry.definition.name),
  );
}

function prepareStaticSurface<TAuth>(
  config: McpServerBuildConfig<TAuth>,
): ((auth: TAuth) => McpServer) | null {
  const preparation = {
    logger: config.logger,
    extend: config.extend,
    flattenUnionInput: config.flattenUnionInput,
    inputRecursionDepth: config.inputRecursionDepth,
    inputNestingDepth: config.inputNestingDepth,
    schemaValidation: config.schemaValidation,
    multiRound: {
      stateConfigured: config.multiRound !== undefined,
      maxRounds: config.multiRound?.serving?.maxRounds ?? 10,
    },
  };

  if (config.surfaces && config.selectSurface) {
    const preparedByKey = new Map<string, PreparedMcpServerSurface>();
    const preparedBySurface = new WeakMap<object, PreparedMcpServerSurface>();
    for (const key in config.surfaces) {
      if (!Object.hasOwn(config.surfaces, key)) continue;
      const surface = config.surfaces[key];
      if (!surface) continue;
      const existing = preparedBySurface.get(surface);
      const prepared = existing ?? prepareMcpServerSurface(surface, preparation);
      if (!existing) {
        if (config.discovery !== undefined) {
          validateDiscoveryOnPrepared(config.discovery, prepared);
        }
        preparedBySurface.set(surface, prepared);
      }
      preparedByKey.set(key, prepared);
    }
    if (preparedByKey.size === 0 && config.discovery !== undefined) {
      validateMcpLazyDiscoveryShape(config.discovery);
    }
    return (auth) => {
      const key = config.selectSurface(auth);
      const prepared = preparedByKey.get(key);
      if (!prepared) throw new Error(`[stitchkit] Unknown MCP surface "${key}"`);
      return buildMcpServerFromPrepared(config, auth, prepared);
    };
  }

  if (
    config.services &&
    typeof config.services !== 'function' &&
    typeof config.runtimeTools !== 'function'
  ) {
    const prepared = prepareMcpServerSurface(
      { services: config.services, runtimeTools: config.runtimeTools },
      preparation,
    );
    if (config.discovery !== undefined) {
      validateDiscoveryOnPrepared(config.discovery, prepared);
    }
    return (auth) => buildMcpServerFromPrepared(config, auth, prepared);
  }

  if (config.discovery !== undefined) {
    validateMcpLazyDiscoveryShape(config.discovery);
  }
  return null;
}

/**
 * Build an MCP HTTP handler. By default it is stateless on the official SDK v2 request factory
 * (no protocol session, event store, or `Mcp-Session-Id`). Pass `sessions` to opt into bounded
 * in-memory Streamable HTTP sessions, which enable lazy tool `discovery` and
 * `notifications/tools/list_changed` over `GET` SSE.
 */
export function createMcpHandler<
  TAuth,
  const TSurfaces extends McpSurfaceRegistry = McpSurfaceRegistry,
>(config: McpHandlerConfig<TAuth, TSurfaces>): McpHttpHandler {
  resolveToolAccess('createMcpHandler', config);
  assertErrorCodeMapping('createMcpHandler', config.errors);
  const sessionsConfig = config.sessions;
  if (
    sessionsConfig === undefined &&
    'discovery' in config &&
    config.discovery !== undefined
  ) {
    throw new TypeError(
      '[stitchkit] createMcpHandler: lazy tool discovery requires `sessions` (or a stateful mount such as createStdioMcpServer, buildMcpServer, or mountMcp)',
    );
  }
  const legacyPolicy: string | undefined = config.legacy;
  if (sessionsConfig !== undefined && legacyPolicy === 'reject') {
    throw new TypeError(
      '[stitchkit] createMcpHandler: `sessions` cannot be combined with `legacy: "reject"` because stateful Streamable HTTP sessions require the initialize handshake and Mcp-Session-Id',
    );
  }
  assertTimerMs('[stitchkit] createMcpHandler: keepAliveMs', config.keepAliveMs, {
    min: 0,
  });
  const keepAliveMs = config.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
  const buildPrepared = prepareStaticSurface(config);
  const buildServer = (auth: TAuth): McpServer =>
    buildPrepared ? buildPrepared(auth) : buildMcpServer(config, auth);
  let closed = false;
  const closing = new AbortController();

  const sessionRuntime: McpHttpSessionRuntime<TAuth> | undefined =
    sessionsConfig !== undefined
      ? createMcpHttpSessionRuntime({
          sessions: sessionsConfig,
          keepAliveMs,
          buildServer,
          attachCatalogHeader: withCatalogHeader,
        })
      : undefined;

  const authByCarrier = new WeakMap<
    AuthInfo,
    { value: TAuth; served?: McpCatalogStamp | undefined }
  >();
  const sdkHandler =
    sessionRuntime === undefined
      ? createSdkMcpHandler(
          ({ authInfo }) => {
            const resolved = authInfo ? authByCarrier.get(authInfo) : undefined;
            if (!resolved) {
              throw new Error(
                '[stitchkit] MCP request reached the SDK without resolved auth',
              );
            }
            const server = buildServer(resolved.value);
            resolved.served = servedMcpCatalog(server);
            return server;
          },
          {
            legacy: config.legacy === 'reject' ? 'reject' : 'stateless',
            maxSubscriptions: 0,
            keepAliveMs,
          },
        )
      : undefined;

  const unauthorized = (): Response => {
    const headers = config.protectedResource
      ? { 'WWW-Authenticate': wwwAuthenticateHeader(config.protectedResource.resource) }
      : undefined;
    return jsonRpcError(-32001, 'Authorization required', 401, headers);
  };

  const observeRejection = (request: Request, response: Response): Response => {
    if (response.status < 400 || !config.onTransportRejected) return response;
    void Promise.resolve(
      config.onTransportRejected({ request, response: response.clone() }),
    ).catch(() => undefined);
    return response;
  };

  return {
    fetch: async (request) => {
      if (closed) {
        return observeRejection(
          request,
          jsonRpcError(-32000, 'MCP handler is closed', 503),
        );
      }
      const allowedHosts = config.security?.allowedHosts ?? localhostAllowedHostnames();
      const hostRejection = hostValidationResponse(request, allowedHosts);
      if (hostRejection) return observeRejection(request, hostRejection);

      const allowedOrigins = config.security?.allowedOrigins ?? localhostAllowedOrigins();
      const originRejection = originValidationResponse(request, [...allowedOrigins]);
      if (originRejection) return observeRejection(request, originRejection);

      // Each request owns its wait on `closing`: a promise shared by every request would keep
      // one reaction, and the auth result it carries, per request for the life of the handler.
      const auth = await raceAbort(
        Promise.resolve(config.auth(request)),
        closing.signal,
      ).catch((error: unknown) => {
        if (closing.signal.aborted) return null;
        throw error;
      });
      if (closed) {
        return observeRejection(
          request,
          jsonRpcError(-32000, 'MCP handler is closed', 503),
        );
      }
      if (auth == null) return observeRejection(request, unauthorized());
      if (sessionRuntime !== undefined) {
        const response = await sessionRuntime.handleRequest(
          request,
          auth,
          (principal) => config.multiRound?.state.principal(auth) ?? principal,
          () => closed,
        );
        return observeRejection(request, response);
      }
      if (sdkHandler === undefined) {
        return observeRejection(
          request,
          jsonRpcError(-32000, 'MCP handler is closed', 503),
        );
      }
      const authCarrier: AuthInfo = {
        token: '',
        clientId: config.multiRound?.state.principal(auth) ?? 'stitchkit',
        scopes: [],
      };
      const resolved: { value: TAuth; served?: McpCatalogStamp | undefined } = {
        value: auth,
      };
      authByCarrier.set(authCarrier, resolved);
      try {
        const response = await sdkHandler.fetch(request, { authInfo: authCarrier });
        const answered = withCatalogHeader(response, resolved.served);
        return observeRejection(request, markSessionOperationRefusal(request, answered));
      } finally {
        authByCarrier.delete(authCarrier);
      }
    },
    close: async () => {
      if (!closed) {
        closed = true;
        closing.abort();
      }
      if (sessionRuntime !== undefined) {
        await sessionRuntime.close();
      } else if (sdkHandler !== undefined) {
        await sdkHandler.close();
      }
    },
  };
}

/**
 * A stateless endpoint offers no event stream and no session to end, and Streamable HTTP
 * names `405` as the answer to both: to the `GET` that opens the stream and the `DELETE`
 * that ends a session. The official client reads either as "not offered here" and carries
 * on, so the request line logs them as the ordinary answers they are. A `405` to any other
 * method is a client mistake and keeps its warning.
 */
function markSessionOperationRefusal(request: Request, response: Response): Response {
  if (response.status !== 405) return response;
  if (request.method !== 'GET' && request.method !== 'DELETE') return response;
  return markProtocolOutcome(response);
}

/**
 * Carry the served catalog's stamp on the response, so a client holding a stored catalog can
 * tell from `initialize` alone whether `tools/list` would answer anything new.
 */
function withCatalogHeader(
  response: Response,
  served: McpCatalogStamp | undefined,
): Response {
  if (!served) return response;
  const headers = new Headers(response.headers);
  headers.set(MCP_CATALOG_HEADER, mcpCatalogHeaderValue(served));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Mount an MCP handler as an ordinary framework-owned raw HTTP route. */
export function createMcpHttpRoute(config: {
  path: string;
  handler: McpHttpHandler;
}): RawRoute {
  return {
    method: 'ALL',
    path: config.path,
    handler: (request) => config.handler.fetch(request),
  };
}
