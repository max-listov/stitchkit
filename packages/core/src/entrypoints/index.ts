export { ApiError } from '../browser/api-error';
export {
  type ChunkedUploadConfig,
  type ChunkedUploadPart,
  type ChunkedUploadProgress,
  type ChunkedUploadStart,
  type ChunkSource,
  uploadInChunks,
} from '../browser/chunked-upload';
export {
  type ClientConfig,
  type ClientContract,
  type ClientFetch,
  type ClientRegistryValue,
  type ContractClientConfig,
  contractEndpointMatchers,
  createClient,
  createClients,
  createScopedClients,
  createScopedUrlBuilders,
  createUrlBuilder,
  createUrlBuilders,
  type PathPrefixArgs,
  type RegistryScope,
  type ScopeClientConfigs,
  type ScopedClientRegistry,
  type ScopedUrlBuilderRegistry,
  type UrlBuilderConfig,
} from '../browser/client';
export {
  type ContractIdentity,
  readContractIdentity,
} from '../browser/contract-identity';
export {
  type ApiEvent,
  type ApiEventListener,
  type ConfiguredHttpClient,
  createHttpClient,
  type HeaderProvider,
  type HttpClient,
  type HttpClientConfig,
  type RequestOptions,
  type UnauthorizedMatcher,
} from '../browser/http';
export {
  createLiveStateController,
  type LiveStateController,
  type LiveStateControllerConfig,
  type LiveStateControllerError,
  type LiveStateControllerSnapshot,
  type LiveStateControllerStatus,
  LiveStateControllerStatusSchema,
  type LiveStateEventDecision,
  type LiveStatePhase,
  LiveStatePhaseSchema,
  type LiveStateSource,
  type LiveStateSourceOpenInput,
  type LiveStateSourceOpenResult,
  type LiveStateStopReason,
  LiveStateStopReasonSchema,
  type LiveStateSubscriberError,
} from '../browser/live-state';
export type {
  BindRealtimeClientOptions,
  BoundRealtimeClient,
  RealtimeClientTransport,
} from '../browser/realtime-client';
export { bindRealtimeClient } from '../browser/realtime-client';
export {
  type ResumableAttempt,
  type ResumableIteratorConfig,
  resumableIterator,
} from '../browser/resumable';
export { createRetainedTopics, type RetainedTopics } from '../browser/retained';
export {
  createSessionScope,
  SessionExpiredError,
  type SessionOperation,
  type SessionScope,
} from '../browser/session';
export {
  createSessionCredentials,
  type SessionCredentials,
  type SessionCredentialsConfig,
} from '../browser/session-credentials';
export {
  defaultClassifyRefreshFailure,
  type SessionClock,
  type SessionCredentialsEvent,
  type SessionRefreshAhead,
  type SessionRefreshFailure,
  type SessionRefreshOptions,
  SessionRefreshRejectedError,
  type SessionRestoreResult,
} from '../browser/session-refresh-policy';
export type {
  RealtimeClient,
  RealtimeClientOptions,
  SocketEventMap,
  SocketIOClient,
  SocketIOClientConfig,
  SocketIOClientPeerLoaders,
} from '../browser/socket-io';
export { createRealtimeClient, createSocketIOClient } from '../browser/socket-io';
export {
  createNDJSONDecoder,
  type NDJSONDecoder,
  type ParseNDJSONOptions,
  type ParseSSEOptions,
  parseNDJSON,
  parseSSE,
  type StreamByteSource,
  StreamLineLimitError,
  StreamTruncatedLineError,
} from '../browser/stream';
export {
  type Backoff,
  type BackoffPolicy,
  BackoffPolicySchema,
  createBackoff,
} from '../internal/backoff';
export { type BoundedBodyOptions, readBoundedBody } from '../internal/bounded-body';
export type { StitchLogger } from '../internal/logger';
// The projection a `VALIDATION_ERROR` already travels in — browser-safe (zod only),
// and the same three names the server entry exports, not a second set. A caller
// rendering `ApiError.details.issues` had to hand-write the shape, because the only
// door to it was `stitchkit/server`, which a browser must not import.
export { formatZodError, type ZodIssueSummary, zodIssues } from '../internal/zod-issues';
// Windowed repeat suppression for StitchLogger — browser-safe (no Node built-ins),
// shared with `stitchkit/observability` so browser and server log throttling use one implementation.
export {
  DEFAULT_REPEAT_MAX_KINDS,
  DEFAULT_REPEAT_WINDOW_MS,
  type RepeatLimitOptions,
  repeatLimited,
} from '../observability/log-repeat';
// W3C trace helpers — browser-safe (Web Crypto only), shared with the server's
// `stitchkit/observability` entry so client and server speak one format.
export {
  childSpan,
  createTraceContext,
  formatTraceparent,
  parseTraceparent,
  type TraceContext,
} from '../observability/trace';
export * from '../realtime';
export * from './contract';
