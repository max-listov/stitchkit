/**
 * CSPRNG one-time codes (numeric OTP and human-readable pairing codes without
 * ambiguous characters) with keyed HMAC-SHA256 hashing, constant-time verification,
 * and zero-downtime secret rotation.
 */
import { randomInt } from 'node:crypto';
import { secretsEqual } from '../../internal/secret-equal';
import {
  assertSafeLabel,
  deriveHkdfKey,
  hmacSha256Hex,
  normalizeSecretBytes,
  type SecretInput,
} from './crypto-shared';

const PRIMITIVE_TAG = 'stitchkit:one-time-code:v1';
const NUMERIC_ALPHABET = '0123456789';
/** Unambiguous Crockford-style pairing alphabet (omits 0/O and 1/I). */
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MIN_CODE_LENGTH = 6;
const MAX_NUMERIC_LENGTH = 12;
const MAX_ALPHANUMERIC_LENGTH = 32;

/** Format mode for {@link generateOneTimeCode} and {@link createOneTimeCodeCodec}. */
export type OneTimeCodeFormat = 'numeric' | 'alphanumeric';

/** Options for generating a CSPRNG one-time or pairing code. */
export interface OneTimeCodeGenerateOptions {
  /** Code alphabet: `'numeric'` digits or `'alphanumeric'` unambiguous uppercase (default `'numeric'`). */
  readonly format?: OneTimeCodeFormat;
  /** Number of random characters (default 6 for numeric, 8 for alphanumeric; minimum 6). */
  readonly length?: number;
  /** Optional chunk size to insert `separator` between groups (e.g. 4 → `ABCD-EFGH`). */
  readonly groupSize?: number;
  /** Group separator string when `groupSize` is set (default `'-'`, single punctuation char). */
  readonly separator?: string;
}

/** Configuration for {@link createOneTimeCodeCodec}. */
export interface OneTimeCodeCodecConfig extends OneTimeCodeGenerateOptions {
  /** Mandatory domain-separation purpose folded into HKDF and HMAC input. */
  readonly purpose: string;
  /** Active master secret (at least 32 bytes). */
  readonly secret: SecretInput;
  /** Optional retired secrets accepted during `verify` for zero-downtime rotation. */
  readonly previousSecrets?: readonly SecretInput[];
}

/** Issued one-time code and its keyed HMAC storage digest. */
export interface IssuedOneTimeCode {
  /** Plaintext code to deliver once to the user — never store raw. */
  readonly code: string;
  /** Hex-encoded keyed HMAC-SHA256 digest bound to `(purpose, id, code)`. */
  readonly digest: string;
}

/** One-time code issuer and verifier returned by {@link createOneTimeCodeCodec}. */
export interface OneTimeCodeCodec {
  /** Generate a new CSPRNG code and return it together with its storage digest for `id`. */
  issue(id: string): IssuedOneTimeCode;
  /** Compute the keyed HMAC-SHA256 storage digest for `(id, code)`. */
  hash(id: string, code: string): string;
  /** Constant-time verification of `code` for `id` against `expectedDigest` across active and previous secrets. */
  verify(id: string, code: string, expectedDigest: string): boolean;
}

interface ResolvedCodeShape {
  readonly format: OneTimeCodeFormat;
  readonly length: number;
  readonly alphabet: string;
  readonly allowedChars: ReadonlySet<string>;
  readonly groupSize: number | undefined;
  readonly separator: string;
}

function resolveCodeShape(options: OneTimeCodeGenerateOptions = {}): ResolvedCodeShape {
  const format = options.format ?? 'numeric';
  if (format !== 'numeric' && format !== 'alphanumeric') {
    throw new TypeError(
      `[stitchkit] one-time code format must be "numeric" or "alphanumeric" (got ${JSON.stringify(format)})`,
    );
  }
  const maxLength = format === 'numeric' ? MAX_NUMERIC_LENGTH : MAX_ALPHANUMERIC_LENGTH;
  const length = options.length ?? (format === 'numeric' ? 6 : 8);
  if (!Number.isSafeInteger(length) || length < MIN_CODE_LENGTH || length > maxLength) {
    throw new RangeError(
      `[stitchkit] one-time code length for ${format} must be an integer between ${MIN_CODE_LENGTH} and ${maxLength} (got ${String(length)})`,
    );
  }
  const separator = options.separator ?? '-';
  if (!/^[\x21-\x7e]$/.test(separator) || /[A-Za-z0-9]/.test(separator)) {
    throw new TypeError(
      '[stitchkit] one-time code separator must be a single printable non-alphanumeric ASCII character',
    );
  }
  const groupSize = options.groupSize;
  if (
    groupSize !== undefined &&
    (!Number.isSafeInteger(groupSize) || groupSize < 2 || groupSize >= length)
  ) {
    throw new RangeError(
      `[stitchkit] one-time code groupSize must be an integer between 2 and ${length - 1} (got ${String(groupSize)})`,
    );
  }
  const alphabet = format === 'numeric' ? NUMERIC_ALPHABET : PAIRING_ALPHABET;
  return {
    format,
    length,
    alphabet,
    allowedChars: new Set(alphabet.split('')),
    groupSize,
    separator,
  };
}

function asciiUpperCase(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out += code >= 97 && code <= 122 ? String.fromCharCode(code - 32) : value.charAt(i);
  }
  return out;
}

function normalizeCodeInput(raw: string, shape: ResolvedCodeShape): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > shape.length * 2 + 8) {
    return null;
  }
  const normalizedChars: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (ch === ' ' || ch === shape.separator) continue;
    const candidate = shape.format === 'alphanumeric' ? asciiUpperCase(ch) : ch;
    if (!shape.allowedChars.has(candidate)) {
      return null;
    }
    normalizedChars.push(candidate);
  }
  if (normalizedChars.length !== shape.length) {
    return null;
  }
  return normalizedChars.join('');
}

function generateWithShape(shape: ResolvedCodeShape): string {
  const chars: string[] = [];
  for (let i = 0; i < shape.length; i += 1) {
    chars.push(shape.alphabet.charAt(randomInt(0, shape.alphabet.length)));
  }
  if (shape.groupSize === undefined) {
    return chars.join('');
  }
  const groups: string[] = [];
  for (let i = 0; i < chars.length; i += shape.groupSize) {
    groups.push(chars.slice(i, i + shape.groupSize).join(''));
  }
  return groups.join(shape.separator);
}

/**
 * Generate a cryptographically random numeric OTP or human-readable pairing code
 * using `node:crypto.randomInt` exclusively (never `Math.random()`).
 */
export function generateOneTimeCode(options: OneTimeCodeGenerateOptions = {}): string {
  return generateWithShape(resolveCodeShape(options));
}

/**
 * Create a keyed HMAC-SHA256 one-time code issuer and verifier bound to
 * `(purpose, id, code)` with constant-time verification and secret rotation.
 */
export function createOneTimeCodeCodec(config: OneTimeCodeCodecConfig): OneTimeCodeCodec {
  const purpose = assertSafeLabel(config.purpose, 'OneTimeCodeCodecConfig.purpose');
  const shape = resolveCodeShape(config);
  const activeKey = deriveHkdfKey(
    normalizeSecretBytes(config.secret, 'OneTimeCodeCodecConfig.secret'),
    PRIMITIVE_TAG,
    purpose,
    32,
  );
  const previousKeys = (config.previousSecrets ?? []).map((secret, index) =>
    deriveHkdfKey(
      normalizeSecretBytes(secret, `OneTimeCodeCodecConfig.previousSecrets[${index}]`),
      PRIMITIVE_TAG,
      purpose,
      32,
    ),
  );

  function computeDigest(key: Uint8Array, id: string, normalizedCode: string): string {
    return hmacSha256Hex(key, `${purpose}\0${id}\0${normalizedCode}`);
  }

  function hash(id: string, code: string): string {
    const safeId = assertSafeLabel(id, 'OneTimeCodeCodec id', 256);
    const normalized = normalizeCodeInput(code, shape);
    if (normalized === null) {
      throw new TypeError(
        '[stitchkit] one-time code does not match the configured format',
      );
    }
    return computeDigest(activeKey, safeId, normalized);
  }

  function issue(id: string): IssuedOneTimeCode {
    const safeId = assertSafeLabel(id, 'OneTimeCodeCodec id', 256);
    const code = generateWithShape(shape);
    const normalized = normalizeCodeInput(code, shape);
    if (normalized === null) {
      throw new Error('[stitchkit] generated one-time code failed normalization');
    }
    return {
      code,
      digest: computeDigest(activeKey, safeId, normalized),
    };
  }

  function verify(id: string, code: string, expectedDigest: string): boolean {
    if (typeof expectedDigest !== 'string' || expectedDigest.length !== 64) {
      return false;
    }
    let safeId: string;
    try {
      safeId = assertSafeLabel(id, 'OneTimeCodeCodec id', 256);
    } catch {
      return false;
    }
    const normalized = normalizeCodeInput(code, shape);
    if (normalized === null) {
      return false;
    }
    if (secretsEqual(computeDigest(activeKey, safeId, normalized), expectedDigest)) {
      return true;
    }
    for (const previousKey of previousKeys) {
      if (secretsEqual(computeDigest(previousKey, safeId, normalized), expectedDigest)) {
        return true;
      }
    }
    return false;
  }

  return { issue, hash, verify };
}
