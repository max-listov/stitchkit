/**
 * Server-side OAuth authorization transaction stored in a signed one-shot HTTP
 * cookie with PKCE S256, constant-time `state` verification, safe internal
 * `returnTo` validation, and optional Zod-validated context.
 *
 * Keeps `stitchkit/oauth` strictly browser-only while sharing one PKCE and
 * `safeInternalReturnPath` implementation through `internal/` (PRINCIPLES I6, I8).
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { deriveCodeChallenge } from '../../internal/pkce';
import { safeInternalReturnPath } from '../../internal/return-path';
import { secretsEqual } from '../../internal/secret-equal';
import { transportResult } from '../../internal/typed';
import type { CookieOptions } from '../middleware/cookies';
import { encodeBase64UrlFast, type SecretInput } from './crypto-shared';
import { defineSignedCookie, type SignedTokenRefusalReason } from './signed-token';

const DEFAULT_TTL_SECONDS = 600;
const MAX_RETURN_TO_LENGTH = 2_048;

/** Configuration for {@link createOAuthTransactionCookie}. */
export interface OAuthTransactionCookieConfig<TContext = undefined> {
  /** Signed cookie name (e.g. `'__Host-oauth_tx'`). */
  readonly cookieName: string;
  /** Active master secret (at least 32 bytes). */
  readonly secret: SecretInput;
  /** Optional retired secrets accepted during `consume` for zero-downtime rotation. */
  readonly previousSecrets?: readonly SecretInput[];
  /** Domain-separation purpose (default `'oauth-transaction'`). */
  readonly purpose?: string;
  /** Transaction lifetime in whole positive seconds (default 600 = 10 min). */
  readonly ttlSeconds?: number;
  /** Trusted fallback internal path when `returnTo` is missing, unsafe, or oversized (default `'/'`). */
  readonly defaultReturnTo?: string;
  /** Optional Zod schema validating application-specific transaction context. */
  readonly contextSchema?: z.ZodType<TContext>;
  /** Cookie attributes (`SameSite` defaults to `'Lax'`; `'None'` requires `secure: true` for `form_post`). */
  readonly cookie?: Omit<CookieOptions, 'maxAge'>;
  /** Optional millisecond clock for deterministic tests (default `Date.now`). */
  readonly now?: () => number;
}

/** Input passed to {@link OAuthTransactionCookie.begin}. */
export interface BeginOAuthTransactionInput<TContext = undefined> {
  /** Candidate internal path to redirect back to after login (sanitized via `safeInternalReturnPath`). */
  readonly returnTo?: string | null;
  /** Optional application-specific context validated against `contextSchema`. */
  readonly context?: TContext;
}

/** Result returned by {@link OAuthTransactionCookie.begin}. */
export interface BeginOAuthTransactionResult {
  /** Random 256-bit OAuth `state` parameter to include in the authorization URL. */
  readonly state: string;
  /** Random 256-bit OIDC `nonce` parameter to include in the authorization URL. */
  readonly nonce: string;
  /** PKCE S256 `code_verifier` stored inside the signed cookie. */
  readonly codeVerifier: string;
  /** PKCE S256 `code_challenge` derived from `codeVerifier` for the authorization URL. */
  readonly codeChallenge: string;
  /** Sanitized internal `returnTo` path stored in the cookie. */
  readonly returnTo: string;
  /** `Set-Cookie` header value to attach to the redirect response. */
  readonly setCookie: string;
}

/** Failure reasons returned by {@link OAuthTransactionCookie.consume}. */
export type OAuthTransactionRefusalReason =
  | 'missing'
  | SignedTokenRefusalReason
  | 'state_mismatch';

/** Discriminated result returned by {@link OAuthTransactionCookie.consume}. */
export type OAuthTransactionConsumeResult<TContext = undefined> =
  | {
      readonly ok: true;
      /** One-shot `Set-Cookie` clearing header — always attach to the callback response. */
      readonly clearCookie: string;
      readonly codeVerifier: string;
      readonly nonce: string;
      readonly returnTo: string;
      readonly context: TContext;
      readonly rotated: boolean;
    }
  | {
      readonly ok: false;
      /** One-shot `Set-Cookie` clearing header — attach on failure too so stale cookies do not linger. */
      readonly clearCookie: string;
      readonly reason: OAuthTransactionRefusalReason;
    };

/** Server-side OAuth cookie transaction helper returned by {@link createOAuthTransactionCookie}. */
export interface OAuthTransactionCookie<TContext = undefined> {
  /** Mint `state`, `nonce`, PKCE S256 pair, and a signed `Set-Cookie` header. */
  begin(
    input?: BeginOAuthTransactionInput<TContext>,
  ): Promise<BeginOAuthTransactionResult>;
  /** Verify the signed cookie and `callbackState` in constant time, always returning a one-shot `clearCookie`. */
  consume(
    request: Request,
    callbackState: string,
  ): OAuthTransactionConsumeResult<TContext>;
  /** Build a `Set-Cookie` header value that clears the transaction cookie. */
  clear(): string;
}

function sanitizeReturnTo(
  candidate: string | null | undefined,
  fallback: string,
): string {
  if (typeof candidate !== 'string' || candidate.length > MAX_RETURN_TO_LENGTH) {
    return fallback;
  }
  return safeInternalReturnPath(candidate, fallback);
}

/**
 * Create a server-side OAuth transaction cookie helper with PKCE S256,
 * constant-time `state` matching, safe internal `returnTo` sanitization,
 * and one-shot clearing on consume.
 */
export function createOAuthTransactionCookie<TContext = undefined>(
  config: OAuthTransactionCookieConfig<TContext>,
): OAuthTransactionCookie<TContext> {
  const defaultReturnTo = config.defaultReturnTo ?? '/';
  if (
    defaultReturnTo.length === 0 ||
    defaultReturnTo.length > MAX_RETURN_TO_LENGTH ||
    safeInternalReturnPath(defaultReturnTo, '') !== defaultReturnTo
  ) {
    throw new TypeError(
      `[stitchkit] OAuthTransactionCookieConfig.defaultReturnTo must be a safe internal path starting with "/" (1..${MAX_RETURN_TO_LENGTH} chars)`,
    );
  }
  const sameSite = config.cookie?.sameSite ?? 'Lax';
  const secure =
    config.cookie?.secure ?? config.cookieName.toLowerCase().startsWith('__host-');
  if (sameSite === 'None' && !secure) {
    throw new Error(
      '[stitchkit] OAuthTransactionCookieConfig: `sameSite: "None"` requires `secure: true`.',
    );
  }

  const BasePayloadSchema = z
    .object({
      state: z.string().min(32),
      nonce: z.string().min(32),
      codeVerifier: z.string().min(32),
      returnTo: z.string().min(1).max(MAX_RETURN_TO_LENGTH),
      ...(config.contextSchema !== undefined ? { context: config.contextSchema } : {}),
    })
    .strict();

  const signedCookie = defineSignedCookie({
    name: config.cookieName,
    purpose: config.purpose ?? 'oauth-transaction',
    schema: BasePayloadSchema,
    secret: config.secret,
    ...(config.previousSecrets !== undefined
      ? { previousSecrets: config.previousSecrets }
      : {}),
    ttlSeconds: config.ttlSeconds ?? DEFAULT_TTL_SECONDS,
    ...(config.now !== undefined ? { now: config.now } : {}),
    ...config.cookie,
    httpOnly: config.cookie?.httpOnly ?? true,
    sameSite,
    secure,
    path: config.cookie?.path ?? '/',
    duplicates: config.cookie?.duplicates ?? 'reject',
  });

  async function begin(
    input?: BeginOAuthTransactionInput<TContext>,
  ): Promise<BeginOAuthTransactionResult> {
    const state = encodeBase64UrlFast(randomBytes(32));
    const nonce = encodeBase64UrlFast(randomBytes(32));
    const codeVerifier = encodeBase64UrlFast(randomBytes(32));
    const codeChallenge = await deriveCodeChallenge(codeVerifier);
    const returnTo = sanitizeReturnTo(input?.returnTo, defaultReturnTo);

    const payload =
      config.contextSchema !== undefined
        ? {
            state,
            nonce,
            codeVerifier,
            returnTo,
            context: config.contextSchema.parse(input?.context),
          }
        : {
            state,
            nonce,
            codeVerifier,
            returnTo,
          };

    const setCookie = signedCookie.set(payload);
    return {
      state,
      nonce,
      codeVerifier,
      codeChallenge,
      returnTo,
      setCookie,
    };
  }

  function consume(
    request: Request,
    callbackState: string,
  ): OAuthTransactionConsumeResult<TContext> {
    const clearCookie = signedCookie.clear();
    const verified = signedCookie.verify(request);
    if (!verified.ok) {
      return { ok: false, clearCookie, reason: verified.reason };
    }
    if (
      typeof callbackState !== 'string' ||
      callbackState.length === 0 ||
      !secretsEqual(verified.payload.state, callbackState)
    ) {
      return { ok: false, clearCookie, reason: 'state_mismatch' };
    }
    const returnTo = sanitizeReturnTo(verified.payload.returnTo, defaultReturnTo);
    const contextValue =
      config.contextSchema !== undefined && 'context' in verified.payload
        ? config.contextSchema.parse(verified.payload.context)
        : undefined;
    return {
      ok: true,
      clearCookie,
      codeVerifier: verified.payload.codeVerifier,
      nonce: verified.payload.nonce,
      returnTo,
      context: transportResult<TContext>(contextValue),
      rotated: verified.rotated,
    };
  }

  return {
    begin,
    consume,
    clear: () => signedCookie.clear(),
  };
}
