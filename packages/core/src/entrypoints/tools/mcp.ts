export type { McpServer } from '@modelcontextprotocol/server';
export { MCP_SHOWN_META_KEY } from '../../contract/tool-shown';
export type { ToolSurfaceProjection } from '../../tools/internal/surface-projector';
export {
  EXT_APPS_BUNDLE_PLACEHOLDER,
  inlineMcpAppBundle,
  type McpAppCsp,
  type McpAppResourceMeta,
  type McpResourceDef,
  RESOURCE_MIME_TYPE,
} from '../../tools/mcp/app';
export {
  MCP_CATALOG_META_KEY,
  type McpCatalogStamp,
  mcpCatalogMeta,
  readMcpCatalogStamp,
} from '../../tools/mcp/catalog-stamp';
export {
  createMcpHandler,
  createMcpHttpRoute,
  type McpHandlerConfig,
  type McpHttpConfig,
  type McpHttpHandler,
  type McpHttpSecurityConfig,
  type McpHttpSessionConfig,
  type McpLegacyPolicy,
} from '../../tools/mcp/handler';
export type { McpLazyDiscoveryConfig } from '../../tools/mcp/lazy-discovery';
export {
  buildMcpServer,
  type DirectMcpSurfaceConfig,
  type FiniteMcpSurfaceConfig,
  type McpMountConfig,
  type McpServerBuildConfig,
  type McpServerSharedConfig,
  mountMcp,
  mountMcpResource,
  validateMcpSchemas,
} from '../../tools/mcp/mount';
export type {
  IncompatibleSchemaPolicy,
  McpSchemaValidationConfig,
  McpSurfaceDefinition,
  McpSurfaceRegistry,
  ValidateMcpSchemasConfig,
} from '../../tools/mcp/prepare';
export {
  createStdioMcpServer,
  type McpStdioHandle,
  type StdioAuthConfig,
  type StdioMcpServerConfig,
} from '../../tools/mcp/stdio';
export {
  bindStdioProcessSignals,
  type StdioCloseReason,
  type StdioCloseTarget,
  type StdioProcessSignalsBinding,
  type StdioProcessSignalsErrorPhase,
  type StdioProcessSignalsOptions,
} from '../../tools/mcp/stdio-signals';
export type {
  RuntimeToolDefinition,
  RuntimeToolDefinitionWithOutput,
  RuntimeToolDefinitionWithoutOutput,
} from '../../tools/runtime-tool-declaration';
export type {
  RuntimeMcpPresentation,
  RuntimeMcpToolPresenters,
} from '../../tools/runtime-tool-mcp';
