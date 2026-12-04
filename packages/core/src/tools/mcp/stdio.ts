import { serveStdio } from '@modelcontextprotocol/server/stdio';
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
  return serveStdio(() => buildMcpServer(config, auth), {
    legacy: config.legacy ?? 'serve',
    maxSubscriptions: 0,
  });
}
