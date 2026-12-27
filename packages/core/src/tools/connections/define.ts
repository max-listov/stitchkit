import { assertNoLegacyTransports } from '../internal/expose';
import { connectionMaxResponseBytes, connectionTimeoutMs } from './limits';
import { assertMcpStdioTransport, isMcpStdioTransport } from './mcp-stdio-process';
import { resolveMcpLimits } from './operation-limits';
import { assertConnectionUrl } from './ssrf';
import type {
  McpClientConnection,
  McpClientConnectionConfig,
  McpStdioClientConnectionConfig,
  OpenApiConnection,
  OpenApiConnectionConfig,
} from './types';

function isStdioConfig(
  config: McpClientConnectionConfig,
): config is McpStdioClientConnectionConfig {
  return isMcpStdioTransport(config.transport);
}

/** Define one external MCP server connection (HTTP or local stdio). */
export function defineMcpClientConnection(
  config: McpClientConnectionConfig,
): McpClientConnection {
  const name = config.name;
  assertNoLegacyTransports(config, `defineMcpClientConnection("${name}")`);
  if (!name.trim()) throw new Error('MCP connection requires a name');
  if (isStdioConfig(config)) {
    if (config.token !== undefined) {
      throw new TypeError(
        `MCP stdio connection "${name}" does not accept HTTP option "token"`,
      );
    }
    if (config.allowHosts !== undefined) {
      throw new TypeError(
        `MCP stdio connection "${name}" does not accept HTTP option "allowHosts"`,
      );
    }
    if (config.catalog !== undefined) {
      throw new TypeError(
        `MCP stdio connection "${name}" does not accept HTTP option "catalog"`,
      );
    }
    assertMcpStdioTransport(config.transport, name);
    resolveMcpLimits(config);
    return { ...config, kind: 'mcp' };
  }
  assertConnectionUrl(config.transport.url, name);
  resolveMcpLimits(config);
  return { ...config, kind: 'mcp' };
}

/** Define one external OpenAPI connection. */
export function defineOpenApiConnection(
  config: OpenApiConnectionConfig,
): OpenApiConnection {
  assertNoLegacyTransports(config, `defineOpenApiConnection("${config.name}")`);
  if (!config.name.trim()) throw new Error('OpenAPI connection requires a name');
  if (config.baseUrl) assertConnectionUrl(config.baseUrl, config.name);
  if (typeof config.spec === 'string') {
    const text = config.spec.trim();
    if (!text.startsWith('{')) assertConnectionUrl(text, config.name);
  }
  connectionTimeoutMs(config.timeoutMs);
  connectionMaxResponseBytes(config.maxResponseBytes);
  return { ...config, kind: 'openapi' };
}
