export {
  createFileStateStore,
  type FileStateStoreCorruption,
  type FileStateStoreOptions,
} from '../application/file-state-store';
export {
  errorCode,
  type NormalizeErrorOptions,
  normalizeError,
} from '../contract/normalize';
export {
  type CookieDuplicatesPolicy,
  parseCookieHeader,
} from '../internal/cookie-header';
export { cacheHeaders, weakETag } from '../internal/http-cache';
export type { LoopbackPeer } from '../internal/local-peer';
export {
  type LoopbackConnection,
  loopbackPeerOf,
} from '../internal/loopback-peer';
export {
  type ClientIpOptions,
  extractIp,
  generateTraceId,
  getClientInfo,
  isPublicIp,
  resolveSocketIp,
  resolveTraceId,
} from '../internal/request';
export {
  createSafeFetch,
  type SafeFetch,
  type SafeFetchOptions,
} from '../internal/safe-fetch';
export { SafeFetchError, type SafeFetchErrorReason } from '../internal/safe-fetch-error';
export type { SafeFetchLookup } from '../internal/safe-fetch-policy';
export { secretsEqual } from '../internal/secret-equal';
// The containment check `serveFile` deliberately leaves to its caller — the guide
// and ADRs 0023 / 0038 tell consumers to call it, so it has to be reachable.
export { isWithinDir } from '../internal/within-dir';
// The framework's canonical error classification — reuse it in a bespoke
// `onError` (or for log attribution) instead of reinventing the ZodError → 400
// mapping. `createErrorHook` and the framework default both run through these.
export { formatZodError, type ZodIssueSummary, zodIssues } from '../internal/zod-issues';
export {
  type AuthorizedSocketRoom,
  bindSocketRegistry,
  type SocketRegistry,
  type SocketRegistryConnection,
  type SocketRegistryOptions,
  type SocketRegistryServer,
  type SocketRegistrySnapshot,
  type SocketReplayFrame,
} from '../realtime/registry';
export {
  // alias: each runtime's entrypoint publishes its own under the one name.
  type BunFetchComposition as FetchComposition,
  // alias: each runtime's entrypoint publishes its own under the one name.
  type BunFetchHandler as FetchHandler,
  // alias: each runtime's entrypoint publishes its own under the one name.
  type BunHandlerConfig as HandlerConfig,
  // alias: each runtime's entrypoint publishes its own under the one name.
  type BunRawRoute as RawRoute,
  // alias: each runtime's entrypoint publishes its own under the one name.
  type BunRawRouteContext as RawRouteContext,
  type BunServer,
  type BunServerConfig,
  type BunServerHandle,
  createServer,
  type ServerPassthrough,
} from '../server/bun';
export {
  type CacheLoadOptions,
  type CacheOptions,
  createCache,
} from '../server/cache';
export { withContractIdentity } from '../server/contract-identity';
export { createHandler } from '../server/create';
export {
  bindDevicePresence,
  type DevicePresenceAccountResolver,
  type DevicePresenceServer,
  type DevicePresenceServerOptions,
  type DevicePresenceServerSnapshot,
} from '../server/device-presence';
export type { DevicePresenceServerCommandInput } from '../server/device-presence-command';
export {
  createErrorHook,
  type ErrorCodeMapping,
  type ErrorHookBase,
  type ErrorHookConfig,
  type ResolvedError,
} from '../server/error-hook';
export {
  createEventBus,
  type DefaultEventMap,
  type EventBus,
  type EventBusOptions,
  type EventHandler,
} from '../server/event-bus';
export {
  type ByteRange,
  parseByteRange,
  type ServeFileOptions,
  type StaticRouteOptions,
  serveFile,
  staticRoute,
} from '../server/file';
export {
  createHttpRateLimitHook,
  type HttpRateLimiterLike,
  type HttpRateLimitHit,
  type HttpRateLimitHook,
  type HttpRateLimitHookConfig,
  type HttpRateLimitRule,
  type HttpRateLimitRuleContext,
} from '../server/http-rate-limit';
export { inheritRequestLifecycle } from '../server/http-stream-lifetime';
export {
  createImplement,
  createMultipartStream,
  createScopedImplement,
  defineMultipartStream,
  type ImplementOptions,
  implement,
  type MissingHandlerPolicy,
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
export { composeLifecycleHooks } from '../server/lifecycle';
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
  type AuthHook,
  type AuthHookConfig,
  type AuthRule,
  type AuthRuleContribution,
  type AuthRules,
  type AuthScopes,
  type BearerResolverConfig,
  type ComposeAuthHooksConfig,
  type ComposedAuthScopes,
  composeAuthHooks,
  createAuthHook,
  createBearerResolver,
  extractToken,
  type RuleScopes,
  type ScopedAuthHook,
  type ScopedAuthRule,
} from '../server/middleware/auth';
export {
  type CookieDef,
  type CookieOptions,
  defineCookie,
  parseCookies,
  serializeCookie,
} from '../server/middleware/cookies';
export {
  type CorsConfig,
  type CorsOriginDecision,
  type CorsOriginPolicy,
  corsHeaders,
  corsPreflightResponse,
  DEFAULT_CORS_ALLOW_HEADERS,
  DEFAULT_CORS_EXPOSE_HEADERS,
} from '../server/middleware/cors';
export {
  type JwtPayload,
  type SignJwtOptions,
  signJwt,
  type VerifyJwtOptions,
  verifyJwt,
} from '../server/middleware/jwt';
export {
  deriveCodeChallenge,
  type PkceMethod,
  verifyPkce,
} from '../server/middleware/pkce';
export {
  MAX_SIGNED_LINK_SECONDS,
  type SignedLinkRefusal,
  type SignedLinkVerdict,
  type SignLinkOptions,
  signLink,
  type VerifySignedLinkOptions,
  verifySignedLink,
} from '../server/middleware/signed-link';
export {
  type CapabilityWriteMethod,
  type CapabilityWriteRule,
  createTrustFence,
  isLoopbackAddress,
  type TrustFence,
  type TrustFenceConfig,
  type TrustLane,
  type TrustRefusal,
  type TrustRefusalReason,
} from '../server/middleware/trust-fence';
export {
  createTrustFenceFromEnv,
  type TrustFenceEnvInput,
  type TrustFenceFromEnvConfig,
  trustedBrowserAuthorities,
} from '../server/middleware/trust-fence-env';
export {
  type MultipartLifecycle,
  type MultipartResult,
  parseMultipart,
} from '../server/multipart';
export {
  generateOpenApiDocument,
  type OpenApiConfig,
  type OpenApiDocument,
  type OpenApiInfo,
  type OpenApiServer,
  openApiRoute,
} from '../server/openapi';
export type { OpenApiSecurity, OpenApiSecurityScheme } from '../server/openapi-security';
export {
  bindProcessSignals,
  type ProcessSignalName,
  type ProcessSignalsBinding,
  type ProcessSignalsErrorPhase,
  type ProcessSignalsOptions,
  type ShutdownTarget,
  type SignalSource,
} from '../server/process-signals';
export type { ProxyOriginConfig } from '../server/proxy-origin';
export { createRateLimiter, type RateLimitConfig } from '../server/rate-limit';
export { errorResponse, parseBody, respondJson } from '../server/raw';
export {
  bindRealtimeServer,
  type RealtimeServer,
  type RealtimeServerConnection,
  type RealtimeServerHandle,
} from '../server/realtime';
export {
  bindReleaseRefreshSignal,
  type ReleaseRefreshSignal,
  type ReleaseRefreshSignalOptions,
} from '../server/release-signal';
export {
  defineRequestIngress,
  type RequestIngress,
  type RequestIngressSource,
} from '../server/request-ingress';
export { MIN_SECRET_BYTES, type SecretInput } from '../server/security/crypto-shared';
export { createHmacRequestSigner } from '../server/security/hmac-request';
export type {
  HmacRequestHeaderNames,
  HmacRequestHeaderPrecheckReason,
  HmacRequestHeaderPrecheckResult,
  HmacRequestRefusalReason,
  HmacRequestSigner,
  HmacRequestSignerConfig,
  HmacRequestSignInput,
  HmacRequestVerifyInput,
  HmacRequestVerifyResult,
  PreviousHmacKey,
} from '../server/security/hmac-request-types';
export {
  type BeginOAuthTransactionInput,
  type BeginOAuthTransactionResult,
  createOAuthTransactionCookie,
  type OAuthTransactionConsumeResult,
  type OAuthTransactionCookie,
  type OAuthTransactionCookieConfig,
  type OAuthTransactionRefusalReason,
} from '../server/security/oauth-transaction-cookie';
export {
  createOneTimeCodeCodec,
  generateOneTimeCode,
  type IssuedOneTimeCode,
  type OneTimeCodeCodec,
  type OneTimeCodeCodecConfig,
  type OneTimeCodeFormat,
  type OneTimeCodeGenerateOptions,
} from '../server/security/one-time-code';
export {
  defineOpaqueToken,
  definePrefixedApiKey,
  type GeneratedOpaqueToken,
  MAX_OPAQUE_TOKEN_BYTES,
  MIN_OPAQUE_TOKEN_BYTES,
  type OpaqueTokenConfig,
  type OpaqueTokenDigestAlgorithm,
  type OpaqueTokenSpec,
  type PrefixedApiKeyConfig,
} from '../server/security/opaque-tokens';
export {
  createPasswordHasher,
  type PasswordArgon2Options,
  type PasswordHashAlgorithm,
  type PasswordHasher,
  type PasswordHasherConfig,
  type PasswordLegacyVerifier,
  type PasswordScryptOptions,
} from '../server/security/password-hasher';
export {
  createRefreshRotation,
  type DerivedRefreshToken,
  type IssuedRefreshToken,
  type RefreshFamilyState,
  type RefreshRotation,
  type RefreshRotationClassifyInput,
  type RefreshRotationConfig,
  type RefreshRotationVerdict,
} from '../server/security/refresh-rotation';
export {
  createReplayGuard,
  type ReplayConsumeResult,
  type ReplayGuard,
  type ReplayGuardConfig,
  type ReplayGuardFullPolicy,
} from '../server/security/replay-guard';
export {
  createSecretCipher,
  type PreviousCipherKey,
  type SecretCipher,
  type SecretCipherAadOptions,
  type SecretCipherConfig,
  SecretCipherError,
  type SecretCipherErrorCode,
} from '../server/security/secret-cipher';
export {
  createSignedTokenCodec,
  defineSignedCookie,
  type SignedCookieConfig,
  type SignedCookieDef,
  type SignedCookieVerifyResult,
  type SignedTokenCodec,
  type SignedTokenCodecConfig,
  type SignedTokenRefusalReason,
  type SignedTokenVerifyResult,
} from '../server/security/signed-token';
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
export type {
  SocketIOHandshakeConfig,
  SocketIOPeerLoaders,
  SocketIOReadmitCheckContext,
  SocketIOReadmitConfig,
  SocketIOReadmitRevokedEvent,
  SocketIORequestPolicy,
  SocketIOServerConfig,
  SocketIOServerHandle,
  SocketIOServerLifecycle,
  SocketIOUnsentConfig,
  SocketIOUnsentExceededEvent,
} from '../server/socket-io';
export { createSocketIOServer, socketIoLane } from '../server/socket-io';
export { streamSSE } from '../server/stream';
export {
  DEFAULT_STREAM_HEARTBEAT_MS,
  ndjsonRoute,
  type StreamingFormat,
  type StreamingRouteOptions,
  type StreamingSourceContext,
  sseRoute,
  streamingRoute,
} from '../server/streaming-route';
export {
  generateSwiftSDK,
  type SwiftSDKFiles,
  type SwiftSDKOptions,
  type SwiftSDKService,
} from '../server/swift/sdk';
export type {
  AuthorizationContext,
  EffectiveScope,
  EndpointHandlerContext,
  Handlers,
  LifecycleHooks,
  MethodDef,
  MultipartFileMetadata,
  MultipartReceiver,
  MultipartReceiverResult,
  OnRequestInfo,
  OperationIdentity,
  RouteGroup,
  RouteGroupHooks,
  ScopeContexts,
  ScopedHandlers,
  ServiceDef,
  StitchLogger,
  StreamingMultipartImplementation,
} from '../server/types';
export {
  createUnixClientTransport,
  type UnixClientRequestOptions,
  type UnixClientTransport,
  type UnixClientTransportConfig,
  UnixClientTransportError,
  type UnixClientTransportErrorCode,
  type UnixResponseBodyMode,
} from '../server/unix-client';
export type { UnixListenConfig } from '../server/unix-listen';
export {
  type ComposedLane,
  composeWebSocketHandlers,
  type WebSocketComposeConfig,
  type WebSocketLane,
  webSocketLane,
} from '../server/websocket';
export {
  AppError,
  badRequest,
  conflict,
  forbidden,
  isStitchErrorCode,
  notFound,
  rateLimited,
  STITCH_ERROR_STATUS,
  type StitchErrorCode,
  unauthorized,
} from './contract';
