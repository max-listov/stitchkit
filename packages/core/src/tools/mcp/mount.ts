import {
  createRequestStateCodec,
  McpServer,
  type RequestStateCodec,
  type ServerOptions,
} from '@modelcontextprotocol/server';
import {
  assertErrorCodeMapping,
  type ErrorCodeMapping,
} from '../../contract/error-mapping';
import { isRecord } from '../../internal/typed';
import type { ServiceDef, StitchLogger } from '../../server/types';
import { resolveToolAccess, type ToolAccess } from '../access';
import type { ErrorHintFn, ToolCallHooks } from '../execute-hooks';
import { createToolRunner, type ToolExtend } from '../mount';
import type { RuntimeToolDefinition } from '../runtime-tool-declaration';
import { type McpResourceDef, RESOURCE_MIME_TYPE } from './app';
import { mcpCatalogStamp } from './catalog';
import type { McpCatalogStamp } from './catalog-stamp';
import {
  applyMcpLazyDiscovery,
  type ManagedLazyMcpTool,
  type McpLazyDiscoveryConfig,
  validateMcpLazyDiscovery,
} from './lazy-discovery';
import {
  formatMcpResult,
  type McpSchemaValidationConfig,
  type McpSurfaceDefinition,
  type McpSurfaceRegistry,
  type PreparedMcpServerSurface,
  type PreparedMcpSurface,
  prepareMcpServerSurface,
  prepareMcpSurface,
  type ValidateMcpSchemasConfig,
} from './prepare';
import { registerMcpTool } from './register';
import type { McpRoundRuntime, McpRoundState } from './round';
import { mountPreparedRuntimeMcp } from './runtime-tools';

/**
 * Options for `mountMcp`; `access` is required — pass `{ gate }` with your auth
 * `beforeHandle` hook, `{ open }`, or `{ inspect: true }` for read-only surface inspection.
 */
export interface McpMountConfig {
  context?: Record<string, unknown>;
  /** Tool-call observability hooks. */
  hooks?: ToolCallHooks;
  /**
   * Required access policy for every mounted tool call — pass `{ gate }` with
   * `beforeHandle` (for example from `createAuthHook`), `{ open: 'public' | 'local-operator' | 'remote' }`,
   * or `{ inspect: true }` for read-only surface inspection that refuses every execution.
   */
  access: ToolAccess;
  extend?: ToolExtend;
  /** Validation policy applied to the exact advertised MCP schemas. */
  schemaValidation?: McpSchemaValidationConfig;
  /** Logger for the `'warn'` policy — defaults to `console`. */
  logger?: StitchLogger;
  /** Coerce JSON-stringified arrays/objects in tool arguments. Default: true. */
  coerceJsonArgs?: boolean;
  /** Flatten discriminated union inputs into a single object. Default: false. */
  flattenUnionInput?: boolean;
  /**
   * Advertise every input, runtime tools included, with no `$ref`: references
   * written out, each recursive definition unrolled this many levels. A tool's
   * `tool.inputRecursionDepth` wins. Absent: references stay.
   */
  inputRecursionDepth?: number;
  /** The most levels the provider accepts in one input document; deeper nodes open. Absent: no limit. */
  inputNestingDepth?: number;
  /** Global error hint injected into every failed tool result. */
  errorHint?: ErrorHintFn;
  /** Shared error-code vocabulary or map applied to every failed MCP tool call. */
  errors?: ErrorCodeMapping;
  /** Report output keys the contract schema removed — → ADR 0037. */
  onOutputStrip?: (toolName: string, paths: string[]) => void;
  /** Opt-in lazy tool discovery hiding non-initial contract tools behind a built-in search tool. */
  discovery?: McpLazyDiscoveryConfig;
}

interface PreparedMcpMountConfig extends McpMountConfig {
  multiRoundRuntime?: McpRoundRuntime;
  /** The catalog this surface advertises, stamped onto listings and results. */
  catalog?: McpCatalogStamp;
  /** Additional tool names mounted on the same server (for example runtime tools) that `searchToolName` cannot collide with. */
  reservedToolNames?: readonly string[];
}

/**
 * Validate that every contract tool in `services` can be advertised on the MCP
 * surface — object-shaped, JSON Schema-compatible input / output, no tool-name
 * collision across services. The build-time check behind `mountMcp` — also
 * callable on its own (a startup assertion, a test) to fail a deploy before
 * the first request.
 */
export function validateMcpSchemas(config: ValidateMcpSchemasConfig): void {
  prepareMcpSurface(config.services, {
    extend: config.extend,
    flattenUnionInput: config.flattenUnionInput,
    inputRecursionDepth: config.inputRecursionDepth,
    inputNestingDepth: config.inputNestingDepth,
    schemaValidation: config,
    logger: config.logger,
  });
}

/**
 * Registers contract services as tools on an existing MCP server; the services you pass are
 * the whole tool list.
 */
export function mountMcp(
  mcpServer: McpServer,
  services: ServiceDef | ServiceDef[],
  config: McpMountConfig,
): void {
  resolveToolAccess('mountMcp', config);
  assertErrorCodeMapping('mountMcp', config.errors);
  const prepared = prepareMcpSurface(services, {
    extend: config.extend,
    flattenUnionInput: config.flattenUnionInput,
    inputRecursionDepth: config.inputRecursionDepth,
    inputNestingDepth: config.inputNestingDepth,
    schemaValidation: config.schemaValidation,
    logger: config.logger,
  });
  mountPreparedMcp(mcpServer, prepared, {
    ...config,
    catalog: mcpCatalogStamp({ contractTools: prepared, runtimeTools: [] }),
  });
}

/** Register a prepared immutable surface onto one fresh server/runtime. */
export function mountPreparedMcp(
  mcpServer: McpServer,
  prepared: PreparedMcpSurface,
  config: PreparedMcpMountConfig,
): void {
  const lifecycle = resolveToolAccess('mountPreparedMcp', config);
  assertErrorCodeMapping('mountPreparedMcp', config.errors);
  const validatedDiscovery =
    config.discovery !== undefined
      ? validateMcpLazyDiscovery(
          config.discovery,
          prepared.map((descriptor) => descriptor.mountable.name),
          config.reservedToolNames,
        )
      : undefined;
  // Under discovery each session lists a different subset, so no listing equals the digest of the
  // whole surface: like a surface with raw tools, it claims no catalog stamp (ADR 0293).
  const catalog = validatedDiscovery === undefined ? config.catalog : undefined;
  const runTool = createToolRunner({
    source: 'mcp',
    toolSurface: true,
    extend: config.extend,
    context: config.context,
    hooks: config.hooks,
    lifecycle,
    coerceJsonArgs: config.coerceJsonArgs,
    onOutputStrip: config.onOutputStrip,
    errors: config.errors,
  });

  const registeredTools: ManagedLazyMcpTool[] = [];
  for (const descriptor of prepared) {
    const { method, name } = descriptor.mountable;
    const registered = registerMcpTool(
      mcpServer,
      {
        name,
        description: method.desc,
        ui: method.ui,
      },
      descriptor,
      {
        runTool,
        formatResult: (result, mode, toolName) =>
          formatMcpResult(result, mode, toolName, config.errorHint),
        catalog,
        multiRoundRuntime: config.multiRoundRuntime,
        hooks: config.hooks,
        lifecycle,
        context: config.context,
        errors: config.errors,
      },
    );
    registeredTools.push({ name, description: method.desc, registered });
  }

  if (validatedDiscovery !== undefined) {
    applyMcpLazyDiscovery({
      server: mcpServer,
      discovery: validatedDiscovery,
      tools: registeredTools,
      lifecycle,
      hooks: config.hooks,
      context: config.context,
      catalog,
      coerceJsonArgs: config.coerceJsonArgs,
      errorHint: config.errorHint,
      errors: config.errors,
      onOutputStrip: config.onOutputStrip,
    });
  }
}

/**
 * Transport-neutral build config for an MCP server — everything needed to turn
 * contract services into a live `McpServer`, minus how the identity is
 * resolved. `createMcpHandler` (HTTP) and `createStdioMcpServer` (stdio) each
 * add their own `auth` on top.
 */
export interface McpServerSharedConfig<TAuth> {
  /** MCP server identity (name + version). */
  serverInfo: { name: string; version: string };
  /** Context merged into every contract handler (`mountMcp` context). */
  context?: (auth: TAuth) => Record<string, unknown>;
  /** Tool-call observability hooks — `afterToolCall` fires for every result
   *  (success and error), so the consuming app can log MCP tool outcomes;
   *  `onToolError` adds the raw thrown value behind a failed one. */
  hooks?: ToolCallHooks;
  /** Required access policy for every tool call — pass `{ gate }` with
   *  `beforeHandle` (for example from `createAuthHook`), `{ open: 'public' | 'local-operator' | 'remote' }`,
   *  or `{ inspect: true }` for read-only surface inspection that refuses every execution. */
  access: ToolAccess;
  /** Add extra tool arguments resolved into handler context (e.g. a `tenantId`
   *  for one API key serving many tenants). Same `ToolExtend` accepted by
   *  `mountMcp` — without this, the batteries-path (`createMcpHandler`) could not
   *  reach it and a consumer had to hand-wrap every service. */
  extend?: ToolExtend;
  /** Validation policy applied to the exact advertised MCP schemas. */
  schemaValidation?: McpSchemaValidationConfig;
  /** Logger for schema-incompatibility warnings — defaults to `console`. */
  logger?: StitchLogger;
  /** Explicit unprotected SDK escape hatch. Prefer `runtimeTools`; registrations
   *  here do not receive stitchkit validation, lifecycle, context or hooks. */
  rawTools?: (server: McpServer, auth: TAuth) => void;
  /** MCP Apps UI resources (`ui://…`) served for tools that declare `ui`. */
  resources?: McpResourceDef[];
  /** Server instructions — a short (≤2KB) hint to the host on when and how to
   *  use these tools. Surfaced to MCP tool-search. */
  instructions?: string;
  /** Explicit modern MCP cache policy. Omitted operations stay zero/private. */
  cache?: {
    operations?: NonNullable<ServerOptions['cacheHints']>;
  };
  /** Signed multi-round continuation policy for tools declaring `mcp.inputRequired`. */
  multiRound?: {
    state: {
      /** Shared HMAC key, at least 32 bytes. */
      key: Uint8Array | string;
      /** Continuation lifetime. Default 10 minutes. */
      ttlSeconds?: number;
      /** Stable authenticated principal bound into every continuation. */
      principal: (auth: TAuth) => string;
    };
    /** Legacy stdio shim and round limits owned by the official SDK. */
    serving?: NonNullable<ServerOptions['inputRequired']>;
  };
  /** Coerce JSON-stringified arrays/objects in tool arguments. Default: true. */
  coerceJsonArgs?: boolean;
  /** Flatten discriminated union inputs into a single object. Default: false. */
  flattenUnionInput?: boolean;
  /**
   * Advertise every input, runtime tools included, with no `$ref`: references
   * written out, each recursive definition unrolled this many levels. A tool's
   * `tool.inputRecursionDepth` wins. Absent: references stay.
   */
  inputRecursionDepth?: number;
  /** The most levels the provider accepts in one input document; deeper nodes open. Absent: no limit. */
  inputNestingDepth?: number;
  /** Global error hint injected into every failed tool result. */
  errorHint?: ErrorHintFn;
  /** Shared error-code vocabulary or map applied to every failed MCP tool call. */
  errors?: ErrorCodeMapping;
  /** Report output keys the contract schema removed — → ADR 0037. */
  onOutputStrip?: (toolName: string, paths: string[]) => void;
  /** Opt-in lazy tool discovery hiding non-initial contract tools behind a built-in search tool. */
  discovery?: McpLazyDiscoveryConfig;
}

/**
 * Surface config with a fixed or per-identity list of services and runtime tools; cannot be
 * combined with `surfaces`.
 */
export interface DirectMcpSurfaceConfig<TAuth> {
  /** Contract services exposed as MCP tools — may depend on the identity. */
  services: ServiceDef[] | ((auth: TAuth) => ServiceDef[]);
  /** Framework-managed runtime tools — may depend on the identity. */
  runtimeTools?:
    | readonly RuntimeToolDefinition[]
    | ((auth: TAuth) => readonly RuntimeToolDefinition[]);
  surfaces?: never;
  selectSurface?: never;
}

/**
 * Surface config with a fixed registry of named surfaces and a `selectSurface` function
 * picking one per identity; all surfaces are prepared once at build.
 */
export interface FiniteMcpSurfaceConfig<TAuth, TSurfaces extends McpSurfaceRegistry> {
  /** Finite immutable surfaces, all prepared eagerly exactly once. */
  surfaces: TSurfaces;
  /** Select one declared surface for the resolved identity. */
  selectSurface: (auth: TAuth) => Extract<keyof TSurfaces, string>;
  services?: never;
  runtimeTools?: never;
}

/**
 * Transport-neutral MCP build config. Use direct services for a static or truly
 * identity-dynamic surface; use `surfaces` for a bounded role/plan registry.
 */
export type McpServerBuildConfig<
  TAuth,
  TSurfaces extends McpSurfaceRegistry = McpSurfaceRegistry,
> = McpServerSharedConfig<TAuth> &
  (DirectMcpSurfaceConfig<TAuth> | FiniteMcpSurfaceConfig<TAuth, TSurfaces>);

/**
 * Build an `McpServer` from contract services for a resolved identity.
 * Transport-agnostic — the shared core behind every MCP transport.
 */
export function buildMcpServer(config: McpServerBuildConfig<undefined>): McpServer;
export function buildMcpServer<TAuth>(
  config: McpServerBuildConfig<TAuth>,
  auth: TAuth,
): McpServer;
export function buildMcpServer(config: unknown, auth?: unknown): McpServer {
  resolveToolAccess('buildMcpServer', config);
  if (!isMcpServerBuildConfig(config)) {
    throw new TypeError('[stitchkit] buildMcpServer requires a valid config object');
  }
  assertErrorCodeMapping('buildMcpServer', config.errors);
  let surface: McpSurfaceDefinition;
  if (config.surfaces) {
    const key = config.selectSurface(auth);
    if (!Object.hasOwn(config.surfaces, key)) {
      throw new Error(`[stitchkit] Unknown MCP surface "${key}"`);
    }
    const selected = config.surfaces[key];
    if (!selected) throw new Error(`[stitchkit] Unknown MCP surface "${key}"`);
    surface = selected;
  } else {
    const services =
      typeof config.services === 'function' ? config.services(auth) : config.services;
    const runtimeTools =
      typeof config.runtimeTools === 'function'
        ? config.runtimeTools(auth)
        : config.runtimeTools;
    surface = { services, runtimeTools };
  }
  const prepared = prepareMcpServerSurface(surface, {
    extend: config.extend,
    flattenUnionInput: config.flattenUnionInput,
    inputRecursionDepth: config.inputRecursionDepth,
    inputNestingDepth: config.inputNestingDepth,
    schemaValidation: config.schemaValidation,
    logger: config.logger,
    multiRound: {
      stateConfigured: config.multiRound !== undefined,
      maxRounds: config.multiRound?.serving?.maxRounds ?? 10,
    },
  });
  return buildMcpServerFromPrepared(config, auth, prepared);
}

function isMcpServerBuildConfig(value: unknown): value is McpServerBuildConfig<unknown> {
  return isRecord(value) && isRecord(value.serverInfo);
}

const servedCatalogs = new WeakMap<McpServer, McpCatalogStamp>();

/**
 * The stamp of everything a built server advertises in `tools/list`, or `undefined` when part
 * of it is unknown to StitchKit (`rawTools`).
 */
export function servedMcpCatalog(server: McpServer): McpCatalogStamp | undefined {
  return servedCatalogs.get(server);
}

/** Build one fresh server from a deterministic surface prepared by its owner. */
export function buildMcpServerFromPrepared<TAuth>(
  config: McpServerBuildConfig<TAuth>,
  auth: TAuth,
  prepared: PreparedMcpServerSurface,
): McpServer {
  const lifecycle = resolveToolAccess('buildMcpServerFromPrepared', config);
  assertErrorCodeMapping('buildMcpServerFromPrepared', config.errors);
  let roundCodec: RequestStateCodec<McpRoundState> | undefined;
  if (config.multiRound) {
    const principal = config.multiRound.state.principal(auth);
    roundCodec = createRequestStateCodec({
      key: config.multiRound.state.key,
      ttlSeconds: config.multiRound.state.ttlSeconds,
      bind: (mcpContext) => `${mcpContext.mcpReq.method}\0${principal}`,
    });
  }
  const dynamicSurface =
    !config.surfaces &&
    (typeof config.services === 'function' || typeof config.runtimeTools === 'function');
  const serverOptions: ServerOptions = {
    ...(config.instructions !== undefined && { instructions: config.instructions }),
    ...(!dynamicSurface &&
      config.cache?.operations !== undefined && {
        cacheHints: config.cache.operations,
      }),
    ...(config.multiRound?.serving !== undefined && {
      inputRequired: config.multiRound.serving,
    }),
    ...(roundCodec !== undefined && {
      requestState: { verify: roundCodec.verify },
    }),
  };
  const server = new McpServer(config.serverInfo, serverOptions);
  const context = config.context?.(auth);
  const catalog = mcpCatalogStamp(prepared);
  // Raw SDK registrations are outside the stamp, and discovery lists a subset per session: such a
  // surface never claims to know its whole catalog.
  if (!config.rawTools && config.discovery === undefined)
    servedCatalogs.set(server, catalog);
  mountPreparedMcp(server, prepared.contractTools, {
    catalog,
    context,
    hooks: config.hooks,
    access: config.access,
    extend: config.extend,
    schemaValidation: config.schemaValidation,
    logger: config.logger,
    coerceJsonArgs: config.coerceJsonArgs,
    flattenUnionInput: config.flattenUnionInput,
    inputRecursionDepth: config.inputRecursionDepth,
    inputNestingDepth: config.inputNestingDepth,
    errorHint: config.errorHint,
    errors: config.errors,
    onOutputStrip: config.onOutputStrip,
    discovery: config.discovery,
    reservedToolNames: prepared.runtimeTools.map((entry) => entry.definition.name),
    ...(roundCodec !== undefined && {
      multiRoundRuntime: {
        codec: roundCodec,
        maxRounds: config.multiRound?.serving?.maxRounds ?? 10,
      },
    }),
  });
  mountPreparedRuntimeMcp(server, prepared.runtimeTools, {
    catalog,
    context,
    hooks: config.hooks,
    lifecycle,
    coerceJsonArgs: config.coerceJsonArgs,
    errors: config.errors,
    onOutputStrip: config.onOutputStrip,
    formatResult: (result, mode, toolName) =>
      formatMcpResult(result, mode, toolName, config.errorHint),
    ...(roundCodec !== undefined && {
      multiRoundRuntime: {
        codec: roundCodec,
        maxRounds: config.multiRound?.serving?.maxRounds ?? 10,
      },
    }),
  });
  config.rawTools?.(server, auth);
  for (const resource of config.resources ?? []) {
    mountMcpResource(server, resource);
  }
  return server;
}

/**
 * Register one MCP Apps UI resource on an `McpServer`. The `read` callback's
 * HTML is served under the resource `uri` with the apps MIME type; any `ui`
 * metadata (CSP, border, domain) is attached to the content's `_meta.ui`.
 */
export function mountMcpResource(server: McpServer, resource: McpResourceDef): void {
  server.registerResource(
    resource.name,
    resource.uri,
    {
      mimeType: resource.mimeType ?? RESOURCE_MIME_TYPE,
      ...(resource.cacheHint !== undefined && { cacheHint: resource.cacheHint }),
    },
    async () => ({
      contents: [
        {
          uri: resource.uri,
          mimeType: resource.mimeType ?? RESOURCE_MIME_TYPE,
          text: await resource.read(),
          ...(resource.ui && { _meta: { ui: resource.ui } }),
        },
      ],
    }),
  );
}
