import type { ZodType } from 'zod';
import type { MultipartBufferedFiles, MultipartDescriptor } from '../contract/client-types';
import type {
  EndpointDef,
  EndpointResponseMeta,
  EndpointStreamDescriptor,
  HttpMethod,
  ResponseMetadata,
  Transport,
} from '../contract/define';
import type { OperationEffect } from '../contract/operation-effect';
import type { DescribedRefusal } from '../contract/operation-refusals';
import type { HandlerContext, RuntimeContext } from '../contract/runtime-context';
import type { EndpointToolOptions, OperationToolOption } from '../contract/tool-options';
import type { EndpointToolView } from '../contract/tool-view';
import type { StitchLogger } from '../internal/logger';
import type { ClientIpOptions } from '../internal/request';
import type { PathParams } from '../internal/route-pattern';
import type { HttpRequestObserver } from '../observability/audit';
import type { ReleaseMarker } from '../release/marker';
import type { LogFormat } from './logger';
import type { CorsConfig, CorsOriginPolicy } from './middleware/cors';

type Prop<T, K extends string> = K extends keyof T ? T[K] : undefined;
type InferParams<E> =
  Prop<E, 'params'> extends ZodType<infer P>
    ? P
    : E extends { path: infer TPath extends string }
      ? keyof PathParams<TPath> extends never
        ? undefined
        : PathParams<TPath>
      : undefined;
type InferInput<E> = Prop<E, 'input'> extends ZodType<infer I> ? I : undefined;
type InferOutput<E> = Prop<E, 'output'> extends ZodType<infer O> ? O : never;
type McpInputOf<R> = R extends readonly { key: string; schema: ZodType }[]
  ? {
      mcpInput?: {
        [Request in R[number] as Request['key']]: Request['schema'] extends ZodType<infer I>
          ? I
          : never;
      };
    }
  : unknown;

/**
 * `ctx.mcpInput`, from either form of the declaration.
 *
 * A resolver is a function, so the first branch cannot see through it — and a
 * dynamic tool losing its typed `mcpInput` would be a real cost, not a detail.
 * The second branch reads the resolver's own return type instead, so a resolver
 * declared to return a precise tuple types the handler exactly as a static list
 * does. One that returns the wide `EndpointMcpInputRequired[]` types it as the
 * wide record, which is the truth about what it promised.
 */
type InferMcpInput<E> =
  Prop<Prop<E, 'tool'>, 'mcp'> extends { inputRequired: infer R }
    ? R extends readonly { key: string; schema: ZodType }[]
      ? McpInputOf<R>
      : R extends (call: never) => infer P
        ? McpInputOf<Awaited<P>>
        : unknown
    : unknown;

/**
 * What an endpoint's handler must return: the `Response` itself for a `raw`
 * endpoint, the output type when there is an output schema, nothing otherwise.
 * Enforced in both directions — a raw handler returning data and a normal
 * handler returning a `Response` are both compile errors (the latter used to
 * be accepted and silently serialized to `{}`).
 */
type HandlerReturn<E> = E extends { rawResponse: true }
  ? Response | Promise<Response>
  : Prop<E, 'stream'> extends { item: ZodType<infer O> }
    ? AsyncIterable<O> | Promise<AsyncIterable<O>>
    : Prop<E, 'output'> extends ZodType
      ? Promise<InferOutput<E>> | InferOutput<E>
      : void | Promise<void>;

/**
 * `ctx.req` is optional in general — a tool call has no `Request`. A raw
 * endpoint is HTTP-only by declaration, and its handler needs the request
 * (`serveFile(ctx.req, …)` reads `Range` / `If-None-Match`), so it is narrowed
 * to a guaranteed `Request` there rather than making every raw handler write
 * a non-null assertion. → ADR 0038.
 */
type RequiredRequest<E> = E extends
  | { rawResponse: true }
  | { stream: EndpointStreamDescriptor }
  ? { req: Request }
  : unknown;
type RequiredStreamSignal<E> = E extends { stream: EndpointStreamDescriptor }
  ? { signal: AbortSignal }
  : unknown;
type RetainedRawBody<E> = E extends { rawBody: true }
  ? { req: Request; rawBody: string }
  : unknown;
type RequiredResponseMetadata<E> = E extends { responseMeta: EndpointResponseMeta }
  ? { req: Request; response: ResponseMetadata }
  : unknown;

export type EndpointHandlerContext<
  E extends EndpointDef,
  TCtx extends RuntimeContext = HandlerContext,
> = TCtx & { params: InferParams<E>; input: InferInput<E> } & RequiredRequest<E> &
  RequiredStreamSignal<E> &
  RetainedRawBody<E> &
  RequiredResponseMetadata<E> &
  InferMcpInput<E> &
  (E extends { multipart: infer M extends MultipartDescriptor }
    ? M extends { delivery: 'stream' }
      ? unknown
      : { files: MultipartBufferedFiles<M> }
    : unknown);

// The default is the loose runtime context, not `HandlerContext` (whose
// `params` default to `undefined`): the per-endpoint context intersects the
// base with the inferred params, and `undefined & { id: string }` is `never`.
/** Map of typed endpoint handler implementations keyed by contract endpoint name. */
export type Handlers<
  C extends Record<string, EndpointDef>,
  TCtx extends RuntimeContext = RuntimeContext,
> = {
  [K in keyof C]: C[K] extends { multipart: { delivery: 'stream' } }
    ? StreamingMultipartImplementation
    : (ctx: EndpointHandlerContext<C[K], TCtx>) => HandlerReturn<C[K]>;
};

/**
 * The scope a single endpoint actually runs under — its own `scope` when it
 * declares one, otherwise the contract's group scope. Mirrors the runtime
 * resolution in `bindContract` (`endpoint.scope ?? groupScope`).
 *
 * The test is on the KEY, not on the property being required: an endpoint built
 * with a conditional spread has `scope?: 'public'`, meaning it may or may not
 * carry that scope at runtime. Such an endpoint resolves to BOTH scopes, so its
 * handler is typed against what the two guarantee in common — never against the
 * group scope alone, which is what a required-property test would silently do.
 *
 * An endpoint that widens `scope` to `string` (a hoisted variable, an
 * `EndpointDef` annotation) is no key of any scope map, so `ScopedHandlers`
 * reports it instead of falling back.
 */
export type EffectiveScope<
  E extends EndpointDef,
  TContractScope extends string,
> = 'scope' extends keyof E
  ? Extract<E['scope'], string> | (undefined extends E['scope'] ? TContractScope : never)
  : TContractScope;

/** A scope map: each scope key to the extra context fields it guarantees. */
export type ScopeContexts = Record<string, object>;

/**
 * Handlers typed per endpoint by that endpoint's effective scope, instead of one
 * superset context for the whole contract.
 *
 * The guard (`extends keyof TScopes ? … : …`) is load-bearing twice: it keeps
 * `TScopes[…]` a legal index inside the library, and it puts the failure in the
 * handler map's VALUE position, so TypeScript reports
 * `Types of property "x" are incompatible` against a message that names the
 * offending scope — not `not assignable to type never`.
 *
 * Streaming multipart endpoints keep today's shape: `defineMultipartStream`
 * pins its own context, so scope fields do not reach them here either.
 */
export type ScopedHandlers<
  C extends Record<string, EndpointDef>,
  TContractScope extends string,
  TScopes extends ScopeContexts,
> = {
  [K in keyof C]: C[K] extends { multipart: { delivery: 'stream' } }
    ? StreamingMultipartImplementation
    : EffectiveScope<C[K], TContractScope> extends keyof TScopes
      ? (
          ctx: EndpointHandlerContext<
            C[K],
            RuntimeContext & TScopes[EffectiveScope<C[K], TContractScope> & keyof TScopes]
          >,
        ) => HandlerReturn<C[K]>
      : `stitchkit: endpoint scope "${EffectiveScope<C[K], TContractScope> &
          string}" is not declared in createScopedImplement`;
};

export interface MultipartFileMetadata {
  field: string;
  filename: string;
  contentType: string;
  size?: number;
}

export interface MultipartReceiverResult<T> {
  value: T;
  cleanup: () => void | Promise<void>;
}

export type MultipartReceiver<T = unknown> = (options: {
  metadata: MultipartFileMetadata;
  stream: ReadableStream<Uint8Array>;
  signal: AbortSignal;
}) => MultipartReceiverResult<T> | Promise<MultipartReceiverResult<T>>;

/** Runtime-neutral representation produced by `defineMultipartStream`. */
export interface StreamingMultipartImplementation {
  readonly kind: 'stitchkit.multipart.stream';
  readonly receivers: Record<string, MultipartReceiver>;
  execute(ctx: RuntimeContext, files: Record<string, unknown>): unknown;
}

/**
 * Stable identity shared by HTTP contract endpoints and pathless native tool operations: what
 * tool lifecycle/audit read. `MethodDef` adds the HTTP route path and executable contract schemas;
 * the tool options are the endpoint's `tool` group (`EndpointToolOptions`).
 */
export interface OperationIdentity extends Pick<EndpointToolOptions, OperationToolOption> {
  method: HttpMethod;
  desc: string;
  /**
   * Owning contract's prefix — the "service" half of a stable `(service, action)` identity for
   * hooks / audit / observability, set by `implement` / `implementRemote`. → ADR 0022.
   */
  serviceName: string;
  /**
   * Endpoint key in the contract (e.g. `updatePartial`) — the "action" half of
   * the identity. Not in `path`, and `toolName` is absent on HTTP-only endpoints,
   * so this is the only stable per-endpoint key. → ADR 0022.
   */
  key: string;
  toolName?: string;
  scope?: string;
  /** Closed side-effect classification (`'read'` or `'write'`) declared on the operation. */
  effect?: OperationEffect;
  /** The codes the operation declared it refuses with, resolved (`EndpointDef.refuses`). → ADR 0330 */
  refuses?: readonly DescribedRefusal[];
  /**
   * Opaque app-defined metadata from `EndpointDef.meta` — the core gives it no
   * meaning. Read it in lifecycle hooks (`endpoint.meta?.X`) or on tool mounts;
   * the consumer narrows the type. Never serialized to OpenAPI. → ADR 0021.
   */
  meta?: Record<string, unknown>;
}

export interface MethodDef<TParams = unknown, TInput = unknown, TOutput = unknown>
  extends OperationIdentity {
  path: string;
  expose?: readonly Transport[];
  paramsSchema?: ZodType<TParams>;
  inputSchema?: ZodType<TInput>;
  outputSchema?: ZodType<TOutput>;
  /** The tool-surface answer declared with `withToolView`; HTTP never reads it. → ADR 0196. */
  toolView?: EndpointToolView;
  stream?: EndpointStreamDescriptor;
  multipart?: MultipartDescriptor;
  multipartReceivers?: Record<string, MultipartReceiver>;
  /** Per-route JSON body ceiling; enforced before full buffering. */
  maxJsonBodyBytes?: number;
  /** Declared contract timeout ceiling in milliseconds — from `EndpointDef.timeout`. */
  timeout?: number;
  /** Whether the operation is safe to replay after a reconnect — from `EndpointDef.idempotent`. → ADR 0027. */
  idempotent?: boolean;
  /** The handler returns the `Response` itself — from `EndpointDef.rawResponse`. → ADR 0038. */
  rawResponse?: true;
  /** Retain the decoded JSON request text on `ctx.rawBody`. HTTP-only. */
  rawBody?: true;
  /**
   * The JSON body may also arrive as `text/plain` — from `EndpointDef.safelistedBody`.
   * Honoured only for an `Origin` on the server's explicit CORS allow-list. → ADR 0165.
   */
  safelistedBody?: true;
  /** Static success metadata for an HTTP-only typed-data endpoint. → ADR 0052. */
  responseMeta?: EndpointResponseMeta;
  /** Documented response media type of a raw-response endpoint — OpenAPI only. */
  contentType?: string;
  handler: (ctx: RuntimeContext) => Promise<TOutput> | TOutput;
}

/**
 * HTTP context available to the pre-body authorization phase. Path params have
 * already been validated, while request payload state is deliberately absent.
 */
export interface AuthorizationContext extends RuntimeContext {
  input: undefined;
  files?: never;
}

/** Bound service definition produced by `implement` and mounted on a handler or server. */
export interface ServiceDef {
  name: string;
  prefix: string;
  scope: string;
  methods: Record<string, MethodDef<unknown, unknown, unknown>>;
}

/** Request lifecycle hooks invoked across routing, authorization, execution, and error handling. */
export interface LifecycleHooks {
  onRequest?: (req: Request) => undefined | Response | Promise<undefined | Response>;
  authorize?: (ctx: AuthorizationContext, endpoint: MethodDef) => void | Promise<void>;
  beforeHandle?: (ctx: RuntimeContext, endpoint: MethodDef) => void | Promise<void>;
  afterHandle?: (
    ctx: RuntimeContext,
    result: unknown,
    endpoint: MethodDef,
  ) => unknown | Promise<unknown>;
  /**
   * Matched contract errors try group then global, stopping at the first Response.
   * Undefined or a throw falls through with the original error; hook failures are
   * internally diagnosed. Raw/unmatched/pre-route errors use only the global hook.
   * Confirmed client cancellation bypasses error hooks.
   */
  onError?: (
    ctx: RuntimeContext,
    error: unknown,
    endpoint?: MethodDef,
  ) => Response | undefined | Promise<Response | undefined>;
}

/**
 * The hooks a route group may declare.
 *
 * `onRequest` is deliberately absent. It runs **before routing** — that is what
 * makes it the place to refuse a request without dispatching it — and a group is
 * not known until routing has chosen one, so a per-group `onRequest` could only
 * be honoured by matching the group prefix a second time, in a second router,
 * ahead of the real one. It was declarable here for a long time and dispatched
 * nowhere: it typechecked, it ran, and it fenced nothing. Refusing it in the type
 * is the honest repair — an option that cannot be honoured must not be
 * expressible. Refuse a request before dispatch with the server-level
 * `hooks.onRequest`; gate a group with `authorize`, which runs once the
 * endpoint is known.
 */
export type RouteGroupHooks = Omit<LifecycleHooks, 'onRequest'>;

/** Collection of services sharing an optional URL path prefix and group lifecycle hooks. */
export interface RouteGroup {
  pathPrefix?: string;
  services: ServiceDef[];
  hooks?: RouteGroupHooks;
}

/**
 * A non-contract HTTP route — for things that cannot be a clean JSON
 * request/response contract: auth bootstrap (cookies, OAuth redirects),
 * external webhooks (signature/IP verification), static files, socket.io.
 *
 * Matched in the same router as contract routes (shared CORS / `onRequest`),
 * but the handler is raw `Request → Response` — no schema parsing and no
 * `beforeHandle` auth gate; the route authorizes itself.
 */
/** Context passed to a `RawRoute` handler alongside the raw `Request`. */
export interface RawRouteContext<TServer = unknown> {
  /**
   * Matched `:param` path segments. A named trailing wildcard such as
   * `/*filePath` adds its remainder under `params.filePath`.
   */
  params: Record<string, string>;
  /**
   * The runtime server instance. It defaults to `unknown` at the Fetch-clean
   * boundary and is concrete on runtime-owned APIs such as `createServer`.
   * Absent when the handler runs via the bare `createHandler` fetch.
   */
  server?: TServer;
  /**
   * Client IP — the real socket peer, or, when that peer is a `trustProxy`
   * proxy, the first untrusted `x-forwarded-for` hop from the right. Resolved
   * by the framework; never spoofable by a client header.
   */
  ipAddress?: string;
}

/** Non-contract HTTP route handled directly as `Request` to `Response` within the same router. */
export interface RawRoute<TServer = unknown> {
  method: HttpMethod | 'ALL';
  /**
   * Stable service identity for observability policies. Unlike a contract
   * prefix this cannot be derived from `path`, so raw routes declare it here.
   */
  serviceName?: string;
  /** Optional action identity within `serviceName`; never inferred from `path`. */
  action?: string;
  /**
   * Exact path, `:param` segments, or a named trailing prefix wildcard. For
   * example `/app/:slug/*filePath` exposes `params.slug` and `params.filePath`.
   */
  path: string;
  /**
   * Raw handler — a standard `Request → Response` fetch handler plus a routing
   * `ctx` (matched path params, the server). Errors thrown here are caught by
   * the router and run through `hooks.onError` — same shape as contract errors.
   */
  handler: (req: Request, ctx: RawRouteContext<TServer>) => Response | Promise<Response>;
}

export type { StitchLogger } from '../internal/logger';

/** How a request finished — what `LoggingConfig.enrich` gets to react to. */
export interface LogOutcome {
  status: number;
  durationMs: number;
  errorCode?: string;
}

/**
 * Request-logging configuration. `logging: true` is shorthand for `logging: {}`
 * — **any** object turns request logging on; `logger` replaces the built-in
 * sink, and `skip` / `enrich` apply to whichever sink is active.
 */
export interface LoggingConfig {
  /** Send lines here instead of to the built-in formatter. */
  logger?: StitchLogger;
  /**
   * What the **built-in** formatter writes.
   *
   * - `'pretty'` — two coloured lines per request (`→` on arrival, `←` on
   *   completion), sized for a terminal. Carries no extra fields: a line to
   *   read is not a record to query.
   * - `'json'` — one structured line per completed request, carrying the
   *   request-context identity and whatever `enrich` returned.
   *
   * Unset, it follows `NODE_ENV`: `'json'` under `production`, `'pretty'`
   * otherwise — read **per request**, never at import or at build time, so the
   * environment that matters is the one the app runs in. Set it and the
   * environment stops being consulted at all.
   *
   * A project that validates its environment through one door (a Zod schema,
   * `@t3-oss/env-core`) should set this from *its* value: the raw `process.env`
   * this default reads is a second source of truth, and when the two disagree
   * the symptom is production quietly writing `'pretty'`.
   *
   * Irrelevant when `logger` is set: a sink always receives the structured
   * object, in every environment.
   */
  format?: LogFormat;
  /**
   * Silence a request. Consulted *after* the built-in noise filter (framework
   * assets, `favicon`, preflights), so it can only quieten more, never restore
   * a line the framework drops — `/_bun/` assets are served by the runtime
   * before `fetch` sees them, so un-skipping would be a promise the router
   * cannot keep. A throw is swallowed and treated as "do not skip".
   *
   * The case this exists for: a monitoring probe on a path that 404s every
   * cycle, and Socket.IO's polling transport, which logs a line per poll.
   */
  skip?: (req: Request, url: URL) => boolean;
  /**
   * Extra fields for the completion line. Runs once per request, at close —
   * not on the development `→` breadcrumb — and its keys are merged **under**
   * the framework's own, which always win: `traceId`, `method`, `path`,
   * `status`, `durationMs`, `errorCode` and `ip` in both sinks, plus `ts`,
   * `level` and `msg` on the built-in production line.
   *
   * One outcome-aware exception: on a `4xx`/`5xx` where the framework derived
   * no code (for example, a raw route returned an error `Response`), enrichment
   * may supply `errorCode`. It still cannot forge one on a `2xx`/`3xx` or
   * replace a framework-derived code. A discarded owned key warns once per
   * handler instead of failing silently.
   *
   * Four things to know:
   * - It reaches the structured output only: the production JSON line and a
   *   custom logger's `data`. The development `←` line stays as it is — it is a
   *   human-readable line, not a record — so **enriched fields are invisible in
   *   development**, which is exactly where they get written.
   * - Values must survive `JSON.stringify` on the built-in line. One that does
   *   not (a cycle, a `BigInt`) costs the extra fields for that line; the
   *   framework's own are re-emitted alone rather than losing the record.
   * - It is synchronous and the request body is **already consumed** by the
   *   time it runs. Body-derived records belong in request observability with
   *   `includePayload: true`, which clones before handler parsing.
   * - Its values reach the sink as given. A header echoed straight into a
   *   text-based logger can inject line breaks — sanitise anything
   *   caller-controlled, as the framework does for the request path.
   *
   * A throw is swallowed; the line is still written without the extra fields.
   */
  enrich?: (
    req: Request,
    url: URL,
    outcome: LogOutcome,
  ) => Record<string, unknown> | undefined;
}

/**
 * A fetch handler — what `createHandler` returns and what the servers hand to
 * the runtime. The optional second argument is the runtime's server handle:
 * Bun passes one (raw routes need it for upgrades), Node adapters never do.
 */
export type FetchHandler<TServer = unknown> = (
  req: Request,
  server?: TServer,
) => Promise<Response>;

/**
 * Runtime-neutral handler config — everything `createHandler` needs.
 * No Bun globals, no Bun types. This is the portability seam.
 */
export interface HandlerConfig<TServer = unknown> {
  services?: ServiceDef[];
  groups?: RouteGroup[];
  /**
   * Mount each `services` entry under a path prefix chosen by its `scope` — a
   * `scope → prefix` map, so resource-scoped APIs declare the mapping once
   * instead of hand-partitioning services into `groups`. A prefix may carry
   * `:param` segments (they reach `ctx.pathParams`), e.g.
   * `{ tenant: 'tenants/:tenantId', project: 'projects/:projectId' }`. A service
   * whose `scope` is not in the map mounts flat. Services listed under explicit
   * `groups` are unaffected (the group prefix wins). Scope stays a free string —
   * the core attaches no meaning beyond this lookup. → ADR 0024.
   */
  scopePrefixes?: Record<string, string>;
  rawRoutes?: RawRoute<TServer>[];
  /**
   * Default JSON request-body ceiling in bytes. A per-route
   * `EndpointDef.maxJsonBodyBytes` overrides it. Unset: 1 MiB — a larger body
   * is refused with `400 BAD_REQUEST` before it is buffered or parsed.
   */
  maxJsonBodyBytes?: number;
  /**
   * CORS for every HTTP response. A static `CorsConfig` names its origins and one
   * credentials flag; a `CorsOriginPolicy` answers per request origin, with or
   * without credentials, from the application's own data. Socket.IO keeps its
   * own `cors`.
   */
  cors?: CorsConfig | CorsOriginPolicy | undefined;
  /**
   * The current frontend build, named on every response as `X-Build-Id` so a
   * browser can tell it is running a bundle the server no longer serves
   * (`stitchkit/release`). Silent while the marker reads `null`. A custom
   * `cors.exposeHeaders` replaces the default list — include `X-Build-Id` there
   * or a cross-origin page cannot read it. → ADR 0167.
   */
  release?: Pick<ReleaseMarker, 'current'>;
  hooks?: LifecycleHooks;
  logging?: boolean | LoggingConfig;
  /** Framework-owned HTTP RequestEvent projection from `createObservability`. */
  observability?: HttpRequestObserver;
  /**
   * Report handler-output keys the contract schema removed, as dot-paths, through
   * the configured logger. **Off by default** — the strip itself is correct (the
   * contract is the published shape of the response), it is only *invisible*, and
   * a permanent key-diff on every response is the wrong price for that.
   *
   * Turn it on while migrating a live API: your handlers may be returning more
   * than the contract declares, and nothing else will tell you — types cannot
   * (structural typing does not reject excess properties) and the client just
   * receives fewer fields. Read the list, fix or widen the contracts, turn it off.
   * → ADR 0037.
   */
  warnOnOutputStrip?: boolean;
  /**
   * Resolve the trace id for a request. Returning `undefined` falls back to
   * {@link resolveTraceId} (a trusted inbound `x-request-id` / `x-trace-id`,
   * else a fresh id) — which is what makes `traceId: getTraceId` work: outside
   * an active observability context it yields `undefined`, and the framework
   * mints one instead of stamping the string `"undefined"`.
   */
  traceId?: (req: Request) => string | undefined;
  /**
   * Read the client IP from `x-forwarded-for` behind proxies you run:
   * `{ trustedPeer: (address) => boolean }` names them. The real socket peer
   * must be a trusted proxy, and the header is walked right to left to the
   * first untrusted address — the client's own left-hand entries are never
   * believed. Unset (the default): the socket peer is `ctx.ipAddress`, and a
   * spoofable header never reaches a rate-limit key or an audit row.
   * See {@link ClientIpOptions.trustProxy}.
   */
  trustProxy?: ClientIpOptions['trustProxy'];
}

/**
 * The composition seam shared by the servers that own their own `fetch`.
 *
 * Built-in request observability belongs in `HandlerConfig.observability` and
 * needs no wrapper. `wrapFetch` remains the escape hatch for unrelated
 * transport-level composition around the complete handler.
 */
export interface FetchComposition<TServer = unknown> {
  wrapFetch?: (fetch: FetchHandler<TServer>) => FetchHandler<TServer>;
}
