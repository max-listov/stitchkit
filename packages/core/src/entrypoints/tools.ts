// The durability ENGINE, not only the port. It is self-contained — its runtime
// closure is itself and zod, the ledger it needs is two methods, and it holds
// no agent store, no run protocol and no model — so it meets every condition
// ADR 0142 sets for a primitive that leaves `agent-runtime`. An application
// that mounts tools and drives its own loop supplies the two methods over the
// database it already has and gets replay, absolute deadlines, park/deliver
// and decode refusal, instead of writing them beside its tools. → ADR 0187.

export {
  type AgentInputAnswer,
  type AgentInputOption,
  type AgentInputQuestion,
  type AgentToolInputPrompt,
  AgentToolInputPromptSchema,
} from '../agent-parts/input';
export type { AgentToolModelOutput } from '../agent-parts/model';
export {
  createLocalStepDurability,
  type EffectHandlers,
  type EffectOutcome,
  type EffectRunOptions,
  EffectUnresolvedError,
  type LocalStepDurability,
  type LocalStepDurabilityOptions,
  type StepDurabilityLedger,
} from '../durability/engine';
export type {
  AgentStoreEventEnvelope,
  AgentStoreEventPage,
  AppendAgentStoreEvent,
  ReadAgentStoreEvents,
} from '../durability/events';
export type {
  ManagedFileBoundary,
  ManagedFileReadOptions,
  ManagedFileSource,
  ManagedFileWriteOptions,
} from '../files/boundary';
export {
  type CimdCacheEvent,
  type CimdCachePolicy,
  type CimdClientMetadata,
  type CimdClientMetadataFetcher,
  type CimdFetchPolicy,
  type CimdFetchResponse,
  createSecureClientMetadataFetcher,
} from '../server/oauth/cimd';
export {
  oauthProtectedResourceRoute,
  PROTECTED_RESOURCE_PATH,
  type ProtectedResourceConfig,
  protectedResourceMetadataUrl,
  wwwAuthenticateHeader,
} from '../server/oauth/metadata';
export {
  type ApplicationType,
  type AuthCodeData,
  type AuthRequest,
  type ClientMetadata,
  mountOAuthProvider,
  type OAuthClientRegistrationConfig,
  type OAuthProviderConfig,
  type RefreshData,
  type RegisteredClient,
} from '../server/oauth/provider';
export type { OperationIdentity } from '../server/types';
export type { ToolAccess, ToolGate, ToolOpenReason } from '../tools/access';
export { AgentToolError, isAgentToolError } from '../tools/agent-tool-error';
export {
  type AgentContext,
  type AgentMountConfig,
  type AgentTool,
  type AgentToolCall,
  type AgentToolInputAvailableOptions,
  type AgentToolParseResult,
  type AgentToolSet,
  type AgentToolToModelOutputOptions,
  mountAgentTools,
} from '../tools/agent-tools';
export {
  type DefineAgentToolConfig,
  defineAgentTool,
} from '../tools/define-agent-tool';
export type {
  DurableJsonValue,
  ToolDurability,
  ToolDurabilityFactory,
} from '../tools/durability-port';
export type { ToolExecutionControlReason, ToolOperation } from '../tools/execute';
export { isToolExecutionControlError, ToolExecutionControlError } from '../tools/execute';
export type {
  AfterToolCallOptions,
  BeforeToolCallOptions,
  ErrorHintFn,
  ToolCallContext,
  ToolCallHooks,
  ToolErrorOptions,
  ToolLifecycle,
} from '../tools/execute-hooks';
export type { ToolResult } from '../tools/execute-result';
export type {
  SurfaceRuntimeToolDefinition,
  ToolSurfaceProjection,
} from '../tools/internal/surface-projector';
export {
  createToolInvoker,
  type ToolInvocationOptions,
  type ToolInvoker,
  type ToolInvokerConfig,
} from '../tools/invoker';
export { composeToolLifecycle } from '../tools/lifecycle';
export {
  listContractToolNames,
  listToolNames,
  type ToolNameEntry,
} from '../tools/list-names';
export {
  buildToolManifest,
  describeToolCatalog,
  type ToolCatalogConfig,
  type ToolCatalogEntry,
  type ToolManifestConfig,
  type ToolManifestEntry,
} from '../tools/manifest';
export {
  type CollectToolsConfig,
  collectTools,
  type MountableTool,
  type ToolExtend,
} from '../tools/mount';
export type {
  ManagedNativeToolConfig,
  NativeToolIdentity,
} from '../tools/native-definition';
export { bindContractAsyncOperation } from '../tools/operations/async-operation-binding';
export type {
  AdaptedContractAsyncOperationConfig,
  AdaptedContractAsyncOperationFollowKey,
  AdaptedContractAsyncOperationStartKey,
  AdaptedContractAsyncOperationWaitKey,
  BoundAdaptedContractAsyncOperation,
  ContractAsyncOperationConfig,
  ContractAsyncOperationFollowKey,
  ContractAsyncOperationInputAdapters,
  ContractAsyncOperationStartKey,
  ContractAsyncOperationWaitKey,
} from '../tools/operations/async-operation-binding-types';
export { defineAsyncOperationContract } from '../tools/operations/async-operation-canonical';
export type {
  AsyncOperationContractConfig,
  AsyncOperationContractWithStartOutputConfig,
  DefinedAsyncOperationContract,
} from '../tools/operations/async-operation-canonical-types';
export type { ContractAsyncOperationKeys } from '../tools/operations/async-operation-id';
export { defineAsyncOperation } from '../tools/operations/async-operation-runtime';
export type {
  AsyncOperationCancelCapability,
  AsyncOperationFollowDefinition,
  AsyncOperationIdentity,
  AsyncOperationOutputCapability,
  AsyncOperationStartDefinition,
  RuntimeAsyncOperation,
  RuntimeAsyncOperationConfig,
} from '../tools/operations/async-operation-runtime-types';
export {
  type DefineWaitToolConfig,
  defineWaitTool,
  type ManagedWaitRender,
} from '../tools/operations/define-wait-tool';
export { mountWait, type WaitToolConfig } from '../tools/operations/mount-wait';
export {
  type AgentToolRegistry,
  type AgentToolRegistryBuilder,
  type AgentToolRegistryInput,
  defineToolRegistry,
} from '../tools/registry';
export {
  createRuntimeToolFactory,
  defineRuntimeTool,
  type RuntimeMcpInput,
  type RuntimeMcpPresentation,
  type RuntimeToolDefinition,
  type RuntimeToolDefinitionBase,
  type RuntimeToolDefinitionWithOutput,
  type RuntimeToolDefinitionWithoutOutput,
  type RuntimeToolFactory,
  type RuntimeToolFactoryConfig,
  type RuntimeToolFactoryDefinitionWithOutput,
  type RuntimeToolFactoryDefinitionWithoutOutput,
  type RuntimeToolFactoryHandlerContext,
  type RuntimeToolFactoryIdentityFields,
  type RuntimeToolHandlerContext,
  type RuntimeToolIdentity,
  type RuntimeToolOutput,
  type RuntimeToolPresenters,
} from '../tools/runtime-tool';
export {
  flattenToolJsonSchema,
  type ToolPresentationSchema,
} from '../tools/schema/flatten';
export {
  findNonPortableFormats,
  type NonPortableFormat,
  PORTABLE_JSON_SCHEMA_FORMATS,
} from '../tools/schema/portable-formats';
export {
  findUntypedProperties,
  type UntypedProperty,
} from '../tools/schema/untyped-properties';
export {
  createToolLogger,
  type ToolCallRecord,
  type ToolLoggerConfig,
} from '../tools/tool-logger';
export {
  type DefineDownloadToolConfig,
  defineDownloadTool,
} from '../tools/transfer/define-download-tool';
export {
  type DefineUploadToolConfig,
  defineUploadTool,
  UploadToolInputSchema,
} from '../tools/transfer/define-upload-tool';
export {
  type DefineViewFileToolConfig,
  defineViewFileTool,
} from '../tools/transfer/define-view-file-tool';
export { type DownloadToolConfig, mountDownload } from '../tools/transfer/mount-download';
export { mountUpload, type UploadToolConfig } from '../tools/transfer/mount-upload';
export {
  mountViewFile,
  resolveMedia,
  type ViewFileOptions,
} from '../tools/transfer/view-file';
export { MCP_FILE_NAME_META_KEY } from '../tools/transfer/view-file-contract';
export {
  summarizeTransports,
  type TransportCounts,
  type TransportSummary,
} from '../tools/transports';
export * from './tools/contract';
