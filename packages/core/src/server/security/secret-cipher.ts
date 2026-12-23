/**
 * Versioned AES-256-GCM authenticated encryption for secrets at rest with
 * HKDF-SHA256 key derivation, version/kid/context AAD binding, zero-downtime
 * key rotation, and lazy reseal detection.
 *
 * Enforces 256-bit keys and 16-byte GCM authentication tags (PRINCIPLES I4, I12).
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  assertKeyId,
  assertSafeLabel,
  decodeBase64UrlStrict,
  deriveHkdfKey,
  encodeBase64UrlFast,
  normalizeSecretBytes,
  type SecretInput,
} from './crypto-shared';

const PRIMITIVE_TAG = 'stitchkit:secret-cipher:v1';
const ENVELOPE_VERSION = 'v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

const encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** Failure codes raised by {@link SecretCipherError}. */
export type SecretCipherErrorCode = 'MALFORMED' | 'UNKNOWN_KEY' | 'DECRYPTION_FAILED';

const ERROR_MESSAGES: Record<SecretCipherErrorCode, string> = {
  MALFORMED: 'Sealed secret envelope is malformed.',
  UNKNOWN_KEY: 'Sealed secret references an unknown key identifier.',
  DECRYPTION_FAILED: 'Sealed secret failed authentication or decryption.',
};

/** Typed error thrown when opening a malformed, unknown-key, or tampered sealed secret. */
export class SecretCipherError extends Error {
  readonly code: SecretCipherErrorCode;

  constructor(code: SecretCipherErrorCode, options?: ErrorOptions) {
    super(ERROR_MESSAGES[code], options);
    this.name = 'SecretCipherError';
    this.code = code;
  }
}

/** A retired key retained strictly for decrypting previously sealed secrets during rotation. */
export interface PreviousCipherKey {
  /** Key identifier embedded in historical sealed envelopes. */
  readonly keyId: string;
  /** Retired master secret (at least 32 bytes). */
  readonly secret: SecretInput;
}

/** Configuration for {@link createSecretCipher}. */
export interface SecretCipherConfig {
  /** Active master secret (at least 32 bytes — AES-256-GCM only). */
  readonly secret: SecretInput;
  /** Mandatory domain-separation context bound into both HKDF and GCM AAD. */
  readonly context: string;
  /** Active key identifier embedded in envelopes and AAD (default `'k1'`). */
  readonly keyId?: string;
  /** Optional retired keys accepted on `open()` for zero-downtime rotation. */
  readonly previousKeys?: readonly PreviousCipherKey[];
}

/** Per-call options for {@link SecretCipher.seal} and {@link SecretCipher.open}. */
export interface SecretCipherAadOptions {
  /**
   * Optional additional authenticated data bound into GCM authentication for this
   * specific ciphertext (for example a database row ID or tenant label). The exact
   * same `aad` must be supplied to `open()`.
   */
  readonly aad?: string | Uint8Array;
}

/** Authenticated secret cipher returned by {@link createSecretCipher}. */
export interface SecretCipher {
  /** Active key identifier used for new envelopes. */
  readonly keyId: string;
  /** Encrypt and authenticate UTF-8 plaintext into a versioned `v1:<kid>:<iv>:<tag>:<ct>` envelope. */
  seal(plaintext: string, options?: SecretCipherAadOptions): string;
  /** Authenticate and decrypt a versioned envelope, throwing {@link SecretCipherError} on failure. */
  open(sealed: string, options?: SecretCipherAadOptions): string;
  /** Return `true` when an envelope was sealed under a non-active key or older version and should be resealed. */
  needsReseal(sealed: string): boolean;
}

function buildAad(
  version: string,
  keyId: string,
  context: string,
  extraAad?: string | Uint8Array,
): Uint8Array {
  if (extraAad === undefined) {
    return encoder.encode(`${version}\0${keyId}\0${context}`);
  }
  let extraBytes: Uint8Array;
  if (typeof extraAad === 'string') {
    extraBytes = encoder.encode(extraAad);
  } else if (extraAad instanceof Uint8Array) {
    extraBytes = extraAad;
  } else {
    throw new TypeError('[stitchkit] SecretCipher aad must be a string or Uint8Array');
  }
  const base = encoder.encode(`${version}\0${keyId}\0${context}\0`);
  const combined = new Uint8Array(base.byteLength + extraBytes.byteLength);
  combined.set(base, 0);
  combined.set(extraBytes, base.byteLength);
  return combined;
}

/**
 * Create a versioned AES-256-GCM cipher for encrypting secrets at rest with
 * HKDF-SHA256 subkey derivation, strict 16-byte auth tags, AAD binding of
 * version/keyId/context, key rotation, and `needsReseal()`.
 */
export function createSecretCipher(config: SecretCipherConfig): SecretCipher {
  const context = assertSafeLabel(config.context, 'SecretCipherConfig.context');
  const activeKeyId = assertKeyId(config.keyId ?? 'k1', 'SecretCipherConfig.keyId');
  const activeSecret = normalizeSecretBytes(config.secret, 'SecretCipherConfig.secret');

  const activeDerivedKey = deriveHkdfKey(
    activeSecret,
    PRIMITIVE_TAG,
    `${context}\0${activeKeyId}`,
    32,
  );
  const keyRing = new Map<string, Uint8Array>();
  keyRing.set(activeKeyId, activeDerivedKey);

  for (const [index, entry] of (config.previousKeys ?? []).entries()) {
    const prevId = assertKeyId(
      entry.keyId,
      `SecretCipherConfig.previousKeys[${index}].keyId`,
    );
    if (keyRing.has(prevId)) {
      throw new Error(`[stitchkit] SecretCipherConfig has duplicate keyId "${prevId}"`);
    }
    const prevSecret = normalizeSecretBytes(
      entry.secret,
      `SecretCipherConfig.previousKeys[${index}].secret`,
    );
    keyRing.set(
      prevId,
      deriveHkdfKey(prevSecret, PRIMITIVE_TAG, `${context}\0${prevId}`, 32),
    );
  }

  function seal(plaintext: string, options?: SecretCipherAadOptions): string {
    if (typeof plaintext !== 'string') {
      throw new TypeError('[stitchkit] SecretCipher.seal expects a string');
    }
    const aad = buildAad(ENVELOPE_VERSION, activeKeyId, context, options?.aad);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', activeDerivedKey, iv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    cipher.setAAD(aad);
    const first = cipher.update(plaintext, 'utf8');
    const final = cipher.final();
    const ciphertext = Buffer.concat([first, final]);
    const tag = cipher.getAuthTag();
    return [
      ENVELOPE_VERSION,
      activeKeyId,
      encodeBase64UrlFast(iv),
      encodeBase64UrlFast(tag),
      encodeBase64UrlFast(ciphertext),
    ].join(':');
  }

  function open(sealed: string, options?: SecretCipherAadOptions): string {
    const aadArg = options?.aad;
    if (
      aadArg !== undefined &&
      typeof aadArg !== 'string' &&
      !(aadArg instanceof Uint8Array)
    ) {
      throw new TypeError('[stitchkit] SecretCipher aad must be a string or Uint8Array');
    }
    if (typeof sealed !== 'string' || sealed.length === 0) {
      throw new SecretCipherError('MALFORMED');
    }
    const parts = sealed.split(':');
    if (parts.length !== 5 || parts[0] !== ENVELOPE_VERSION) {
      throw new SecretCipherError('MALFORMED');
    }
    const [, keyId, ivPart, tagPart, ctPart] = parts;
    if (
      keyId === undefined ||
      ivPart === undefined ||
      tagPart === undefined ||
      ctPart === undefined
    ) {
      throw new SecretCipherError('MALFORMED');
    }
    let iv: Uint8Array;
    let tag: Uint8Array;
    let ciphertext: Uint8Array;
    try {
      assertKeyId(keyId, 'envelope keyId');
      iv = decodeBase64UrlStrict(ivPart);
      tag = decodeBase64UrlStrict(tagPart);
      ciphertext = decodeBase64UrlStrict(ctPart);
    } catch {
      throw new SecretCipherError('MALFORMED');
    }
    if (iv.byteLength !== IV_BYTES || tag.byteLength !== AUTH_TAG_BYTES) {
      throw new SecretCipherError('MALFORMED');
    }
    const key = keyRing.get(keyId);
    if (!key) {
      throw new SecretCipherError('UNKNOWN_KEY');
    }
    const aad = buildAad(ENVELOPE_VERSION, keyId, context, aadArg);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv, {
        authTagLength: AUTH_TAG_BYTES,
      });
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const first = decipher.update(ciphertext);
      const final = decipher.final();
      const plainBytes = Buffer.concat([first, final]);
      return utf8Decoder.decode(plainBytes);
    } catch (cause) {
      throw new SecretCipherError('DECRYPTION_FAILED', { cause });
    }
  }

  function needsReseal(sealed: string): boolean {
    if (typeof sealed !== 'string') return false;
    const parts = sealed.split(':');
    if (parts.length !== 5) return false;
    const [version, keyId] = parts;
    return version !== ENVELOPE_VERSION || keyId !== activeKeyId;
  }

  return {
    keyId: activeKeyId,
    seal,
    open,
    needsReseal,
  };
}
