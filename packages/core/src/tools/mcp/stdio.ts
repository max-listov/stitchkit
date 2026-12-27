import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { assertErrorCodeMapping } from '../../contract/error-mapping';
import { resolveToolAccess } from '../access';
import type { McpLegacyPolicy } from './handler';
import { buildMcpServer, type McpServerBuildConfig } from './mount';
import type { McpSurfaceRegistry } from './prepare';

/**
 * Auth part of a stdio MCP config: one identity for the single connection, and an optional
 * legacy policy.
 */
export interface StdioAuthConfig<TAuth> {
  /** Identity for the single stdio connection. */
  auth: TAuth | Promise<TAuth>;
  /** Serve a legacy opening handshake or require the modern protocol. Default: `serve`. */
  legacy?: McpLegacyPolicy;
}

/**
 * Full config for `createStdioMcpServer`: the shared surface config plus the stdio identity.
 */
export type StdioMcpServerConfig<
  TAuth,
  TSurfaces extends McpSurfaceRegistry = McpSurfaceRegistry,
> = McpServerBuildConfig<TAuth, TSurfaces> & StdioAuthConfig<TAuth>;

/** Framework-owned lifecycle handle for one stdio MCP connection. */
export interface McpStdioHandle {
  close(): Promise<void>;
  /**
   * Resolves once the connection has closed, whoever closed it: `close()`, a failed output, or
   * the client ending its side, which is how an MCP client stops a stdio server.
   */
  readonly closed: Promise<void>;
}

/** The official transport, which also says when it has closed. */
class ObservedStdioTransport extends StdioServerTransport {
  private readonly ended = Promise.withResolvers<void>();
  readonly closed = this.ended.promise;

  override async close(): Promise<void> {
    try {
      await super.close();
    } finally {
      this.ended.resolve();
    }
  }
}

/**
 * Serve one dual-era MCP connection over process stdio. The official SDK owns
 * opening-era negotiation and transport shutdown; StitchKit owns the surface.
 */
export async function createStdioMcpServer<TAuth>(
  config: StdioMcpServerConfig<TAuth>,
): Promise<McpStdioHandle> {
  resolveToolAccess('createStdioMcpServer', config);
  assertErrorCodeMapping('createStdioMcpServer', config.errors);
  const auth = await config.auth;
  const transport = new ObservedStdioTransport();
  const served = serveStdio(() => buildMcpServer(config, auth), {
    legacy: config.legacy ?? 'serve',
    maxSubscriptions: 0,
    transport,
  });
  return { close: () => served.close(), closed: transport.closed };
}
