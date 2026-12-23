/**
 * Shared server-side key validation, domain-separated HKDF-SHA256 derivation,
 * and constant-time comparison helpers used by the security primitives.
 *
 * Every primitive derives its own subkey with a distinct fixed primitive tag so
 * reusing one application master secret across primitives or purposes never
 * produces the same derived key (PRINCIPLES I8, I12).
 */
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { base64UrlToBytes, bytesToBase64Url } from '../../internal/base64url';
import { secretsEqual } from '../../internal/secret-equal';

/** Minimum secret length in bytes (256 bits — 128-bit post-quantum Grover floor). */
export const MIN_SECRET_BYTES = 32;

/** Secret input accepted by server-side cryptographic primitives (at least 32 bytes). */
export type SecretInput = string | Uint8Array;

const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const EMPTY_SALT = new Uint8Array(0);
const encoder = new TextEncoder();

/** Validate that a secret input carries at least 32 bytes of non-blank key material. */
export function normalizeSecretBytes(secret: SecretInput, label: string): Uint8Array {
  if (typeof secret === 'string') {
    if (secret.trim().length === 0) {
      throw new TypeError(`[stitchkit] ${label} must not be empty or whitespace-only`);
    }
    const bytes = encoder.encode(secret);
    if (bytes.byteLength < MIN_SECRET_BYTES) {
      throw new RangeError(
        `[stitchkit] ${label} must be at least ${MIN_SECRET_BYTES} UTF-8 bytes (got ${bytes.byteLength})`,
      );
    }
    return bytes;
  }
  if (!(secret instanceof Uint8Array)) {
    throw new TypeError(`[stitchkit] ${label} must be a string or Uint8Array`);
  }
  if (secret.byteLength < MIN_SECRET_BYTES) {
    throw new RangeError(
      `[stitchkit] ${label} must be at least ${MIN_SECRET_BYTES} bytes (got ${secret.byteLength})`,
    );
  }
  return Uint8Array.from(secret);
}

/** Validate a non-empty domain/context/purpose/channel label with no NUL or line breaks. */
export function assertSafeLabel(value: string, label: string, maxLength = 128): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`[stitchkit] ${label} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new RangeError(`[stitchkit] ${label} must be at most ${maxLength} characters`);
  }
  if (value.includes('\0') || value.includes('\r') || value.includes('\n')) {
    throw new TypeError(
      `[stitchkit] ${label} must not contain NUL or newline characters`,
    );
  }
  return value;
}

/** Validate a key identifier used in versioned envelopes or headers. */
export function assertKeyId(value: string, label: string): string {
  if (typeof value !== 'string' || !KEY_ID_PATTERN.test(value)) {
    throw new TypeError(
      `[stitchkit] ${label} must match ${KEY_ID_PATTERN.source} (got ${JSON.stringify(value)})`,
    );
  }
  return value;
}

/** Derive a fixed-length key with HKDF-SHA256 bound to a unique primitive tag and info string. */
export function deriveHkdfKey(
  secret: Uint8Array,
  primitiveTag: string,
  info: string,
  length = 32,
): Uint8Array {
  const derived = hkdfSync(
    'sha256',
    secret,
    EMPTY_SALT,
    encoder.encode(`${primitiveTag}\0${info}`),
    length,
  );
  return new Uint8Array(derived);
}

/** Compute an HMAC-SHA256 digest as raw bytes. */
export function hmacSha256Bytes(key: Uint8Array, data: Uint8Array | string): Uint8Array {
  const mac = createHmac('sha256', key);
  mac.update(data);
  return new Uint8Array(mac.digest());
}

/** Compute an HMAC-SHA256 digest as lowercase hex. */
export function hmacSha256Hex(key: Uint8Array, data: Uint8Array | string): string {
  const mac = createHmac('sha256', key);
  mac.update(data);
  return mac.digest('hex');
}

/** Compute a SHA-256 or SHA-384 digest as lowercase hex. */
export function shaDigestHex(
  algorithm: 'sha256' | 'sha384',
  data: Uint8Array | string,
): string {
  const hash = createHash(algorithm);
  hash.update(data);
  return hash.digest('hex');
}

/** Compare two byte arrays in constant time via the canonical `secretsEqual` helper. */
export function timingSafeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return secretsEqual(encodeBase64UrlFast(a), encodeBase64UrlFast(b));
}

/** Encode arbitrary bytes as unpadded base64url via the canonical `internal/base64url` codec. */
export function encodeBase64UrlFast(bytes: Uint8Array): string {
  return bytesToBase64Url(bytes);
}

/** Decode strict unpadded base64url bytes via the canonical `internal/base64url` codec. */
export function decodeBase64UrlStrict(segment: string): Uint8Array {
  return base64UrlToBytes(segment);
}
