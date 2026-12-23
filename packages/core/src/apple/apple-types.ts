/**
 * Public types and error class for `stitchkit/apple`.
 * Kept peer-free (no `jose` type leakage in published declarations).
 */

/** Error codes raised by {@link AppleOidcError}. */
export type AppleOidcErrorCode =
  | 'MISCONFIGURED'
  | 'INVALID_CREDENTIAL'
  | 'UPSTREAM_UNAVAILABLE';

const ERROR_MESSAGES: Record<AppleOidcErrorCode, string> = {
  MISCONFIGURED: 'Apple OIDC is not configured correctly.',
  INVALID_CREDENTIAL: 'The Apple credential is invalid.',
  UPSTREAM_UNAVAILABLE: 'Apple identity verification is temporarily unavailable.',
};

/** Typed error raised by `stitchkit/apple` operations. */
export class AppleOidcError extends Error {
  readonly code: AppleOidcErrorCode;
  readonly retryable: boolean;

  constructor(code: AppleOidcErrorCode, options?: ErrorOptions) {
    super(ERROR_MESSAGES[code], options);
    this.name = 'AppleOidcError';
    this.code = code;
    this.retryable = code === 'UPSTREAM_UNAVAILABLE';
  }
}

/**
 * What Apple answered when it refused, as the `cause` of an {@link AppleOidcError}. It never holds
 * the token, the code or the client secret that was sent.
 */
export class AppleEndpointRefusal extends Error {
  constructor(
    readonly status: number,
    /** Apple's own code, such as `invalid_grant`; `undefined` when the answer named none. */
    readonly error: string | undefined,
  ) {
    super(`Apple answered ${status}${error === undefined ? '' : ` ${error}`}`);
    this.name = 'AppleEndpointRefusal';
  }
}

/** Verified Apple OIDC identity returned by {@link AppleOidcClient.verifyIdToken}. */
export interface AppleOidcIdentity {
  /** Stable Apple user subject (`sub`). */
  readonly subject: string;
  /** Optional email address (not guaranteed on every Apple Sign-In token). */
  readonly email?: string;
  /** Parsed `email_verified` claim (normalizes Apple boolean and `'true'`/`'false'` strings). */
  readonly emailVerified?: boolean;
  /** Parsed `is_private_email` claim (normalizes Apple boolean and `'true'`/`'false'` strings). */
  readonly isPrivateEmail?: boolean;
  /** Audience (`aud`) matched against configured `audiences`. */
  readonly audience: string;
  /** Token issued-at Unix timestamp in seconds, when present. */
  readonly issuedAt?: number;
  /** Token expiration Unix timestamp in seconds, when present. */
  readonly expiresAt?: number;
}

/** Local JSON Web Key Set object accepted by {@link AppleOidcClientConfig.localJwks} for offline tests. */
export interface AppleOidcLocalJwks {
  readonly keys: readonly Record<string, unknown>[];
}

/** Client-secret JWT signing credentials for Apple token exchange and revocation. */
export interface AppleOidcSigningConfig {
  /** 10-character Apple Developer Team ID (`iss`). */
  readonly teamId: string;
  /** Default Apple Service ID or App Bundle ID (`sub`). */
  readonly clientId: string;
  /** Apple Sign-In Key ID (`kid`). */
  readonly keyId: string;
  /** PEM-encoded PKCS#8 private key. */
  readonly privateKey: string;
  /** Asymmetric JWS algorithm (default `'ES256'`; refuses `'none'` and `HS*`). */
  readonly algorithm?: string;
  /** Default client secret lifetime in whole seconds (default 300, max 15552000). */
  readonly ttlSeconds?: number;
}

/** Fetch function signature accepted by {@link AppleOidcClientConfig.fetch}. */
export type AppleOidcFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Configuration for {@link createAppleOidcClient}. */
export interface AppleOidcClientConfig {
  /** Non-empty allowlist of expected `aud` values (e.g. bundle ID and web Service ID). */
  readonly audiences: readonly [string, ...string[]];
  /** Expected `iss` claim (default `'https://appleid.apple.com'`). */
  readonly issuer?: string;
  /** Allowed asymmetric JWS algorithms (default `['RS256']`; refuses `'none'` and `HS*`). */
  readonly allowedAlgorithms?: readonly [string, ...string[]];
  /** Optional maximum ID token age (`iat`) in whole positive seconds. */
  readonly maxTokenAgeSeconds?: number;
  /**
   * How far this machine's clock may differ from Apple's, in whole seconds, when `exp`, `nbf` and
   * the age of a token are checked. Default 60, at most 300; `0` allows no difference.
   */
  readonly clockToleranceSeconds?: number;
  /** Remote JWKS URI (default `'https://appleid.apple.com/auth/keys'`). */
  readonly jwksUri?: string;
  /** Optional local JWKS for deterministic offline verification without network access. */
  readonly localJwks?: AppleOidcLocalJwks;
  /** Optional ES256 client-secret signing configuration for token exchange and revocation. */
  readonly signing?: AppleOidcSigningConfig;
  /** Token endpoint URI (default `'https://appleid.apple.com/auth/token'`). */
  readonly tokenEndpoint?: string;
  /** Token revocation endpoint URI (default `'https://appleid.apple.com/auth/revoke'`). */
  readonly revokeEndpoint?: string;
  /** Network timeout in milliseconds for JWKS, exchange, and revoke calls (default 10000). */
  readonly timeoutMs?: number;
  /** Optional custom fetch function for token exchange and revocation. */
  readonly fetch?: AppleOidcFetch;
}

/** Input passed to {@link AppleOidcClient.verifyIdToken}. */
export type VerifyAppleIdTokenInput =
  | {
      readonly idToken: string;
      /** Unhashed nonce: hashed with SHA-256 (lowercase hex) and compared via `secretsEqual` (native iOS flow). */
      readonly rawNonce: string;
      readonly expectedNonce?: undefined;
    }
  | {
      readonly idToken: string;
      readonly rawNonce?: undefined;
      /** Exact nonce string expected verbatim in the token's `nonce` claim via `secretsEqual` (Web OIDC flow). */
      readonly expectedNonce: string;
    }
  | {
      readonly idToken: string;
      readonly rawNonce?: undefined;
      readonly expectedNonce?: undefined;
    };

/** Input passed to {@link AppleOidcClient.exchangeAuthorizationCode}. */
export interface ExchangeAppleAuthorizationCodeInput {
  readonly code: string;
  readonly redirectUri?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
}

/** Verified response returned by {@link AppleOidcClient.exchangeAuthorizationCode}. */
export interface AppleTokenResponse {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly expiresIn: number;
  readonly refreshToken?: string;
  readonly idToken?: string;
}

/** Input passed to {@link AppleOidcClient.revokeToken}. */
export interface RevokeAppleTokenInput {
  readonly token: string;
  readonly tokenTypeHint?: 'refresh_token' | 'access_token';
  readonly clientId?: string;
  readonly clientSecret?: string;
}

/** Apple OIDC client returned by {@link createAppleOidcClient}. */
export interface AppleOidcClient {
  /** Verify an Apple ID token against JWKS, issuer, audience, algorithm allowlist, and optional nonce. */
  verifyIdToken(input: VerifyAppleIdTokenInput): Promise<AppleOidcIdentity>;
  /** Generate a short-lived signed Apple client secret JWT. */
  createClientSecret(options?: {
    readonly clientId?: string;
    readonly ttlSeconds?: number;
    readonly nowSeconds?: number;
  }): Promise<string>;
  /** Exchange an Apple authorization code at the Apple token endpoint. */
  exchangeAuthorizationCode(
    input: ExchangeAppleAuthorizationCodeInput,
  ): Promise<AppleTokenResponse>;
  /** Revoke an Apple refresh or access token at the Apple revocation endpoint. */
  revokeToken(input: RevokeAppleTokenInput): Promise<void>;
}
