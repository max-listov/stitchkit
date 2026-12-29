/**
 * High-entropy opaque tokens and prefixed API keys with domain-separated
 * digest hashing and pre-database format validation.
 *
 * Enforces a hard 32-byte (256-bit) CSPRNG entropy floor so stored digests
 * retain a 128-bit post-quantum Grover security margin (PRINCIPLES I4, I12).
 * A token that is accepted once, within minutes, has a floor of 16 bytes: its
 * digest is worth nothing by the time anyone could search for it.
 */
import { randomBytes } from 'node:crypto';
import { secretsEqual } from '../../internal/secret-equal';
import { assertSafeLabel, encodeBase64UrlFast, shaDigestHex } from './crypto-shared';

/** Minimum CSPRNG byte length for opaque tokens and API keys (256 bits). */
export const MIN_OPAQUE_TOKEN_BYTES = 32;

/** Minimum CSPRNG byte length for a token that is accepted once (128 bits). */
const MIN_ONE_TIME_TOKEN_BYTES = 16;

/** Maximum CSPRNG byte length for opaque tokens and API keys. */
export const MAX_OPAQUE_TOKEN_BYTES = 256;

const PREFIX_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const PREFIXED_KEY_PATTERN = /^[A-Za-z0-9_-]{2,32}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_PREVIEW_RANDOM_CHARS = 8;

/** Hash algorithm supported for opaque token storage digests. */
export type OpaqueTokenDigestAlgorithm = 'sha256' | 'sha384';

/** Configuration for {@link defineOpaqueToken}. */
export interface OpaqueTokenConfig {
  /**
   * How often the application accepts the token (default `'repeated'`). `'once'` is for a code in a
   * QR or a link that opens one door within minutes, and allows 16 bytes. Keeping it to one use and
   * to its time is the application's part: the token does not know that it was used.
   */
  readonly use?: 'repeated' | 'once';
  /** Number of CSPRNG bytes to generate (integer up to 256; from 32, the default, or from 16 with `use: 'once'`, where 16 is the default). */
  readonly bytes?: number;
  /** Optional ASCII prefix prepended to generated tokens (e.g. `'sps_'`). */
  readonly prefix?: string;
  /** Storage digest algorithm (default `'sha256'`). */
  readonly digest?: OpaqueTokenDigestAlgorithm;
  /** Optional default domain-separation context folded into `hash()`. */
  readonly context?: string;
  /** Number of leading random characters included in `preview()` after `prefix` (integer 4..8, default 8). */
  readonly previewLength?: number;
}

/** Configuration for {@link definePrefixedApiKey}, where `prefix` is mandatory. */
export interface PrefixedApiKeyConfig extends Omit<OpaqueTokenConfig, 'use'> {
  /** Mandatory ASCII key prefix (2..32 characters, e.g. `'sk_'`, `'ak_'`). */
  readonly prefix: string;
}

/** Generated token tuple returned by {@link OpaqueTokenSpec.generate}. */
export interface GeneratedOpaqueToken {
  /** Raw secret token to show once to the caller — never store this value. */
  readonly raw: string;
  /** Hex-encoded digest safe to persist and index in storage. */
  readonly hash: string;
  /** Non-secret display preview (`prefix` plus leading random characters). */
  readonly preview: string;
  /** Configured prefix (`''` for unprefixed opaque tokens). */
  readonly prefix: string;
}

/** Reusable opaque token or prefixed API key helper returned by {@link defineOpaqueToken}. */
export interface OpaqueTokenSpec {
  /** Configured prefix (`''` when unprefixed). */
  readonly prefix: string;
  /** Configured entropy size in bytes (`>= 32`, or `>= 16` with `use: 'once'`). */
  readonly bytes: number;
  /** Configured digest algorithm (`'sha256'` or `'sha384'`). */
  readonly digest: OpaqueTokenDigestAlgorithm;
  /** Generate a new CSPRNG token together with its storage digest and safe preview. */
  generate(context?: string): GeneratedOpaqueToken;
  /** Validate prefix, exact base64url length, and character set before any storage lookup. */
  isWellFormed(candidate: string): boolean;
  /** Compute the hex storage digest, optionally domain-separated by `context`. */
  hash(raw: string, context?: string): string;
  /** Return the non-secret visible preview for a well-formed token. */
  preview(raw: string): string;
  /** Constant-time check that `raw` is well-formed and hashes to `expectedDigest`. */
  verifyDigest(raw: string, expectedDigest: string, context?: string): boolean;
}

function minimumTokenBytes(use: 'repeated' | 'once'): number {
  if (use === 'repeated') return MIN_OPAQUE_TOKEN_BYTES;
  if (use === 'once') return MIN_ONE_TIME_TOKEN_BYTES;
  throw new TypeError(
    `[stitchkit] opaque token use must be "repeated" or "once" (got ${JSON.stringify(use)})`,
  );
}

function validateTokenBytes(bytes: number, minimum: number): number {
  if (!Number.isSafeInteger(bytes) || bytes < minimum || bytes > MAX_OPAQUE_TOKEN_BYTES) {
    throw new RangeError(
      `[stitchkit] opaque token bytes must be an integer between ${minimum} and ${MAX_OPAQUE_TOKEN_BYTES} (got ${String(bytes)})`,
    );
  }
  return bytes;
}

function validatePreviewLength(previewLength: number): number {
  if (
    !Number.isSafeInteger(previewLength) ||
    previewLength < 4 ||
    previewLength > MAX_PREVIEW_RANDOM_CHARS
  ) {
    throw new RangeError(
      `[stitchkit] opaque token previewLength must be an integer between 4 and ${MAX_PREVIEW_RANDOM_CHARS} (got ${String(previewLength)})`,
    );
  }
  return previewLength;
}

function validateDigest(digest: OpaqueTokenDigestAlgorithm): OpaqueTokenDigestAlgorithm {
  if (digest !== 'sha256' && digest !== 'sha384') {
    throw new TypeError(
      `[stitchkit] opaque token digest must be "sha256" or "sha384" (got ${JSON.stringify(digest)})`,
    );
  }
  return digest;
}

/**
 * Define a domain-free opaque token primitive with a hard 256-bit entropy floor (128 bits for one use),
 * fast pre-database format validation, domain-separated hashing, and constant-time
 * digest verification.
 */
export function defineOpaqueToken(config: OpaqueTokenConfig = {}): OpaqueTokenSpec {
  const minimum = minimumTokenBytes(config.use ?? 'repeated');
  const bytes = validateTokenBytes(config.bytes ?? minimum, minimum);
  const digest = validateDigest(config.digest ?? 'sha256');
  const previewLength = validatePreviewLength(
    config.previewLength ?? MAX_PREVIEW_RANDOM_CHARS,
  );
  const prefix = config.prefix ?? '';
  if (prefix !== '' && !PREFIX_PATTERN.test(prefix)) {
    throw new TypeError(
      `[stitchkit] opaque token prefix must match ${PREFIX_PATTERN.source} (got ${JSON.stringify(prefix)})`,
    );
  }
  const defaultContext =
    config.context !== undefined
      ? assertSafeLabel(config.context, 'opaque token context')
      : undefined;
  const expectedBodyLength = Math.ceil((bytes * 4) / 3);
  const expectedTotalLength = prefix.length + expectedBodyLength;
  const expectedDigestLength = digest === 'sha256' ? 64 : 96;

  function resolveContext(override?: string): string | undefined {
    if (override !== undefined) {
      return assertSafeLabel(override, 'opaque token context');
    }
    return defaultContext;
  }

  function isWellFormed(candidate: string): boolean {
    if (typeof candidate !== 'string') return false;
    if (candidate.length !== expectedTotalLength) return false;
    if (prefix !== '' && !candidate.startsWith(prefix)) return false;
    const body = candidate.slice(prefix.length);
    return BASE64URL_PATTERN.test(body);
  }

  function hash(raw: string, context?: string): string {
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new TypeError(
        '[stitchkit] opaque token raw value must be a non-empty string',
      );
    }
    const effectiveContext = resolveContext(context);
    const input = effectiveContext !== undefined ? `${effectiveContext}\0${raw}` : raw;
    return shaDigestHex(digest, input);
  }

  function preview(raw: string): string {
    if (!isWellFormed(raw)) {
      throw new TypeError(
        '[stitchkit] cannot compute preview for a malformed opaque token',
      );
    }
    return raw.slice(0, prefix.length + previewLength);
  }

  function generate(context?: string): GeneratedOpaqueToken {
    const body = encodeBase64UrlFast(randomBytes(bytes));
    const raw = `${prefix}${body}`;
    return {
      raw,
      hash: hash(raw, context),
      preview: raw.slice(0, prefix.length + previewLength),
      prefix,
    };
  }

  function verifyDigest(raw: string, expectedDigest: string, context?: string): boolean {
    if (!isWellFormed(raw)) return false;
    if (
      typeof expectedDigest !== 'string' ||
      expectedDigest.length !== expectedDigestLength
    ) {
      return false;
    }
    const computed = hash(raw, context);
    return secretsEqual(computed, expectedDigest);
  }

  return {
    prefix,
    bytes,
    digest,
    generate,
    isWellFormed,
    hash,
    preview,
    verifyDigest,
  };
}

/**
 * Define a prefixed API key primitive built on {@link defineOpaqueToken} with a
 * mandatory visible prefix (2..32 ASCII characters) and bounded non-secret preview.
 */
export function definePrefixedApiKey(config: PrefixedApiKeyConfig): OpaqueTokenSpec {
  if (typeof config.prefix !== 'string' || !PREFIXED_KEY_PATTERN.test(config.prefix)) {
    throw new TypeError(
      `[stitchkit] prefixed API key prefix must match ${PREFIXED_KEY_PATTERN.source} (got ${JSON.stringify(config.prefix)})`,
    );
  }
  return defineOpaqueToken({ ...config, use: 'repeated' });
}
