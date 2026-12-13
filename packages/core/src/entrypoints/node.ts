/**
 * `stitchkit/node` — the Node entrypoint. Everything a Node app needs without
 * touching the Bun-named `createServer`: the Fetch-clean `createHandler`, the
 * srvx-backed `serveNode`, `implement`, the error helpers and (lazily-loaded,
 * Node-safe) `createSocketIOServer`.
 */

export {
  createSafeFetch,
  type SafeFetch,
  type SafeFetchOptions,
} from '../internal/safe-fetch';
export { SafeFetchError, type SafeFetchErrorReason } from '../internal/safe-fetch-error';
export type { SafeFetchLookup } from '../internal/safe-fetch-policy';
export { secretsEqual } from '../internal/secret-equal';
export { createHandler } from '../server/create';
export {
  createImplement,
  createMultipartStream,
  createScopedImplement,
  implement,
  type MultipartStreamConfig,
  type StreamScope,
} from '../server/implement';
export {
  createImplementRegistry,
  createScopedImplementRegistry,
  type ExactRegistryHandlers,
  type ExactScopedRegistryHandlers,
  type ImplementationRegistry,
  implementRegistry,
  type KeyedServices,
  type RegistryHandlers,
  type ScopedImplementationRegistry,
  type ScopedRegistryHandlers,
} from '../server/implement-registry';
export {
  createLocalConsentKeyIssuance,
  type LocalConsentAuthorization,
  type LocalConsentDecision,
  type LocalConsentKeyConfig,
  type LocalConsentKeyIssuance,
  type LocalConsentKeyRequest,
  LocalConsentKeyRequestSchema,
  type LocalConsentQuestion,
} from '../server/local-consent-key';
export {
  createLocalControlGuard,
  type LocalControlGuard,
  type LocalControlGuardConfig,
} from '../server/local-control';
export {
  createLocalControlJournal,
  type LocalControlJournal,
  type LocalControlJournalConfig,
  type LocalControlJournalEntry,
  LocalControlJournalEntrySchema,
} from '../server/local-control-journal';
export {
  extractReportedClient,
  type ReportedClient,
  type ReportedClientField,
  type ReportedClientOptions,
} from '../server/local-control-reporter';
export {
  createLocalHostGuard,
  type LocalHostGuard,
  type LocalHostGuardConfig,
  type LocalHostRefusal,
} from '../server/local-host';
export {
  createLocalHostClients,
  DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER,
  type HostClient,
  type LocalHostClientData,
  type LocalHostClients,
  type LocalHostClientsConfig,
  type LocalHostClientsSetup,
} from '../server/local-host-clients';
export type { LogFormat } from '../server/logger';
export type { LoggingConfig, LogOutcome } from '../server/logging';
export {
  type NodeRuntimeServer,
  type NodeServerConfig,
  type NodeServerHandle,
  type NodeSocketLifecycle,
  serveNode,
} from '../server/node';
export {
  bindProcessSignals,
  type ProcessSignalName,
  type ProcessSignalsBinding,
  type ProcessSignalsErrorPhase,
  type ProcessSignalsOptions,
  type ShutdownTarget,
  type SignalSource,
} from '../server/process-signals';
export {
  bindRealtimeServer,
  type RealtimeServer,
  type RealtimeServerConnection,
  type RealtimeServerHandle,
} from '../server/realtime';
export {
  defineRequestIngress,
  type RequestIngress,
  type RequestIngressSource,
} from '../server/request-ingress';
export {
  type ManagedServerHandle,
  type ShutdownOptions,
  ShutdownOptionsSchema,
  type ShutdownResult,
  ShutdownResultSchema,
  type ShutdownState,
  ShutdownStateSchema,
  type ShutdownStatus,
  ShutdownStatusSchema,
} from '../server/shutdown';
export {
  createNodeSocketIOServer as createSocketIOServer,
  type NodeSocketIOServerHandle as SocketIOServerHandle,
  type SocketIOHandshakeConfig,
  type SocketIOPeerLoaders,
  type SocketIORequestPolicy,
  type SocketIOServerConfig,
} from '../server/socket-io-node';
export type {
  EffectiveScope,
  FetchComposition,
  FetchHandler,
  HandlerConfig,
  RawRoute,
  RawRouteContext,
  ScopeContexts,
  ScopedHandlers,
  ServiceDef,
} from '../server/types';
export {
  createUnixClientTransport,
  type UnixClientDeliveryState,
  type UnixClientRequestOptions,
  type UnixClientTransport,
  type UnixClientTransportConfig,
  UnixClientTransportError,
  type UnixClientTransportErrorCode,
  type UnixResponseBodyMode,
} from '../server/unix-client';
export {
  AppError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  rateLimited,
  unauthorized,
} from './contract';
