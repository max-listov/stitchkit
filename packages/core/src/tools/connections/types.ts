import type { ToolTransport } from '../../contract/define';
import type { EndpointToolAnnotations } from '../../contract/tool-options';
import type { ToolShown } from '../../contract/tool-shown';
import type { McpCatalogStamp } from '../mcp/catalog-stamp';
import type { RuntimeToolDefinition } from '../runtime-tool';
import type { ConnectionTokenProvider, ConnectionToolSkipReporter } from './runtime';

/** One tool discovered from an external MCP server's `tools/list`. */
export interface DiscoveredMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** The server's own hints about the tool; whether it only reads is the one the CLI acts on. */
  annotations?: EndpointToolAnnotations;
  /** What the server says a person may see of a call. */
  shown?: ToolShown;
}

/** Where one remote HTTP MCP server lives, plus static request headers. */
export interface McpHttpConnectionTransport {
  url: string;
  headers?: Record<string, string>;
}

/** Local stdio MCP server spawned directly without a shell and stopped via `close()`. */
export interface McpStdioConnectionTransport {
  /** Absolute path to the MCP server executable. */
  command: string;
  /** Arguments passed to the executable. */
  args?: readonly string[];
  /** Absolute working directory for the child process. */
  cwd: string;
  /** Declared-only environment variables for the child process (defaults to `{}`). */
  env?: Record<string, string>;
  /** Receives decoded `stderr` chunks from the child process; omitted keeps a bounded tail in failures. */
  onStderr?: (chunk: string) => void;
}

/** Either remote HTTP or local stdio transport for an MCP client connection. */
export type McpConnectionTransport =
  | McpHttpConnectionTransport
  | McpStdioConnectionTransport;

/** Discovered-tool filter: `allow` is a whitelist, `block` removes from it. */
export interface McpToolFilter {
  allow?: readonly string[];
  block?: readonly string[];
}

/** The policy phase of a connection operation. */
export type ConnectionPhase = 'discovery' | 'call';

/** Fixed operation names carried by safe connection failures. */
export type ConnectionOperation =
  | 'initialize'
  | 'notifications/initialized'
  | 'tools/list'
  | 'tools/call'
  | 'endpoint'
  | 'request'
  | 'openapi/spec'
  | 'openapi/call';

/** Positive finite integer bounds for one logical operation. */
export interface ConnectionOperationLimits {
  /**
   * Deadline in milliseconds, including transport negotiation and body reads. Defaults to the
   * connection's shared `timeoutMs`; with neither set, discovery allows 300_000 and a call 30_000.
   */
  timeoutMs?: number;
  /**
   * End the operation when nothing arrives for this many milliseconds — response headers and
   * every body chunk restart it, so a slow transfer that keeps delivering is not cut off.
   * Discovery with no declared `timeoutMs` (here or shared) defaults to 30_000; otherwise, and
   * for a call, there is none unless set — a tool may compute in silence before it answers.
   * Fails with `ConnectionTimeoutError` whose `deadline` is `'idle'`.
   */
  idleTimeoutMs?: number;
  /** Raw response-body byte ceiling, including SSE framing. */
  maxResponseBytes?: number;
}

/** Phase-specific overrides of a connection's shared response bounds. */
export interface McpConnectionLimits {
  discovery?: ConnectionOperationLimits;
  call?: ConnectionOperationLimits;
}

/** Declarative remote HTTP MCP client connection, before it is mounted. */
export interface McpHttpClientConnectionConfig {
  name: string;
  tools?: McpToolFilter;
  /** Non-secret diagnostic discriminator when the same connection is mounted twice. */
  instanceKey?: string;
  /**
   * Shared logical-operation deadline for both phases. Unset, discovery allows 300_000
   * milliseconds (its idle deadline ends a dead one) and a call 30_000.
   */
  timeoutMs?: number;
  /** Response body or stdio line ceiling in bytes; defaults to 1 MiB. */
  maxResponseBytes?: number;
  /** Discovery and call overrides; omitted fields inherit the shared bounds. */
  limits?: McpConnectionLimits;
  /**
   * Which surfaces this server's discovered tools appear on; default MCP and
   * AGENT. Naming `['CLI']` is how a whole server becomes a set of commands,
   * without the consumer rebuilding each discovered definition — and a
   * connection without it contributes nothing to the CLI, because CLI exposure
   * is explicit everywhere else in the framework too.
   */
  expose?: readonly ToolTransport[];
  transport: McpHttpConnectionTransport;
  token?: ConnectionTokenProvider;
  /** Extra hosts a request may name, beside the connection URL's own host. */
  allowHosts?: readonly string[];
  /**
   * Where the discovered catalog is kept between processes. When the server stamps its
   * catalog (a StitchKit server does), a stored catalog with the live stamp is mounted without
   * asking for `tools/list`; any other answer lists and stores again.
   */
  catalog?: McpConnectionCatalogStore;
}

/** Declarative local stdio MCP client connection, before it is mounted. */
export interface McpStdioClientConnectionConfig
  extends Omit<
    McpHttpClientConnectionConfig,
    'transport' | 'token' | 'allowHosts' | 'catalog'
  > {
  transport: McpStdioConnectionTransport;
  token?: never;
  allowHosts?: never;
  catalog?: never;
}

/** Declarative MCP client connection, before it is mounted. */
export type McpClientConnectionConfig =
  | McpHttpClientConnectionConfig
  | McpStdioClientConnectionConfig;

/** One stored `tools/list` result and the catalog stamp it was listed under. */
export interface McpConnectionCatalogEntry {
  stamp: McpCatalogStamp;
  /** The `tools/list` result exactly as received, before any `tools` filter. */
  result: unknown;
}

/**
 * The application's storage for a connection's discovered catalog — a file, a database row.
 * A failing `load` or `store` costs a `tools/list`, never the mount; a loaded entry is
 * validated before it is used.
 */
export interface McpConnectionCatalogStore {
  load():
    | McpConnectionCatalogEntry
    | undefined
    | Promise<McpConnectionCatalogEntry | undefined>;
  store(entry: McpConnectionCatalogEntry): void | Promise<void>;
}

/** A defined MCP connection. */
export type McpClientConnection =
  | (McpHttpClientConnectionConfig & { kind: 'mcp' })
  | (McpStdioClientConnectionConfig & { kind: 'mcp' });

/** Declarative OpenAPI connection; `spec` is an object, JSON text or JSON URL. */
export interface OpenApiConnectionConfig {
  name: string;
  spec: object | string;
  baseUrl?: string;
  token?: ConnectionTokenProvider;
  instanceKey?: string;
  allowHosts?: readonly string[];
  /** Per-request deadline in milliseconds; defaults to 30_000. */
  timeoutMs?: number;
  /** Response body ceiling in bytes; defaults to 1 MiB. */
  maxResponseBytes?: number;
  /** Which surfaces every mounted operation appears on; default MCP and AGENT. */
  expose?: readonly ToolTransport[];
}

/** A defined OpenAPI connection. */
export interface OpenApiConnection extends OpenApiConnectionConfig {
  kind: 'openapi';
}

/** Either connection kind accepted by {@link mountConnections}. */
export type ConnectionDefinition = McpClientConnection | OpenApiConnection;

/** The mount-level ceiling on how many foreign tools may be exposed. */
export interface ConnectionBudget {
  maxTools?: number;
  /** Sum of every foreign tool's JSON-schema bytes, across all connections. */
  maxSchemaBytes?: number;
}

/** Shared mount policy for every connection in one call. */
export interface ConnectionMountOptions {
  budget?: ConnectionBudget;
  /**
   * Called for each discovered tool that could not be mounted. Defaults to a
   * stderr line naming the connection, the tool and the reason; the rest of the
   * surface is mounted either way.
   */
  onSkippedTool?: ConnectionToolSkipReporter;
}

/** Mounted foreign tools together with a handle that stops any local MCP child processes. */
export interface MountedConnections {
  readonly tools: readonly RuntimeToolDefinition[];
  /**
   * Stop every local stdio MCP process spawned by these connections and their process groups.
   * Idempotent; safe to call when only HTTP or OpenAPI connections were mounted.
   */
  close(): Promise<void>;
}
