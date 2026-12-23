/**
 * Versioned HMAC-SHA256 signed JSON tokens with Zod validation, purpose-isolated
 * HKDF key derivation, verify-before-parse decoding, zero-downtime secret rotation,
 * and a `defineSignedCookie` composition over `defineCookie`.
 */
import type { z } from 'zod';
import {
  assertNonNegativeSafeInteger,
  assertPositiveSafeInteger,
} from '../../internal/positive-integer';
import { safeJsonParse } from '../../internal/safe-json';
import { isRecord } from '../../internal/typed';
import { type CookieOptions, defineCookie } from '../middleware/cookies';
import {
  assertSafeLabel,
  decodeBase64UrlStrict,
  deriveHkdfKey,
  encodeBase64UrlFast,
  hmacSha256Bytes,
  normalizeSecretBytes,
  type SecretInput,
  timingSafeBytesEqual,
} from './crypto-shared';

const PRIMITIVE_TAG = 'stitchkit:signed-token:v1';
const TOKEN_VERSION = 'v1';
const DEFAULT_MAX_TOKEN_BYTES = 8_192;
const MAC_BYTES = 32;

const encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** Failure reasons returned by {@link SignedTokenCodec.verify}. */
export type SignedTokenRefusalReason =
  | 'malformed'
  | 'unsupported_version'
  | 'invalid_signature'
  | 'expired'
  | 'invalid_payload';

/** Discriminated verification outcome returned by {@link SignedTokenCodec.verify}. */
export type SignedTokenVerifyResult<TPayload> =
  | {
      readonly ok: true;
      readonly payload: TPayload;
      readonly issuedAt: number;
      readonly expiresAt: number;
      /** `true` when verified using one of `previousSecrets`, signalling lazy re-issue. */
      readonly rotated: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: SignedTokenRefusalReason;
    };

/** Configuration for {@link createSignedTokenCodec}. */
export interface SignedTokenCodecConfig<TPayload> {
  /** Mandatory domain-separation purpose bound into HKDF key derivation. */
  readonly purpose: string;
  /** Zod schema validating the decoded payload on both `sign` and `verify`. */
  readonly schema: z.ZodType<TPayload>;
  /** Active master secret (at least 32 bytes). */
  readonly secret: SecretInput;
  /** Optional retired secrets accepted during `verify` for zero-downtime rotation. */
  readonly previousSecrets?: readonly SecretInput[];
  /** Default token lifetime in whole positive seconds. */
  readonly ttlSeconds: number;
  /** Maximum accepted serialized token byte length (default 8192). */
  readonly maxTokenBytes?: number;
  /** Clock-skew tolerance in whole non-negative seconds (default 0). */
  readonly clockSkewSeconds?: number;
  /** Optional millisecond clock for deterministic tests (default `Date.now`). */
  readonly now?: () => number;
}

/** Signed payload token codec returned by {@link createSignedTokenCodec}. */
export interface SignedTokenCodec<TPayload> {
  /** Validate and sign `payload` into a versioned `v1.<payload>.<mac>` token. */
  sign(payload: TPayload, options?: { readonly ttlSeconds?: number }): string;
  /** Verify MAC first, then decode and validate expiry and Zod schema. */
  verify(token: string): SignedTokenVerifyResult<TPayload>;
}

/** Configuration for {@link defineSignedCookie}. */
export interface SignedCookieConfig<TPayload>
  extends SignedTokenCodecConfig<TPayload>,
    Omit<CookieOptions, 'maxAge'> {
  /** Cookie name (enforces `__Host-` invariants via `defineCookie`). */
  readonly name: string;
}

/** Verification outcome for {@link SignedCookieDef.verify}, including `'missing'`. */
export type SignedCookieVerifyResult<TPayload> =
  | SignedTokenVerifyResult<TPayload>
  | { readonly ok: false; readonly reason: 'missing' };

/** Signed HTTP cookie handle returned by {@link defineSignedCookie}. */
export interface SignedCookieDef<TPayload> {
  /** Read and verify the signed cookie, returning its typed payload or `undefined`. */
  get(req: Request): TPayload | undefined;
  /** Read and verify the signed cookie, returning the full discriminated verdict. */
  verify(req: Request): SignedCookieVerifyResult<TPayload>;
  /** Sign `payload` and format a `Set-Cookie` header value with baked-in options and `Max-Age`. */
  set(payload: TPayload, options?: { readonly ttlSeconds?: number }): string;
  /** Build a `Set-Cookie` header value that clears this cookie. */
  clear(): string;
}

function assertPositiveTtlSeconds(ttlSeconds: number, label: string): number {
  assertPositiveSafeInteger(`[stitchkit] ${label}`, ttlSeconds, RangeError, {
    absent: 'refused',
  });
  return ttlSeconds;
}

/**
 * Create a versioned HMAC-SHA256 JSON token codec (`v1.<payload>.<mac>`) that
 * binds version and purpose cryptographically, verifies MAC before JSON/Zod
 * parsing, enforces mandatory TTL, and supports zero-downtime secret rotation.
 */
export function createSignedTokenCodec<TPayload>(
  config: SignedTokenCodecConfig<TPayload>,
): SignedTokenCodec<TPayload> {
  const purpose = assertSafeLabel(config.purpose, 'SignedTokenCodecConfig.purpose');
  const defaultTtlSeconds = assertPositiveTtlSeconds(
    config.ttlSeconds,
    'SignedTokenCodecConfig.ttlSeconds',
  );
  const maxTokenBytes = config.maxTokenBytes ?? DEFAULT_MAX_TOKEN_BYTES;
  assertPositiveSafeInteger('SignedTokenCodecConfig.maxTokenBytes', maxTokenBytes);

  const clockSkewSeconds = config.clockSkewSeconds ?? 0;
  assertNonNegativeSafeInteger(
    '[stitchkit] SignedTokenCodecConfig.clockSkewSeconds',
    clockSkewSeconds,
    RangeError,
    { absent: 'refused' },
  );

  const now = config.now ?? (() => Date.now());
  const activeKey = deriveHkdfKey(
    normalizeSecretBytes(config.secret, 'SignedTokenCodecConfig.secret'),
    PRIMITIVE_TAG,
    purpose,
    32,
  );
  const previousKeys = (config.previousSecrets ?? []).map((secret, index) =>
    deriveHkdfKey(
      normalizeSecretBytes(secret, `SignedTokenCodecConfig.previousSecrets[${index}]`),
      PRIMITIVE_TAG,
      purpose,
      32,
    ),
  );

  function sign(payload: TPayload, options?: { readonly ttlSeconds?: number }): string {
    const validated = config.schema.parse(payload);
    const ttlSeconds =
      options?.ttlSeconds !== undefined
        ? assertPositiveTtlSeconds(options.ttlSeconds, 'SignedTokenCodec.sign ttlSeconds')
        : defaultTtlSeconds;
    const issuedAt = Math.floor(now() / 1000);
    const expiresAt = issuedAt + ttlSeconds;
    const envelope = JSON.stringify({ iat: issuedAt, exp: expiresAt, data: validated });
    const payloadB64 = encodeBase64UrlFast(encoder.encode(envelope));
    const signingInput = `${TOKEN_VERSION}.${payloadB64}`;
    const mac = encodeBase64UrlFast(hmacSha256Bytes(activeKey, signingInput));
    const token = `${signingInput}.${mac}`;
    if (token.length > maxTokenBytes) {
      throw new RangeError(
        `[stitchkit] signed token exceeds maxTokenBytes (${token.length} > ${maxTokenBytes})`,
      );
    }
    return token;
  }

  function verify(token: string): SignedTokenVerifyResult<TPayload> {
    if (typeof token !== 'string' || token.length === 0 || token.length > maxTokenBytes) {
      return { ok: false, reason: 'malformed' };
    }
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { ok: false, reason: 'malformed' };
    }
    const [version, payloadB64, macB64] = parts;
    if (!version || !payloadB64 || !macB64) {
      return { ok: false, reason: 'malformed' };
    }
    if (version !== TOKEN_VERSION) {
      return { ok: false, reason: 'unsupported_version' };
    }

    let providedMac: Uint8Array;
    try {
      providedMac = decodeBase64UrlStrict(macB64);
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    if (providedMac.byteLength !== MAC_BYTES) {
      return { ok: false, reason: 'malformed' };
    }

    // Verify MAC before decoding or parsing JSON/Zod (verify-before-parse).
    const signingInput = `${version}.${payloadB64}`;
    let matched = false;
    let rotated = false;
    if (timingSafeBytesEqual(providedMac, hmacSha256Bytes(activeKey, signingInput))) {
      matched = true;
    } else {
      for (const previousKey of previousKeys) {
        if (
          timingSafeBytesEqual(providedMac, hmacSha256Bytes(previousKey, signingInput))
        ) {
          matched = true;
          rotated = true;
          break;
        }
      }
    }
    if (!matched) {
      return { ok: false, reason: 'invalid_signature' };
    }

    let decoded: unknown;
    try {
      const rawBytes = decodeBase64UrlStrict(payloadB64);
      decoded = safeJsonParse(utf8Decoder.decode(rawBytes));
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    if (!isRecord(decoded)) {
      return { ok: false, reason: 'malformed' };
    }
    const iat = decoded.iat;
    const exp = decoded.exp;
    if (
      typeof iat !== 'number' ||
      !Number.isFinite(iat) ||
      typeof exp !== 'number' ||
      !Number.isFinite(exp) ||
      exp < iat
    ) {
      return { ok: false, reason: 'malformed' };
    }

    const nowSec = now() / 1000;
    if (nowSec > exp + clockSkewSeconds) {
      return { ok: false, reason: 'expired' };
    }

    const parsed = config.schema.safeParse(decoded.data);
    if (!parsed.success) {
      return { ok: false, reason: 'invalid_payload' };
    }
    return {
      ok: true,
      payload: parsed.data,
      issuedAt: iat,
      expiresAt: exp,
      rotated,
    };
  }

  return { sign, verify };
}

/**
 * Define a signed HTTP cookie backed by {@link createSignedTokenCodec} and
 * {@link defineCookie}. Defaults to `httpOnly: true` and `duplicates: 'reject'`,
 * enforces `__Host-` invariants, and binds the cookie name into HKDF key derivation
 * so values cannot be swapped across cookies sharing a secret.
 */
export function defineSignedCookie<TPayload>(
  config: SignedCookieConfig<TPayload>,
): SignedCookieDef<TPayload> {
  const {
    name,
    purpose,
    schema,
    secret,
    previousSecrets,
    ttlSeconds,
    maxTokenBytes,
    clockSkewSeconds,
    now,
    ...cookieOptions
  } = config;
  const safePurpose = assertSafeLabel(purpose, 'SignedCookieConfig.purpose');
  const cookie = defineCookie({
    ...cookieOptions,
    name,
    httpOnly: cookieOptions.httpOnly ?? true,
    duplicates: cookieOptions.duplicates ?? 'reject',
    maxAge: ttlSeconds,
  });
  const codec = createSignedTokenCodec({
    purpose: `cookie:${name}:${safePurpose}`,
    schema,
    secret,
    ...(previousSecrets !== undefined ? { previousSecrets } : {}),
    ttlSeconds,
    ...(maxTokenBytes !== undefined ? { maxTokenBytes } : {}),
    ...(clockSkewSeconds !== undefined ? { clockSkewSeconds } : {}),
    ...(now !== undefined ? { now } : {}),
  });

  function verify(req: Request): SignedCookieVerifyResult<TPayload> {
    const raw = cookie.get(req);
    if (raw === undefined) {
      return { ok: false, reason: 'missing' };
    }
    return codec.verify(raw);
  }

  function get(req: Request): TPayload | undefined {
    const result = verify(req);
    return result.ok ? result.payload : undefined;
  }

  function set(payload: TPayload, options?: { readonly ttlSeconds?: number }): string {
    const token = codec.sign(payload, options);
    if (options?.ttlSeconds !== undefined) {
      const customCookie = defineCookie({
        ...cookieOptions,
        name,
        httpOnly: cookieOptions.httpOnly ?? true,
        duplicates: cookieOptions.duplicates ?? 'reject',
        maxAge: options.ttlSeconds,
      });
      return customCookie.set(token);
    }
    return cookie.set(token);
  }

  return {
    get,
    verify,
    set,
    clear: () => cookie.clear(),
  };
}
