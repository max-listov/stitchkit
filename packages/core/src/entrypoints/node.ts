/**
 * `stitchkit/node` — the Node entrypoint. Everything a Node app needs without
 * touching the Bun-named `createServer`: the Fetch-clean `createHandler`, the
 * srvx-backed `serveNode`, `implement`, the error helpers and (lazily-loaded,
 * Node-safe) `createSocketIOServer`.
 */

export type { LoopbackPeer, UnixPeer } from '../internal/local-peer';
export {
  type LoopbackConnection,
  loopbackPeerOf,
} from '../internal/loopback-peer';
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
  type CookieDef,
  type CookieOptions,
  defineCookie,
  parseCookies,
  serializeCookie,
} from '../server/middleware/cookies';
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
  type NodeRuntimeServer,
  type NodeServerConfig,
  type NodeServerHandle,
  type NodeSocketLifecycle,
  serveNode,
} from '../server/node';
export type { NodeUpgrade, NodeUpgradeHandler } from '../server/node-upgrade';
export {
  bindProcessSignals,
  type ProcessSignalName,
  type ProcessSignalsBinding,
  type ProcessSignalsErrorPhase,
  type ProcessSignalsOptions,
  type ShutdownTarget,
  type SignalSource,
} from '../server/process-signals';
export { createRateLimiter, type RateLimitConfig } from '../server/rate-limit';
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
export {
  // alias: each runtime's entrypoint publishes its own under the one name.
  createNodeSocketIOServer as createSocketIOServer,
  // alias: each runtime's entrypoint publishes its own under the one name.
  type NodeSocketIOServerHandle as SocketIOServerHandle,
  type SocketIOHandshakeConfig,
  type SocketIOPeerLoaders,
  type SocketIOReadmitCheckContext,
  type SocketIOReadmitConfig,
  type SocketIOReadmitRevokedEvent,
  type SocketIORequestPolicy,
  type SocketIOServerConfig,
  type SocketIOUnsentConfig,
  type SocketIOUnsentExceededEvent,
} from '../server/socket-io-node';
export type {
  EffectiveScope,
  FetchComposition,
  FetchHandler,
  HandlerConfig,
  LifecycleHooks,
  OnRequestInfo,
  RawRoute,
  RawRouteContext,
  ScopeContexts,
  ScopedHandlers,
  ServiceDef,
  StitchLogger,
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
export type { NodeUnixListenConfig, UnixListenConfig } from '../server/unix-listen';
export { unixPeerOf } from '../server/unix-peer-ingress';
export {
  AppError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  rateLimited,
  unauthorized,
} from './contract';
