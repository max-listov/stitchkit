/**
 * Apple Sign-In OIDC verification, client-secret JWT signing, code exchange,
 * and token revocation in an isolated optional-peer leaf (`jose >= 6.1.0`).
 *
 * Returns verified provider identity only; database persistence, account
 * linking, sessions, and UI remain application policy (PRINCIPLES I4, I7, I12).
 * Keeps `jose` types internal so published declarations stay peer-free.
 */
import { createHash } from 'node:crypto';
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  importPKCS8,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
  jwtVerify,
  SignJWT,
} from 'jose';
import { readBoundedText } from '../internal/bounded-body';
import { assertTimerMs } from '../internal/deadline';
import {
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
} from '../internal/positive-integer';
import { secretsEqual } from '../internal/secret-equal';
import { isRecord, transportResult } from '../internal/typed';
import {
  AppleEndpointRefusal,
  type AppleOidcClient,
  type AppleOidcClientConfig,
  AppleOidcError,
  type AppleOidcFetch,
  type AppleOidcIdentity,
  type AppleOidcSigningConfig,
  type AppleTokenResponse,
  type ExchangeAppleAuthorizationCodeInput,
  type RevokeAppleTokenInput,
  type VerifyAppleIdTokenInput,
} from './apple-types';

const DEFAULT_ISSUER = 'https://appleid.apple.com';
const DEFAULT_JWKS_URI = 'https://appleid.apple.com/auth/keys';
const DEFAULT_TOKEN_ENDPOINT = 'https://appleid.apple.com/auth/token';
const DEFAULT_REVOKE_ENDPOINT = 'https://appleid.apple.com/auth/revoke';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_CLIENT_SECRET_TTL_SECONDS = 300;
/** Apple caps client-secret JWT lifetimes at 6 months (15 552 000 s = 180 days). */
const MAX_APPLE_CLIENT_SECRET_TTL_SECONDS = 15_552_000;
const DEFAULT_CLOCK_TOLERANCE_SECONDS = 60;
const MAX_CLOCK_TOLERANCE_SECONDS = 300;
const MAX_REFUSAL_BYTES = 8 * 1024;
/** OAuth error codes (RFC 6749, section 5.2) are written in these characters. */
const OAUTH_ERROR_CODE = /^[a-z_]{1,64}$/;
/** Refusals of our own key and settings, not of what the person brought. */
const OWN_FAULTS: readonly (string | undefined)[] = [
  'invalid_client',
  'unauthorized_client',
];
const DEFAULT_ALLOWED_ALGORITHMS: readonly [string, ...string[]] = ['RS256'];
const DEFAULT_SIGNING_ALGORITHM = 'ES256';

interface ResolvedAppleClientConfig {
  readonly audiences: readonly string[];
  readonly issuer: string;
  readonly allowedAlgorithms: string[];
  readonly maxTokenAgeSeconds: number | undefined;
  readonly clockToleranceSeconds: number;
  readonly tokenEndpoint: string;
  readonly revokeEndpoint: string;
  readonly timeoutMs: number;
  readonly signing: AppleOidcSigningConfig | undefined;
  readonly fetcher: AppleOidcFetch;
  readonly jwks: JWTVerifyGetKey;
}

function assertAsymmetricAlgorithm(alg: string, label: string): string {
  const trimmed = alg.trim();
  if (
    trimmed.length === 0 ||
    trimmed.toLowerCase() === 'none' ||
    trimmed.toUpperCase().startsWith('HS')
  ) {
    throw new AppleOidcError('MISCONFIGURED', {
      cause: new Error(
        `[stitchkit] ${label} must be an asymmetric algorithm (got ${JSON.stringify(alg)})`,
      ),
    });
  }
  return trimmed;
}

function parseAppleBooleanClaim(value: unknown): boolean | undefined {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

function assertHttpUrl(raw: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (cause) {
    throw new AppleOidcError('MISCONFIGURED', {
      cause: new Error(`[stitchkit] ${label} is not a valid URL`, { cause }),
    });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AppleOidcError('MISCONFIGURED', {
      cause: new Error(`[stitchkit] ${label} must use http: or https:`),
    });
  }
  return parsed;
}

const UPSTREAM_SYSCALL_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

function isUpstreamJoseFailure(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!isRecord(error)) return false;
  const name = typeof error.name === 'string' ? error.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const code = typeof error.code === 'string' ? error.code : '';
  if (
    code === 'ERR_JWKS_TIMEOUT' ||
    code === 'ERR_JWKS_MULTIPLE_MATCHING_KEYS' ||
    code === 'ERR_JOSE_GENERIC' ||
    UPSTREAM_SYSCALL_CODES.has(code) ||
    code.startsWith('UND_ERR_')
  ) {
    return true;
  }
  if (isRecord(error.cause)) {
    const causeCode = typeof error.cause.code === 'string' ? error.cause.code : '';
    if (UPSTREAM_SYSCALL_CODES.has(causeCode) || causeCode.startsWith('UND_ERR_')) {
      return true;
    }
  }
  return false;
}

function resolveAppleConfig(config: AppleOidcClientConfig): ResolvedAppleClientConfig {
  if (
    !Array.isArray(config.audiences) ||
    config.audiences.length === 0 ||
    config.audiences.some((a) => !a)
  ) {
    throw new AppleOidcError('MISCONFIGURED');
  }
  const issuer = config.issuer ?? DEFAULT_ISSUER;
  if (!issuer) throw new AppleOidcError('MISCONFIGURED');
  const rawAlgs = config.allowedAlgorithms ?? DEFAULT_ALLOWED_ALGORITHMS;
  if (!Array.isArray(rawAlgs) || rawAlgs.length === 0)
    throw new AppleOidcError('MISCONFIGURED');
  const allowedAlgorithms = rawAlgs.map((alg, idx) =>
    assertAsymmetricAlgorithm(alg, `AppleOidcClientConfig.allowedAlgorithms[${idx}]`),
  );
  if (
    config.maxTokenAgeSeconds !== undefined &&
    !isPositiveSafeInteger(config.maxTokenAgeSeconds)
  ) {
    throw new AppleOidcError('MISCONFIGURED');
  }
  const clockToleranceSeconds =
    config.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS;
  if (
    !isNonNegativeSafeInteger(clockToleranceSeconds) ||
    clockToleranceSeconds > MAX_CLOCK_TOLERANCE_SECONDS
  ) {
    throw new AppleOidcError('MISCONFIGURED', {
      cause: new RangeError(
        `[stitchkit] AppleOidcClientConfig.clockToleranceSeconds must be an integer from 0 to ${MAX_CLOCK_TOLERANCE_SECONDS}`,
      ),
    });
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    assertTimerMs('AppleOidcClientConfig.timeoutMs', timeoutMs);
  } catch (cause) {
    throw new AppleOidcError('MISCONFIGURED', { cause });
  }
  const jwksUrl = assertHttpUrl(
    config.jwksUri ?? DEFAULT_JWKS_URI,
    'AppleOidcClientConfig.jwksUri',
  );
  const tokenEndpoint = assertHttpUrl(
    config.tokenEndpoint ?? DEFAULT_TOKEN_ENDPOINT,
    'AppleOidcClientConfig.tokenEndpoint',
  ).toString();
  const revokeEndpoint = assertHttpUrl(
    config.revokeEndpoint ?? DEFAULT_REVOKE_ENDPOINT,
    'AppleOidcClientConfig.revokeEndpoint',
  ).toString();
  if (config.signing) {
    const s = config.signing;
    if (!s.teamId || !s.clientId || !s.keyId || !s.privateKey)
      throw new AppleOidcError('MISCONFIGURED');
    assertAsymmetricAlgorithm(
      s.algorithm ?? DEFAULT_SIGNING_ALGORITHM,
      'AppleOidcClientConfig.signing.algorithm',
    );
    const ttl = s.ttlSeconds ?? DEFAULT_CLIENT_SECRET_TTL_SECONDS;
    if (!isPositiveSafeInteger(ttl) || ttl > MAX_APPLE_CLIENT_SECRET_TTL_SECONDS) {
      throw new AppleOidcError('MISCONFIGURED');
    }
  }
  const jwks = config.localJwks
    ? createLocalJWKSet(
        transportResult<JSONWebKeySet>(JSON.parse(JSON.stringify(config.localJwks))),
      )
    : createRemoteJWKSet(jwksUrl, { timeoutDuration: timeoutMs });
  return {
    audiences: [...config.audiences],
    issuer,
    allowedAlgorithms,
    maxTokenAgeSeconds: config.maxTokenAgeSeconds,
    clockToleranceSeconds,
    tokenEndpoint,
    revokeEndpoint,
    timeoutMs,
    signing: config.signing,
    fetcher: config.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    jwks,
  };
}

/** What Apple said when it refused; an answer that is not its JSON keeps its status. */
async function readRefusal(
  response: Response,
  signal: AbortSignal,
): Promise<AppleEndpointRefusal> {
  let error: string | undefined;
  try {
    const read = await readBoundedText(response, { maxBytes: MAX_REFUSAL_BYTES, signal });
    const body: unknown = read.kind === 'complete' ? JSON.parse(read.text) : undefined;
    if (
      isRecord(body) &&
      typeof body.error === 'string' &&
      OAUTH_ERROR_CODE.test(body.error)
    )
      error = body.error;
  } catch {
    // A page of a proxy, or a body that broke off: the status is what is left.
  }
  return new AppleEndpointRefusal(response.status, error);
}

async function postAppleForm(
  resolved: ResolvedAppleClientConfig,
  url: string,
  params: URLSearchParams,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), resolved.timeoutMs);
  try {
    const response = await resolved.fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: params,
      signal: controller.signal,
    });
    if (!response.ok) {
      const cause = await readRefusal(response, controller.signal);
      if (cause.status === 429 || cause.status >= 500)
        throw new AppleOidcError('UPSTREAM_UNAVAILABLE', { cause });
      throw new AppleOidcError(
        OWN_FAULTS.includes(cause.error) ? 'MISCONFIGURED' : 'INVALID_CREDENTIAL',
        { cause },
      );
    }
    return response;
  } catch (cause) {
    if (cause instanceof AppleOidcError) throw cause;
    throw new AppleOidcError('UPSTREAM_UNAVAILABLE', { cause });
  } finally {
    clearTimeout(timer);
  }
}

async function verifyAppleIdToken(
  resolved: ResolvedAppleClientConfig,
  input: VerifyAppleIdTokenInput,
): Promise<AppleOidcIdentity> {
  if (!input.idToken) throw new AppleOidcError('INVALID_CREDENTIAL');
  if (input.rawNonce !== undefined && input.expectedNonce !== undefined) {
    throw new AppleOidcError('MISCONFIGURED');
  }
  let payload: Record<string, unknown>;
  try {
    const verified = await jwtVerify(input.idToken, resolved.jwks, {
      issuer: resolved.issuer,
      audience: [...resolved.audiences],
      algorithms: resolved.allowedAlgorithms,
      clockTolerance: resolved.clockToleranceSeconds,
      ...(resolved.maxTokenAgeSeconds !== undefined
        ? { maxTokenAge: resolved.maxTokenAgeSeconds }
        : {}),
    });
    payload = verified.payload;
  } catch (cause) {
    if (cause instanceof AppleOidcError) throw cause;
    throw new AppleOidcError(
      isUpstreamJoseFailure(cause) ? 'UPSTREAM_UNAVAILABLE' : 'INVALID_CREDENTIAL',
      { cause },
    );
  }
  const sub = payload.sub;
  if (typeof sub !== 'string' || sub.length === 0)
    throw new AppleOidcError('INVALID_CREDENTIAL');
  const rawAud = payload.aud;
  const matchedAudience =
    typeof rawAud === 'string'
      ? rawAud
      : Array.isArray(rawAud)
        ? rawAud.find(
            (item): item is string =>
              typeof item === 'string' && resolved.audiences.includes(item),
          )
        : undefined;
  if (!matchedAudience) throw new AppleOidcError('INVALID_CREDENTIAL');
  if (input.rawNonce !== undefined || input.expectedNonce !== undefined) {
    const tokenNonce = payload.nonce;
    if (typeof tokenNonce !== 'string' || tokenNonce.length === 0) {
      throw new AppleOidcError('INVALID_CREDENTIAL');
    }
    const expected =
      input.rawNonce !== undefined
        ? createHash('sha256').update(input.rawNonce, 'utf8').digest('hex')
        : input.expectedNonce;
    if (expected === undefined || !secretsEqual(tokenNonce, expected)) {
      throw new AppleOidcError('INVALID_CREDENTIAL');
    }
  }
  const email =
    typeof payload.email === 'string' && payload.email.length > 0
      ? payload.email
      : undefined;
  const emailVerified = parseAppleBooleanClaim(payload.email_verified);
  const isPrivateEmail = parseAppleBooleanClaim(payload.is_private_email);
  const issuedAt = typeof payload.iat === 'number' ? payload.iat : undefined;
  const expiresAt = typeof payload.exp === 'number' ? payload.exp : undefined;
  return {
    subject: sub,
    audience: matchedAudience,
    ...(email !== undefined ? { email } : {}),
    ...(emailVerified !== undefined ? { emailVerified } : {}),
    ...(isPrivateEmail !== undefined ? { isPrivateEmail } : {}),
    ...(issuedAt !== undefined ? { issuedAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

async function signAppleClientSecret(
  resolved: ResolvedAppleClientConfig,
  options?: {
    readonly clientId?: string;
    readonly ttlSeconds?: number;
    readonly nowSeconds?: number;
  },
): Promise<string> {
  const signing = resolved.signing;
  if (!signing) throw new AppleOidcError('MISCONFIGURED');
  const clientId = options?.clientId ?? signing.clientId;
  if (!clientId) throw new AppleOidcError('MISCONFIGURED');
  const ttlSeconds =
    options?.ttlSeconds ?? signing.ttlSeconds ?? DEFAULT_CLIENT_SECRET_TTL_SECONDS;
  if (
    !isPositiveSafeInteger(ttlSeconds) ||
    ttlSeconds > MAX_APPLE_CLIENT_SECRET_TTL_SECONDS
  ) {
    throw new AppleOidcError('MISCONFIGURED');
  }
  const alg = assertAsymmetricAlgorithm(
    signing.algorithm ?? DEFAULT_SIGNING_ALGORITHM,
    'AppleOidcClientConfig.signing.algorithm',
  );
  const iat = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const key = await importPKCS8(signing.privateKey, alg);
  return new SignJWT({})
    .setProtectedHeader({ alg, kid: signing.keyId })
    .setIssuer(signing.teamId)
    .setSubject(clientId)
    .setAudience(resolved.issuer)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ttlSeconds)
    .sign(key);
}

/**
 * Create an Apple Sign-In OIDC client backed by `jose >= 6.1.0` with
 * configurable asymmetric algorithm allowlists, constant-time nonce checks,
 * client-secret JWT generation, authorization code exchange, and revocation.
 */
export function createAppleOidcClient(config: AppleOidcClientConfig): AppleOidcClient {
  const resolved = resolveAppleConfig(config);

  async function exchangeAuthorizationCode(
    input: ExchangeAppleAuthorizationCodeInput,
  ): Promise<AppleTokenResponse> {
    if (!input.code) throw new AppleOidcError('INVALID_CREDENTIAL');
    const clientId =
      input.clientId ?? resolved.signing?.clientId ?? resolved.audiences[0];
    if (!clientId) throw new AppleOidcError('MISCONFIGURED');
    const clientSecret =
      input.clientSecret ?? (await signAppleClientSecret(resolved, { clientId }));
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      client_id: clientId,
      client_secret: clientSecret,
    });
    if (input.redirectUri) params.set('redirect_uri', input.redirectUri);
    const response = await postAppleForm(resolved, resolved.tokenEndpoint, params);
    let body: unknown;
    try {
      body = await response.json();
    } catch (cause) {
      throw new AppleOidcError('UPSTREAM_UNAVAILABLE', { cause });
    }
    if (
      !isRecord(body) ||
      typeof body.access_token !== 'string' ||
      typeof body.token_type !== 'string' ||
      typeof body.expires_in !== 'number' ||
      !Number.isFinite(body.expires_in) ||
      body.expires_in < 0
    ) {
      throw new AppleOidcError('UPSTREAM_UNAVAILABLE');
    }
    return {
      accessToken: body.access_token,
      tokenType: body.token_type,
      expiresIn: body.expires_in,
      ...(typeof body.refresh_token === 'string'
        ? { refreshToken: body.refresh_token }
        : {}),
      ...(typeof body.id_token === 'string' ? { idToken: body.id_token } : {}),
    };
  }

  async function revokeToken(input: RevokeAppleTokenInput): Promise<void> {
    if (!input.token) throw new AppleOidcError('INVALID_CREDENTIAL');
    const clientId =
      input.clientId ?? resolved.signing?.clientId ?? resolved.audiences[0];
    if (!clientId) throw new AppleOidcError('MISCONFIGURED');
    const clientSecret =
      input.clientSecret ?? (await signAppleClientSecret(resolved, { clientId }));
    const params = new URLSearchParams({
      token: input.token,
      client_id: clientId,
      client_secret: clientSecret,
    });
    if (input.tokenTypeHint) params.set('token_type_hint', input.tokenTypeHint);
    await postAppleForm(resolved, resolved.revokeEndpoint, params);
  }

  return {
    verifyIdToken: (input) => verifyAppleIdToken(resolved, input),
    createClientSecret: (options) => signAppleClientSecret(resolved, options),
    exchangeAuthorizationCode,
    revokeToken,
  };
}
