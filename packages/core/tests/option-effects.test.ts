/**
 * Guard: a declared option has to be load-bearing.
 *
 * Six shipped defects share one shape — an option is accepted, typed and
 * documented, and on some path simply not honoured. `transports:
 * ['websocket']` did not refuse polling; a route group's `onError` was never
 * dispatched; `managedServerResource` never started the server it was handed a
 * thunk for; `bindProcessSignals` substituted schema defaults over the
 * application's declared budget. Every one of them typechecked.
 *
 * Types cannot catch this class by construction: a type proves an option can be
 * PASSED and says nothing about whether passing it changes anything. So the
 * check is coverage, mechanically enumerated from the real types the way
 * `reference-coverage.test.ts` enumerates exports.
 *
 * What it proves is deliberately narrow: that a NAMED test claims this option.
 * Not that the test is good — the same contract `reference-coverage` has, and
 * still the whole distance between six silent defects and a red gate.
 *
 * The covered surfaces are chosen by failure mode, not by importance. A wrong
 * `port` fails loudly on the first request; an unenforced allowlist, a
 * never-dispatched hook and an unapplied grace period all look exactly like
 * success.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from '@typescript/typescript6';
import { z } from 'zod';
import {
  checkOptionReferencesInSource,
  indexSuiteTests,
  testReferencesOption,
} from './support/option-effect-ast';

const SRC = `${import.meta.dir}/../src`;
const TESTS = import.meta.dir;
const REGISTRY = `${TESTS}/fixtures/option-effects.json`;

/** Where each covered configuration type is exported from. */
const COVERED: Record<string, string> = {
  SwiftSDKOptions: 'entrypoints/server.ts',
  SwiftSDKService: 'entrypoints/server.ts',
  SnapshotDefinition: 'entrypoints/realtime.ts',
  CacheOptions: 'entrypoints/server.ts',
  CacheLoadOptions: 'entrypoints/server.ts',
  CachePolicy: 'entrypoints/http.ts',
  LoggingConfig: 'entrypoints/server.ts',
  AgentCodingSearchLimits: 'agent-runtime/coding/coding-search-limits.ts',
  AgentCodingWriteHooks: 'entrypoints/agent-runtime/coding-tools.ts',
  AgentFileCheckpointsConfig: 'entrypoints/agent-runtime/coding-tools.ts',
  AgentFileCheckpointLimits: 'entrypoints/agent-runtime/coding-tools.ts',
  AgentTypeScriptDiagnosticsConfig: 'entrypoints/agent-runtime/coding-tools.ts',
  ContractFactoryConfig: 'entrypoints/contract.ts',
  ContractFactoryToolExposure: 'entrypoints/contract.ts',
  ResolveAttributionInput: 'entrypoints/tracking.ts',
  ResolveTrackedClickOptions: 'entrypoints/tracking.ts',
  SessionCredentialsConfig: 'entrypoints/index.ts',
  SessionRefreshAhead: 'entrypoints/index.ts',
  ClientRequestOptions: 'entrypoints/contract.ts',
  ChunkedUploadConfig: 'entrypoints/index.ts',
  ChunkSpoolConfig: 'entrypoints/files.ts',
  AgentStepBarriers: 'entrypoints/agent-runtime.ts',
  OpenRouterProviderAccess: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterSnapshotOptions: 'entrypoints/agent-runtime/openrouter.ts',
  AiGatewayConfig: 'entrypoints/ai.ts',
  AiTaskRouterConfig: 'entrypoints/ai.ts',
  OpenRouterAiProviderOptions: 'entrypoints/ai/openrouter.ts',
  AgentModelDriverAiProviderOptions: 'entrypoints/agent-runtime.ts',
  LookupServerCountryOptions: 'entrypoints/geo.ts',
  DetectMachineCountryOptions: 'entrypoints/geo.ts',
  SpendGatewayConfig: 'entrypoints/spend.ts',
  SpooledSpendStoreConfig: 'entrypoints/spend.ts',
  ReconcilePendingSpendOptions: 'entrypoints/spend.ts',
  MarkSpendDiscardedOptions: 'entrypoints/spend.ts',
  DeepgramSpendReconcilerOptions: 'entrypoints/spend.ts',
  AgentStoreConformanceCapabilities: 'entrypoints/agent-runtime/testing.ts',
  BootstrapPackageProcessProbeOptions: 'entrypoints/testing.ts',
  RegularFileReadOptions: 'entrypoints/files.ts',
  RegularFileAsyncReadOptions: 'entrypoints/files.ts',
  PolledJsonOptions: 'entrypoints/files.ts',
  WaitForDirectoryOptions: 'entrypoints/files.ts',
  ChangeSubscriptionConfig: 'entrypoints/application.ts',
  NotificationDeliveryConfig: 'entrypoints/application.ts',
  CacheBridgeConfig: 'entrypoints/react.ts',
  ModelInvocationConfig: 'entrypoints/agent-runtime.ts',
  StaticRouteOptions: 'entrypoints/server.ts',
  ClientIpOptions: 'entrypoints/server.ts',
  VerifyJwtOptions: 'entrypoints/server.ts',
  ShutdownOptions: 'entrypoints/server.ts',
  ProcessSignalsOptions: 'entrypoints/server.ts',
  SocketIOServerConfig: 'entrypoints/server.ts',
  RouteGroup: 'entrypoints/server.ts',
  LifecycleHooks: 'entrypoints/server.ts',
  TrustFenceConfig: 'entrypoints/server.ts',
  CapabilityWriteRule: 'entrypoints/server.ts',
  ProxyOriginConfig: 'entrypoints/server.ts',
  EventBusOptions: 'entrypoints/server.ts',
  ManagedServerResourceConfig: 'entrypoints/application.ts',
  DiagnosticJournalConfig: 'entrypoints/application.ts',
  DiagnosticJournalReaderConfig: 'entrypoints/application/diagnostic-journal.ts',
  CreditAcquireWaitOptions: 'entrypoints/application.ts',
  RevisionSignalConfig: 'entrypoints/application.ts',
  RevisionSignalWaitOptions: 'entrypoints/application.ts',
  BoundedAdmissionPerKeyLimits: 'entrypoints/application.ts',
  KeyspaceResourceConfig: 'entrypoints/application.ts',
  SqliteKeyspaceBackendConfig: 'entrypoints/application.ts',
  WatchHubConfig: 'entrypoints/application.ts',
  DirectoryInboxConfig: 'entrypoints/application.ts',
  CliPublicationOptions: 'entrypoints/cli/publish.ts',
  CliShippingVersionOptions: 'entrypoints/cli/publish.ts',
  CliShippingInputsChangedOptions: 'entrypoints/cli/publish.ts',
  CleanCliSourceOptions: 'entrypoints/cli/publish.ts',
  CliDistributionRoutesOptions: 'entrypoints/cli/publish.ts',
  CliDistributionDeltasOptions: 'entrypoints/cli/publish.ts',
  CliInvocationScanOptions: 'entrypoints/cli.ts',
  CliProfileStoreConfig: 'entrypoints/cli.ts',
  CliUpdateApplyConfig: 'entrypoints/cli.ts',
  CliUpdateDeltaConfig: 'entrypoints/cli.ts',
  McpClientConnectionConfig: 'entrypoints/tools/connections.ts',
  McpHttpConnectionTransport: 'entrypoints/tools/connections.ts',
  McpStdioConnectionTransport: 'entrypoints/tools/connections.ts',
  McpConnectionLimits: 'entrypoints/tools/connections.ts',
  ConnectionOperationLimits: 'entrypoints/tools/connections.ts',
  NormalizeErrorOptions: 'contract/normalize.ts',
  ResumableIteratorConfig: 'entrypoints/index.ts',
  EventTopicDeclaration: 'entrypoints/live.ts',
  WatchClientConfig: 'entrypoints/live.ts',
  VerifyTelegramInitDataOptions: 'entrypoints/telegram.ts',
  TelegramBotApiCall: 'entrypoints/telegram.ts',
  CreateTelegramForumTopicInput: 'entrypoints/telegram.ts',
  EditTelegramForumTopicInput: 'entrypoints/telegram.ts',
  EnsureTelegramForumTopicInput: 'entrypoints/telegram.ts',
  GetTelegramForumTopicIconStickersInput: 'entrypoints/telegram.ts',
  TelegramApiRouteConfig: 'entrypoints/telegram.ts',
  DownloadTelegramBotFileOptions: 'entrypoints/telegram.ts',
  ProbeTelegramVideoOptions: 'entrypoints/telegram.ts',
  PrepareTelegramVideoOptions: 'entrypoints/telegram.ts',
  PrepareTelegramVoiceOptions: 'entrypoints/telegram.ts',
  TelegramMediaGroupBatchOptions: 'entrypoints/telegram.ts',
  SendTelegramMediaGroupsInput: 'entrypoints/telegram.ts',
  TelegramSendLedgerConfig: 'entrypoints/telegram.ts',
  SqliteTelegramSendLedgerStoreConfig: 'entrypoints/telegram.ts',
  TelegramBroadcastConfig: 'entrypoints/telegram.ts',
  TelegramOutboundBudgetConfig: 'entrypoints/telegram.ts',
  PerformanceCollectorConfig: 'entrypoints/tracking/performance.ts',
  TelegramOperatorChannelConfig: 'entrypoints/telegram.ts',
  TelegramLocalFilesConfig: 'entrypoints/telegram.ts',
  TelegramAnswerConfig: 'entrypoints/telegram.ts',
  TelegramAnswerShowOptions: 'entrypoints/telegram.ts',
  ReadTelegramVoiceWaveformOptions: 'entrypoints/telegram.ts',
  TelegramOperatorDedupe: 'entrypoints/telegram.ts',
  ClaimTelegramWebhookConfig: 'entrypoints/telegram.ts',
  TelegramUpdateAttemptIntakeConfig: 'entrypoints/telegram.ts',
  TelegramUpdateIntakeConfig: 'entrypoints/telegram.ts',
  SqliteTelegramUpdateStoreConfig: 'entrypoints/telegram.ts',
  PostgresTelegramUpdateStoreConfig: 'entrypoints/telegram.ts',
  TelegramHtmlTruncateOptions: 'entrypoints/telegram/html.ts',
  TelegramPlainTextSplitOptions: 'entrypoints/telegram/html.ts',
  TelegramWidgetCallOptions: 'entrypoints/telegram/grammy.ts',
  GrammyBotResourcesConfig: 'entrypoints/application/grammy.ts',
  TelegramScreensConfig: 'entrypoints/telegram/screens.ts',
  OpenOptions: 'entrypoints/telegram/screens.ts',
  ScreenInputOptions: 'entrypoints/telegram/screens.ts',
  NoticeOptions: 'entrypoints/telegram/screens.ts',
  ScreenOptions: 'entrypoints/telegram/screens.ts',
  ScopeOptions: 'entrypoints/telegram/screens.ts',
  TestChatOptions: 'entrypoints/telegram/screens.ts',
  JsonLoggerOptions: 'entrypoints/observability.ts',
  SecretValuesOptions: 'entrypoints/observability.ts',
  ApiErrorRetryConfig: 'entrypoints/react.ts',
  QueryClientFactoryConfig: 'entrypoints/react.ts',
  KeyLayerOptions: 'entrypoints/react/keyboard.ts',
  EscapeLayerOptions: 'entrypoints/react/keyboard.ts',
  NavZoneOptions: 'entrypoints/react/keyboard.ts',
  FocusZoneOptions: 'entrypoints/react/keyboard.ts',
  EndpointToolView: 'entrypoints/contract.ts',
  EndpointToolOptions: 'entrypoints/contract.ts',
  ToolInputProjection: 'tools/internal/surface-projector.ts',
  ExclusiveLockOptions: 'entrypoints/files.ts',
  WriteFileAtomicOptions: 'entrypoints/files.ts',
  WriteFileAtomicOwner: 'entrypoints/files.ts',
  UnixSocketBinding: 'entrypoints/files.ts',
  SweepAtomicStagingOptions: 'entrypoints/files.ts',
  ManagedFileReadOptions: 'entrypoints/files.ts',
  CanonicalJsonOptions: 'entrypoints/primitives.ts',
  NativeCommandOptions: 'entrypoints/process.ts',
  ManagedSubprocessResourceConfig: 'entrypoints/process.ts',
  ManagedSubprocessCommandSpec: 'entrypoints/process.ts',
  ManagedSubprocessReadinessConfig: 'entrypoints/process.ts',
  ManagedSubprocessCrashLoopPolicy: 'entrypoints/process.ts',
  ManagedSubprocessStopPolicy: 'entrypoints/process.ts',
  ManagedSubprocessActivityConfig: 'entrypoints/process.ts',
  OperationProcessesConfig: 'entrypoints/process.ts',
  OperationProcessIo: 'entrypoints/process.ts',
  ClientArtifactOptions: 'entrypoints/files/packaging.ts',
  ClientPackageOptions: 'entrypoints/files/packaging.ts',
  NativePackagingOptions: 'entrypoints/files/packaging.ts',
  EffectRunOptions: 'entrypoints/tools.ts',
  AgentControllerConfig: 'entrypoints/agent-runtime/browser.ts',
  AgentHarnessRealtimeConfig: 'entrypoints/agent-runtime/realtime.ts',
  AgentInstructionsConfig: 'entrypoints/agent-runtime/harness.ts',
  AgentInstructionSource: 'entrypoints/agent-runtime/harness.ts',
  AgentInstructionLimits: 'entrypoints/agent-runtime/harness.ts',
  AgentInstructionSystemMessagesOptions: 'entrypoints/agent-runtime/harness.ts',
  HeadlessAgentInstructionsConfig: 'entrypoints/agent-runtime/harness.ts',
  BranchAgentConversationInput: 'entrypoints/agent-runtime.ts',
  AgentChildManagerConfig: 'entrypoints/agent-runtime.ts',
  DeferredAgentToolCommonConfig: 'entrypoints/agent-runtime.ts',
  AgentScheduleServiceConfig: 'entrypoints/agent-runtime.ts',
  AgentChildToolsConfig: 'entrypoints/agent-runtime.ts',
  AgentScheduleToolsConfig: 'entrypoints/agent-runtime.ts',
  AgentStateToolsConfig: 'entrypoints/agent-runtime.ts',
  AgentEventSearchToolsConfig: 'entrypoints/agent-runtime.ts',
  LocalHostGuardConfig: 'entrypoints/server.ts',
  ClientConfig: 'entrypoints/index.ts',
  SyncSessionPorts: 'entrypoints/sync.ts',
  OutboxPolicy: 'entrypoints/sync.ts',
  OverlaySpec: 'entrypoints/sync.ts',
  SyncResultReading: 'entrypoints/sync.ts',
  OutboxPage: 'entrypoints/sync.ts',
  SyncPushLimits: 'entrypoints/sync.ts',
  MemorySyncStoreConfig: 'entrypoints/sync/postgres.ts',
  PostgresSyncStoreConfig: 'entrypoints/sync/postgres.ts',
  PostgresAgentRuntimeStoreConfig: 'entrypoints/agent-runtime/postgres.ts',
  AgentStoreTransactionRunnerConfig: 'entrypoints/agent-runtime.ts',
  AgentTableStorePort: 'entrypoints/agent-runtime.ts',
  AgentTableHistoryPort: 'entrypoints/agent-runtime.ts',
  PostgresAgentEventSearchConfig: 'entrypoints/agent-runtime.ts',
  ClaudeCliDriverConfig: 'entrypoints/agent-executor/claude.ts',
  CodexDriverConfig: 'entrypoints/agent-executor/codex.ts',
  CodexSharedServerOpenInput: 'entrypoints/agent-executor/codex.ts',
  ClaudeSdkDriverConfig: 'entrypoints/agent-executor/claude-sdk.ts',
  AcpDriverConfig: 'entrypoints/agent-executor/acp.ts',
  SqliteMigrationRun: 'entrypoints/application.ts',
  SignLinkOptions: 'entrypoints/server.ts',
  VerifySignedLinkOptions: 'entrypoints/server.ts',
  BridgeHostConfig: 'entrypoints/handler.ts',
  BridgeFetchOptions: 'entrypoints/http.ts',
  RepeatLimitOptions: 'entrypoints/observability.ts',
  GeoIpResolverOptions: 'entrypoints/geo.ts',
  MaxMindGeoIpLoaderOptions: 'entrypoints/geo.ts',
  MaxMindGeoIpPaths: 'entrypoints/geo.ts',
  ProductInstallerOptions: 'entrypoints/products/install.ts',
  ProductStatusOptions: 'entrypoints/products/install.ts',
  ProductPlanOptions: 'entrypoints/products/install.ts',
  ProductApplyOptions: 'entrypoints/products/install.ts',
  LocalProductMachineOptions: 'entrypoints/products/install.ts',
  ProductUpdatesOptions: 'entrypoints/products/install.ts',
  ServiceSearchPathOptions: 'entrypoints/process.ts',
  TestMacOptions: 'entrypoints/testing/macos.ts',
  LocalClientStoreConfig: 'entrypoints/local-service.ts',
  LocalAccessStoreConfig: 'entrypoints/local-service.ts',
  AccessConfig: 'entrypoints/local-service/contract.ts',
  LocalServiceConfig: 'entrypoints/local-service.ts',
  SendCommandOptions: 'entrypoints/local-service.ts',
  ServiceLogOptions: 'entrypoints/local-service.ts',
  WakeOptions: 'entrypoints/local-service.ts',
  ConfirmInTerminalOptions: 'entrypoints/cli.ts',
  SettingsCommandOptions: 'entrypoints/cli.ts',
  ShownCommandOptions: 'entrypoints/cli.ts',
  StatusCommandOptions: 'entrypoints/cli.ts',
  ProgramCommandsOptions: 'entrypoints/cli.ts',
  UninstallCommandOptions: 'entrypoints/cli.ts',
  ProfileServersConfig: 'entrypoints/cli.ts',
  ProgramPlace: 'entrypoints/products/install.ts',
  ProgramFoldersOptions: 'entrypoints/program.ts',
  DefineSettingsOptions: 'entrypoints/program.ts',
  SettingDefinition: 'entrypoints/program.ts',
  MoveProgramFoldersOptions: 'entrypoints/program.ts',
  OperationCoverageConfig: 'entrypoints/testing.ts',
  BuildSwiftProgramOptions: 'entrypoints/service-host/macos.ts',
  LiveFeedConfig: 'entrypoints/live.ts',
  FollowLiveFeedConfig: 'entrypoints/live.ts',
  LiveFeedStreamOptions: 'entrypoints/live.ts',
  SpokenCommandConfig: 'entrypoints/spoken-commands.ts',
  SpokenDependentSlotConfig: 'entrypoints/spoken-commands.ts',
  SpokenCommandsConfig: 'entrypoints/spoken-commands.ts',
  ProgramHostConfig: 'entrypoints/program-host.ts',
  CommandReceiptsConfig: 'entrypoints/local-service.ts',
  CommandCall: 'entrypoints/local-service.ts',
  ActivityJournalConfig: 'entrypoints/local-service.ts',
  ActivityQuery: 'entrypoints/local-service.ts',
  BuildMacosAppOptions: 'entrypoints/service-host/macos.ts',
  MacosSwiftProgram: 'entrypoints/service-host/macos.ts',
  InstallMacosAppOptions: 'entrypoints/service-host/macos.ts',
  RunMacosAppLiveOptions: 'entrypoints/service-host/macos.ts',
  VerifyPeerAppOptions: 'entrypoints/service-host/macos.ts',
  MacosServiceOptions: 'entrypoints/service-host/macos.ts',
  MacosServiceSchedule: 'entrypoints/service-host/macos.ts',
  MacosScheduledServiceOptions: 'entrypoints/service-host/macos.ts',
  ServiceProcesses: 'entrypoints/service-host.ts',
  BuildBunProgramOptions: 'entrypoints/service-host.ts',
  InstallProgramOptions: 'entrypoints/service-host.ts',
  SystemdServiceOptions: 'entrypoints/service-host.ts',
  ProductPauseOptions: 'entrypoints/service-host.ts',
  MacosAppPausePartOptions: 'entrypoints/service-host/macos.ts',
  MacosWindowAsksOptions: 'entrypoints/service-host/macos.ts',
  AskMacosWindowOptions: 'entrypoints/service-host/macos.ts',
  MacosWindowOptions: 'entrypoints/service-host/macos/contract.ts',
  MacosOwnerAsksOptions: 'entrypoints/service-host/macos.ts',
  MapConcurrentlyOptions: 'entrypoints/primitives.ts',
  CausesOptions: 'entrypoints/primitives.ts',
  InstallMacosProgramOptions: 'entrypoints/service-host/macos.ts',
  NotarizeMacosAppOptions: 'entrypoints/service-host/macos.ts',
  LoopbackConnection: 'entrypoints/server.ts',
  VerifyArtifactOptions: 'entrypoints/service-host.ts',
  SignManifestOptions: 'entrypoints/service-host.ts',
  VerifyManifestSignatureOptions: 'entrypoints/service-host.ts',
  ActivateVersionedArtifactOptions: 'entrypoints/service-host.ts',
  RollbackVersionedArtifactOptions: 'entrypoints/service-host.ts',
  SystemdServiceUnitConfig: 'entrypoints/service-host.ts',
  SystemdTimerUnitConfig: 'entrypoints/service-host.ts',
  CheckSystemdTimerPairOptions: 'entrypoints/service-host.ts',
  InstallSystemdTimerPairOptions: 'entrypoints/service-host.ts',
  CheckSystemdUnitOptions: 'entrypoints/service-host.ts',
  ApplySystemdUnitOptions: 'entrypoints/service-host.ts',
  UnixClientTransportConfig: 'entrypoints/unix-client.ts',
  UnixClientRequestOptions: 'entrypoints/unix-client.ts',
  PurgeInvocationPayloadsInput: 'entrypoints/agent-runtime.ts',
  LaunchdPlistConfig: 'entrypoints/service-host.ts',
  ReloadLaunchdJobOptions: 'entrypoints/service-host.ts',
  VerifySupervisedProcessOptions: 'entrypoints/service-host.ts',
  ConfigReloaderOptions: 'entrypoints/service-host.ts',
  JsonConfigSourceOptions: 'entrypoints/service-host.ts',
  WatchFileOptions: 'entrypoints/files.ts',
  OpenWatchOptions: 'entrypoints/files.ts',
  OnMissedOptions: 'entrypoints/files.ts',
  WatchingOptions: 'entrypoints/files.ts',
  SentenceCutterOptions: 'entrypoints/voice.ts',
  SentenceCutterClauseAfter: 'entrypoints/voice.ts',
  ConfigReloaderShutdownOptions: 'entrypoints/service-host.ts',
  EventLoopDelayMonitorOptions: 'entrypoints/observability.ts',
  VerifySignedBundleOptions: 'entrypoints/service-host/macos.ts',
  MacosLauncherConfig: 'entrypoints/service-host/macos.ts',
  GenerateAppIconIcnsOptions: 'entrypoints/service-host/macos.ts',
  EnsureSignedBundleOptions: 'entrypoints/service-host/macos.ts',
  ResolveMacosBundleStagingRootOptions: 'entrypoints/service-host/macos.ts',
  ReplaceAppBundleOptions: 'entrypoints/service-host/macos.ts',
  ForgetStaleRegistrationsOptions: 'entrypoints/service-host/macos.ts',
  ForgetBuildTreeOptions: 'entrypoints/service-host/macos.ts',
  InspectResponsibleProcessOptions: 'entrypoints/service-host/macos.ts',
  VerifyProcessSubtreeResponsibilityOptions: 'entrypoints/service-host/macos.ts',
  TelegramMarkdownSplitOptions: 'entrypoints/telegram/html.ts',
  CliCommandSettings: 'entrypoints/cli.ts',
  SessionRefreshOptions: 'entrypoints/index.ts',
  SpendCoveragePolicy: 'entrypoints/spend/testing.ts',
  OpenRouterAdmissionPolicy: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterRequestPolicy: 'entrypoints/agent-runtime/openrouter.ts',
  JsonRpcPeerConfig: 'entrypoints/agent-executor.ts',
  ExecutorProfileConfig: 'entrypoints/agent-executor.ts',
  AgentEngineConformanceConfig: 'entrypoints/agent-executor/testing.ts',
  ReplayExecutorDriverConfig: 'entrypoints/agent-executor/testing.ts',
  FakeCodexAppServerConfig: 'entrypoints/agent-executor/testing.ts',
  FakeClaudeSdkQueryConfig: 'entrypoints/agent-executor/testing/claude-sdk.ts',
  McpHttpConfig: 'entrypoints/tools/mcp.ts',
  McpHttpSessionConfig: 'entrypoints/tools/mcp.ts',
  McpLazyDiscoveryConfig: 'entrypoints/tools/mcp.ts',
  BootoutLaunchdJobOptions: 'entrypoints/service-host.ts',
  InspectLaunchdJobOptions: 'entrypoints/service-host.ts',
  ResolveLaunchdDomainOptions: 'entrypoints/service-host.ts',
  LintLaunchdPlistOptions: 'entrypoints/service-host.ts',
  ReadLaunchdPlistOptions: 'entrypoints/service-host.ts',
  SystemdUnitQueryOptions: 'entrypoints/service-host.ts',
  MacosBundleInfoPlistConfig: 'entrypoints/service-host/macos.ts',
  FindDeveloperIdsOptions: 'entrypoints/service-host/macos.ts',
  ResolveSigningIdentityOptions: 'entrypoints/service-host/macos.ts',
  SignBundleOptions: 'entrypoints/service-host/macos.ts',
  ReadSignedEntitlementsOptions: 'entrypoints/service-host/macos.ts',
  AppBundleComponentSmoke: 'entrypoints/service-host/macos.ts',
  AppBundleSigningComponent: 'entrypoints/service-host/macos.ts',
  SignMultiComponentAppBundleOptions: 'entrypoints/service-host/macos.ts',
  VerifyMultiComponentAppBundleOptions: 'entrypoints/service-host/macos.ts',
  VerifySignedDmgOptions: 'entrypoints/service-host/macos.ts',
  BuildSignedDmgOptions: 'entrypoints/service-host/macos.ts',
  RenderAppleSquircleSvgOptions: 'entrypoints/service-host/macos.ts',
  LaunchServicesBundleOptions: 'entrypoints/service-host/macos.ts',
  ScanLsregisterDumpOptions: 'entrypoints/service-host/macos.ts',
  CompileMacosLauncherOptions: 'entrypoints/service-host/macos.ts',
  MacosCommandOptions: 'entrypoints/service-host/macos.ts',
  WorkScopePlacement: 'entrypoints/service-host/work.ts',
  WorkScopeLimits: 'entrypoints/service-host/work.ts',
  DeviceRelayHubConfig: 'entrypoints/device-relay.ts',
  DeviceRelayFetchOptions: 'entrypoints/device-relay.ts',
  DeviceRelayStreamOpenOptions: 'entrypoints/device-relay.ts',
  DeviceRelayAgentConfig: 'entrypoints/device-relay.ts',
  DevicePresenceContractOptions: 'entrypoints/realtime.ts',
  DevicePresenceCapabilityDef: 'entrypoints/realtime.ts',
  DevicePresenceServerOptions: 'entrypoints/server.ts',
  DevicePresenceServerCommandInput: 'entrypoints/server.ts',
  DevicePresenceClientConfig: 'entrypoints/realtime.ts',
  DevicePresenceRelayAdapterConfig: 'entrypoints/realtime.ts',
  OpenRouterProviderSettings: 'entrypoints/agent-runtime/openrouter.ts',
  OpenAiProviderSettings: 'entrypoints/agent-runtime/openai.ts',
  OpenAiProviderAccess: 'entrypoints/agent-runtime/openai.ts',
  OpenAiRequestPolicy: 'entrypoints/agent-runtime/openai.ts',
  OpenAiReasoningPolicy: 'entrypoints/agent-runtime/openai.ts',
  AnthropicProviderSettings: 'entrypoints/agent-runtime/anthropic.ts',
  AnthropicProviderAccess: 'entrypoints/agent-runtime/anthropic.ts',
  AnthropicRequestPolicy: 'entrypoints/agent-runtime/anthropic.ts',
  FromAiSdkModelOptions: 'entrypoints/agent-runtime/ai-sdk.ts',
  PostgresConnectionConfig: 'entrypoints/postgres.ts',
  PostgresConnectionOptions: 'entrypoints/postgres.ts',
  EnvLoadOptions: 'entrypoints/env.ts',
  EnvLoadFile: 'entrypoints/env.ts',
  EnvFileOptions: 'entrypoints/env/file.ts',
  EnvBundlerOptions: 'entrypoints/env/file.ts',
  EnvFileTextOptions: 'entrypoints/env/file.ts',
  EnvHandleOptions: 'entrypoints/env.ts',
  EnvSidesOptions: 'entrypoints/env.ts',
  AgentModelDriverDecorator: 'entrypoints/agent-runtime.ts',
  AgentStepToolCallBatchDecision: 'entrypoints/agent-runtime.ts',
  ScriptedModelDriverOptions: 'entrypoints/agent-runtime/testing.ts',
  DefineAgentToolConfig: 'entrypoints/tools.ts',
  CompleteTextInput: 'entrypoints/agent-runtime.ts',
  StreamCompleteInput: 'entrypoints/agent-runtime.ts',
  CompleteObjectInput: 'entrypoints/agent-runtime.ts',
  AgentModelRequest: 'entrypoints/agent-runtime.ts',
  AgentHistoryProjectionOptions: 'entrypoints/agent-runtime.ts',
  ProcessSandboxSpec: 'entrypoints/agent-runtime/sandbox.ts',
  ProcessSandboxProbeOptions: 'entrypoints/agent-runtime/sandbox.ts',
  SandboxedCommandEnvOptions: 'entrypoints/agent-runtime/sandbox.ts',
  WorkspacePathPolicyConfig: 'entrypoints/agent-runtime/sandbox.ts',
  CommandSandboxConfig: 'entrypoints/agent-runtime/sandbox.ts',
  AgentPrepareStepResult: 'entrypoints/agent-runtime.ts',
  AgentModelCallSettings: 'entrypoints/agent-runtime.ts',
  AgentRetryPolicy: 'entrypoints/agent-runtime.ts',
  AgentCompleteFallbackPolicy: 'entrypoints/agent-runtime.ts',
  AgentToolSwitchOffPolicy: 'entrypoints/agent-runtime.ts',
  AgentQuietWindow: 'entrypoints/agent-runtime.ts',
  StructuredCompactionConfig: 'entrypoints/agent-runtime.ts',
  CompactionPolicyConfig: 'entrypoints/agent-runtime.ts',
  BoundCompactionToolResultsOptions: 'entrypoints/agent-runtime.ts',
  AnthropicThinkingPolicy: 'entrypoints/agent-runtime/anthropic.ts',
  AgentMountConfig: 'entrypoints/tools.ts',
  OpenRouterCatalogCacheOptions: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterSpeechSnapshotOptions: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterSpeechCatalogCacheOptions: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterSpeechModelFilter: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterModelCatalogOptions: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterModelFilter: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterTransportOptions: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterRequestJsonOptions: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterRequestStreamOptions: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterSystemOneInput: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterAudioTranscriptionInput: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterAudioSpeechInput: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterImageGenerationInput: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterVideoSubmitInput: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterVideoJobInput: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterEmbeddingsInput: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterRerankInput: 'entrypoints/agent-runtime/openrouter.ts',
  OpenRouterClientOptions: 'entrypoints/agent-runtime/openrouter.ts',
  ToolkitConfig: 'entrypoints/tools/toolkit.ts',
  ReadSecretOptions: 'entrypoints/cli.ts',
  ReadSecretFileOptions: 'entrypoints/cli.ts',
  LocalKeyInitCommandConfig: 'entrypoints/cli.ts',
  ReportedClientOptions: 'entrypoints/server.ts',
  LocalControlJournalConfig: 'entrypoints/server.ts',
  LocalControlGuardConfig: 'entrypoints/server.ts',
  LocalConsentKeyConfig: 'entrypoints/server.ts',
  LocalHostClientsConfig: 'entrypoints/server.ts',
  SafeFetchOptions: 'entrypoints/server.ts',
  WatchFanoutConfig: 'entrypoints/live.ts',
  ToolSurfaceCheckConfig: 'entrypoints/testing.ts',
  ToolSurfaceGetReadsConfig: 'entrypoints/testing.ts',
  ToolSurfaceOperationEffectsConfig: 'entrypoints/testing.ts',
  ToolSurfaceCliCallableConfig: 'entrypoints/testing.ts',
  ToolSurfaceParityConfig: 'entrypoints/testing.ts',
  ToolSurfaceDeadReferencesConfig: 'entrypoints/testing.ts',
  ToolSurfaceRatchetConfig: 'entrypoints/testing.ts',
  ToolSurfaceProjectionOptions: 'entrypoints/testing.ts',
  SqliteSearchIndexOptimizeOptions: 'entrypoints/agent-runtime/sqlite/bun.ts',
  OpaqueTokenConfig: 'entrypoints/server.ts',
  PrefixedApiKeyConfig: 'entrypoints/server.ts',
  PasswordHasherConfig: 'entrypoints/server.ts',
  SecretCipherConfig: 'entrypoints/server.ts',
  SignedTokenCodecConfig: 'entrypoints/server.ts',
  OneTimeCodeCodecConfig: 'entrypoints/server.ts',
  RemoteCreditWindowConfig: 'entrypoints/application.ts',
  HmacRequestSignerConfig: 'entrypoints/server.ts',
  ReplayGuardConfig: 'entrypoints/server.ts',
  HttpRateLimitHookConfig: 'entrypoints/server.ts',
  HttpRateLimitRule: 'entrypoints/server.ts',
  OAuthTransactionCookieConfig: 'entrypoints/server.ts',
  AppleOidcClientConfig: 'entrypoints/apple.ts',
  RefreshRotationConfig: 'entrypoints/server.ts',
  SocketIOReadmitConfig: 'entrypoints/server.ts',
  SocketIOUnsentConfig: 'entrypoints/server.ts',
  ApiProxyConfig: 'entrypoints/http.ts',
  ForwardToApiOptions: 'entrypoints/http.ts',
  TrustFenceFromEnvConfig: 'entrypoints/server.ts',
};

const EntrySchema = z.union([
  z.object({ test: z.string().min(1) }),
  z.object({ exempt: z.string().min(20) }),
]);
const RegistrySchema = z.record(z.string(), z.record(z.string(), EntrySchema));

const program = ts.createProgram(
  [...new Set(Object.values(COVERED))].map((file) => join(SRC, file)),
  {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    noEmit: true,
  },
);
const checker = program.getTypeChecker();

/** The declared members of one exported configuration type. */
function membersOf(typeName: string, file: string): string[] {
  const source = program.getSourceFile(join(SRC, file));
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  if (!moduleSymbol) throw new Error(`cannot resolve entrypoint ${file}`);
  const symbol = checker
    .getExportsOfModule(moduleSymbol)
    .find((exported) => exported.getName() === typeName);
  if (!symbol) throw new Error(`${typeName} is not exported from ${file}`);
  const declared = checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol));
  if (declared.length > 0) return declared.map((property) => property.getName()).sort();
  // A `z.input<typeof Schema>` alias has no declared type of its own; the type
  // at its declaration is the inferred object.
  const declaration = symbol.declarations?.[0];
  if (!declaration) throw new Error(`${typeName} has no declaration`);
  return checker
    .getPropertiesOfType(checker.getTypeAtLocation(declaration))
    .map((property) => property.getName())
    .sort();
}

describe('a declared option is load-bearing', () => {
  const registry = RegistrySchema.parse(JSON.parse(readFileSync(REGISTRY, 'utf8')));
  const suiteIndex = indexSuiteTests(TESTS);

  test('the registry can find the tests it names and refuses tests that omit the option (negative control)', () => {
    // Proves the walker works before anything is judged by it: a registry that
    // named nothing findable would otherwise look exactly like a clean sweep.
    expect(suiteIndex.titles.size).toBeGreaterThan(500);
    expect(
      suiteIndex.titles.has(
        'the registry can find the tests it names and refuses tests that omit the option (negative control)',
      ),
    ).toBe(true);
    expect(suiteIndex.titles.has('finds %s')).toBe(true);

    const synthetic = `
      const makeCfg = () => ({ helperOpt: 1 });
      test('exercises direct and helper options', () => {
        run({ directOpt: true, ...makeCfg() });
      });
      test('mentions ghostOpt only in title', () => {
        run({ unrelated: 1 });
      });
      test('another test in same file uses siblingOpt', () => {
        run({ siblingOpt: 42 });
      });
      test('does not use siblingOpt', () => {
        run({ other: 2 });
      });
    `;
    expect(
      checkOptionReferencesInSource(
        synthetic,
        'exercises direct and helper options',
        'directOpt',
      ),
    ).toBe(true);
    expect(
      checkOptionReferencesInSource(
        synthetic,
        'exercises direct and helper options',
        'helperOpt',
      ),
    ).toBe(true);
    // Negative control 1: mentioning the option name only in the test title fails.
    expect(
      checkOptionReferencesInSource(
        synthetic,
        'mentions ghostOpt only in title',
        'ghostOpt',
      ),
    ).toBe(false);
    // Negative control 2: option referenced only in a sibling test in the same file fails.
    expect(
      checkOptionReferencesInSource(synthetic, 'does not use siblingOpt', 'siblingOpt'),
    ).toBe(false);
  });

  for (const [typeName, file] of Object.entries(COVERED)) {
    test(`every option of ${typeName} names a test that exercises it`, () => {
      const members = membersOf(typeName, file);
      const entries = registry[typeName] ?? {};
      expect(members.filter((member) => !(member in entries))).toEqual([]);
      // The registry may not outlive the type: a stale entry is a claim about
      // an option that no longer exists.
      expect(
        Object.keys(entries)
          .filter((name) => !members.includes(name))
          .sort(),
      ).toEqual([]);
    });

    test(`every test ${typeName} names is a real test referencing the option`, () => {
      const entries = registry[typeName] ?? {};
      const missing: string[] = [];
      const unreferenced: string[] = [];
      for (const [option, entry] of Object.entries(entries)) {
        if (!('test' in entry)) continue;
        if (!suiteIndex.titles.has(entry.test)) {
          missing.push(`${typeName}.${option} → ${entry.test}`);
          continue;
        }
        if (!testReferencesOption(suiteIndex, entry.test, option)) {
          unreferenced.push(`${typeName}.${option} → ${entry.test}`);
        }
      }
      expect(missing).toEqual([]);
      expect(unreferenced).toEqual([]);
    });
  }

  test('the registry covers exactly the types this gate claims to cover', () => {
    expect(Object.keys(registry).sort()).toEqual(Object.keys(COVERED).sort());
  });
});
