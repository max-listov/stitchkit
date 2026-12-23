/**
 * Canonical JSON Ed25519 signing and key-id verification for arbitrary release
 * manifests, shared by `stitchkit/service-host` and `stitchkit/cli`.
 *
 * Uses `node:crypto` lazily inside functions (never at module load) and keeps
 * `KeyObject` private so published declarations stay free of `node:crypto`.
 * → ADR 0357.
 */

import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { z } from 'zod';
import { serializeCanonicalJson } from './canonical-json';
import { CanonicalJsonError } from './canonical-json-error';
import { type CanonicalJsonRefusal, jsonDataRefusal } from './json-data';

const UNSAFE_TRUST_KEY_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const CANONICAL_RAW_ED25519_BASE64 = /^[A-Za-z0-9+/]{43}=?$/;
const CANONICAL_ED25519_SIGNATURE_BASE64 = /^[A-Za-z0-9+/]{86}(?:==)?$/;
const STRICT_SPKI_PUBLIC_KEY_PEM =
  /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/\r\n]+=*\r?\n-----END PUBLIC KEY-----$/;
const STRICT_PKCS8_PRIVATE_KEY_PEM =
  /^-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/\r\n]+=*\r?\n-----END PRIVATE KEY-----$/;
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

const MANIFEST_CANONICAL_LIMITS = {
  maxDepth: 100,
  maxNodes: 200_000,
  maxBytes: 4 * 1024 * 1024,
  omitObjectUndefined: true,
  zodJson: false,
  rejectProtoKey: true,
} as const;

const frozenTrustKeyCache = new WeakMap<object, ReadonlyMap<string, KeyObject>>();

/** True when a trust key id is a prototype property name that must be refused. */
export function isUnsafeManifestTrustKeyId(keyId: string): boolean {
  return UNSAFE_TRUST_KEY_IDS.has(keyId);
}

function isValidTrustKeyId(keyId: string): boolean {
  return keyId.length > 0 && keyId === keyId.trim() && !UNSAFE_TRUST_KEY_IDS.has(keyId);
}

function isPlainObjectOrNullProto(value: unknown): value is object {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwnUnsafeTrustKeyId(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.getOwnPropertyNames(value).some((key) => UNSAFE_TRUST_KEY_IDS.has(key));
}

function decodeCanonicalEd25519Signature(material: string): Buffer | undefined {
  if (!CANONICAL_ED25519_SIGNATURE_BASE64.test(material)) return undefined;
  const raw = Buffer.from(material, 'base64');
  if (raw.length !== 64) return undefined;
  const canonical = raw.toString('base64');
  if (material !== canonical && material !== canonical.slice(0, -2)) return undefined;
  return raw;
}

function publicKeyOf(material: string): KeyObject {
  const trimmed = material.trim();
  if (trimmed.includes('BEGIN ') || trimmed.includes('END ')) {
    if (!STRICT_SPKI_PUBLIC_KEY_PEM.test(trimmed)) {
      throw new Error('[stitchkit] an Ed25519 SPKI public key PEM is required');
    }
    const key = createPublicKey(trimmed);
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new Error('[stitchkit] an Ed25519 public key is required');
    }
    return key;
  }
  if (!CANONICAL_RAW_ED25519_BASE64.test(trimmed)) {
    throw new Error('[stitchkit] an Ed25519 public key is 32 bytes or SPKI PEM');
  }
  const raw = Buffer.from(trimmed, 'base64');
  const canonical = raw.toString('base64');
  if (
    raw.length !== 32 ||
    (trimmed !== canonical && trimmed !== canonical.slice(0, -1))
  ) {
    throw new Error('[stitchkit] an Ed25519 public key is 32 bytes or SPKI PEM');
  }
  const spki = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
  return createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

function privateKeyOf(material: unknown): KeyObject {
  if (typeof material === 'string') {
    const trimmed = material.trim();
    if (trimmed.length === 0 || !STRICT_PKCS8_PRIVATE_KEY_PEM.test(trimmed)) {
      throw new TypeError('[stitchkit] an Ed25519 PKCS#8 private key is required');
    }
    try {
      const key = createPrivateKey(trimmed);
      if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
        throw new TypeError('[stitchkit] an Ed25519 PKCS#8 private key is required');
      }
      return key;
    } catch (error) {
      if (error instanceof TypeError) throw error;
      throw new TypeError('[stitchkit] an Ed25519 PKCS#8 private key is required', {
        cause: error,
      });
    }
  }
  if (material instanceof Uint8Array && material.byteLength > 0) {
    try {
      const key = createPrivateKey({
        key: Buffer.from(material),
        format: 'der',
        type: 'pkcs8',
      });
      if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
        throw new TypeError('[stitchkit] an Ed25519 PKCS#8 private key is required');
      }
      return key;
    } catch (error) {
      if (error instanceof TypeError) throw error;
      throw new TypeError('[stitchkit] an Ed25519 PKCS#8 private key is required', {
        cause: error,
      });
    }
  }
  throw new TypeError('[stitchkit] an Ed25519 PKCS#8 private key is required');
}

const trustKeyIdSchema = z
  .string()
  .min(1, 'trust key id must not be empty')
  .refine(
    (id) => id === id.trim(),
    'trust key id must not have leading or trailing whitespace',
  )
  .refine(
    (id) => !UNSAFE_TRUST_KEY_IDS.has(id),
    'trust key id must not be a prototype property',
  );

const trustPublicKeySchema = z
  .string()
  .min(1, 'trust public key must not be empty')
  .refine((material) => {
    if (material.trim().length === 0) return false;
    try {
      publicKeyOf(material);
      return true;
    } catch {
      return false;
    }
  }, 'trust public key must be an Ed25519 SPKI PEM or 32-byte base64 key');

const trustKeysRecordSchema = z
  .record(trustKeyIdSchema, trustPublicKeySchema)
  .readonly()
  .refine(
    (keys) => Object.keys(keys).length > 0,
    'trust.keys must contain at least one signing key',
  );

/**
 * Strict schema for a detached Ed25519 manifest signature (`algorithm`, trimmed safe `keyId`,
 * and canonical 64-byte base64 `signature`).
 */
export const ManifestSignatureSchema = z.strictObject({
  algorithm: z.literal('ed25519'),
  /** Which key signed the manifest — enables overlap rotation without a flag day. */
  keyId: trustKeyIdSchema,
  /** Canonical base64 of the raw 64-byte Ed25519 signature. */
  signature: z
    .string()
    .min(1, 'signature must not be empty')
    .refine(
      (value) => decodeCanonicalEd25519Signature(value) !== undefined,
      'signature must be canonical base64 of a 64-byte Ed25519 signature',
    ),
});

/** Detached Ed25519 manifest signature validated by {@link ManifestSignatureSchema}. */
export type ManifestSignature = z.infer<typeof ManifestSignatureSchema>;

/**
 * Schema for pinned Ed25519 public keys by `keyId`; requires at least one valid Ed25519
 * SPKI PEM or canonical 32-byte base64 key and refuses empty, padded, or prototype key ids.
 */
export const ManifestTrustRootSchema = z.strictObject({
  /** `keyId` → public key as SPKI PEM or canonical base64 of the raw 32-byte Ed25519 key. */
  keys: z
    .unknown()
    .refine(
      (value) => !hasOwnUnsafeTrustKeyId(value),
      'trust key id must not be a prototype property',
    )
    .pipe(trustKeysRecordSchema),
});

/** Pinned Ed25519 trust root validated by {@link ManifestTrustRootSchema}. */
export type ManifestTrustRoot = z.infer<typeof ManifestTrustRootSchema>;

/** Private Ed25519 key material for signing: PKCS#8 PEM text or PKCS#8 DER bytes. */
export type ManifestSigningKey = string | Uint8Array;

/** Signing key id and private Ed25519 key material passed to {@link signManifest}. */
export interface SignManifestOptions {
  /** Key identifier recorded in the detached signature for trust-root lookup and rotation. */
  readonly keyId: string;
  /** Ed25519 PKCS#8 private key as PEM text or DER bytes. */
  readonly privateKey: ManifestSigningKey;
}

/** Inputs for {@link verifyManifestSignature}; both `signature` and `trust` must be named explicitly. */
export interface VerifyManifestSignatureOptions {
  /** Unsigned manifest object to canonicalize and verify (omit detached `signature` and mutable URLs). */
  readonly manifest: unknown;
  /** Detached Ed25519 signature to verify against the canonicalized manifest. */
  readonly signature: ManifestSignature | undefined;
  /** Pinned trust root of trusted Ed25519 public keys by `keyId`. */
  readonly trust: ManifestTrustRoot | undefined;
}

/**
 * Closed outcome vocabulary returned by {@link verifyManifestSignature}; only `'valid'`
 * authorizes trusting the manifest.
 */
export type ManifestSignatureVerdict =
  | 'valid'
  | 'empty-trust-root'
  | 'missing-signature'
  | 'unknown-key'
  | 'invalid-trust-key'
  | 'non-canonical-json'
  | 'malformed-signature'
  | 'invalid-signature';

/**
 * True only when `trust` is a strict empty plain object `{ keys: {} }` with zero own keys
 * and no extra root fields, accessors, or prototype-polluting properties.
 */
export function isStrictEmptyTrustRoot(trust: unknown): boolean {
  try {
    if (!isPlainObjectOrNullProto(trust)) return false;
    const rootKeys = Reflect.ownKeys(trust);
    if (rootKeys.length !== 1 || rootKeys[0] !== 'keys') return false;
    const keysDesc = Object.getOwnPropertyDescriptor(trust, 'keys');
    if (!keysDesc?.enumerable || !('value' in keysDesc)) return false;
    const keys: unknown = keysDesc.value;
    if (!isPlainObjectOrNullProto(keys)) return false;
    return Reflect.ownKeys(keys).length === 0;
  } catch {
    return false;
  }
}

/**
 * Validate `trust` with {@link ManifestTrustRootSchema} and return an immutable null-prototype
 * snapshot so later caller mutation cannot alter signature checks mid-operation.
 */
export function freezeManifestTrustRoot(trust: ManifestTrustRoot): ManifestTrustRoot {
  const parsed = ManifestTrustRootSchema.parse(trust);
  const keys: Record<string, string> = Object.create(null);
  const parsedKeys = new Map<string, KeyObject>();
  for (const [keyId, material] of Object.entries(parsed.keys)) {
    keys[keyId] = material;
    parsedKeys.set(keyId, publicKeyOf(material));
  }
  const frozen = Object.freeze({ keys: Object.freeze(keys) });
  frozenTrustKeyCache.set(frozen, parsedKeys);
  return frozen;
}

function tryManifestSigningPayload(
  manifest: unknown,
): { ok: true; payload: string } | { ok: false; refusal: CanonicalJsonRefusal } {
  try {
    if (!isPlainObjectOrNullProto(manifest)) {
      return { ok: false, refusal: 'not-json' };
    }
  } catch {
    return { ok: false, refusal: 'not-json' };
  }
  const snapshot: { value?: unknown } = {};
  const refusal = jsonDataRefusal(manifest, MANIFEST_CANONICAL_LIMITS, snapshot);
  if (refusal !== undefined) return { ok: false, refusal };
  return { ok: true, payload: serializeCanonicalJson(snapshot.value) };
}

/**
 * Serialize a plain-object manifest to bounded canonical JSON (UTF-16 sorted keys, no whitespace);
 * pass only the signed payload (omit detached `signature` and mutable mirror URLs). Throws
 * {@link CanonicalJsonError} for non-plain objects, `-0`, `NaN`/`Infinity`, cycles, getters,
 * own `__proto__` keys, or payloads exceeding bounds.
 */
export function manifestSigningPayload(manifest: unknown): string {
  const result = tryManifestSigningPayload(manifest);
  if (!result.ok) throw new CanonicalJsonError(result.refusal);
  return result.payload;
}

/**
 * Sign a plain-object manifest's canonical JSON payload with an Ed25519 PKCS#8 private key;
 * attach the returned detached signature beside the payload rather than inside it.
 */
export function signManifest(
  manifest: unknown,
  options: SignManifestOptions,
): ManifestSignature {
  if (!isPlainObjectOrNullProto(options)) {
    throw new TypeError('[stitchkit] signManifest options must be an object');
  }
  const keyIdDesc = Object.getOwnPropertyDescriptor(options, 'keyId');
  const privateKeyDesc = Object.getOwnPropertyDescriptor(options, 'privateKey');
  if (
    !keyIdDesc?.enumerable ||
    !('value' in keyIdDesc) ||
    typeof keyIdDesc.value !== 'string' ||
    !isValidTrustKeyId(keyIdDesc.value)
  ) {
    throw new TypeError(
      '[stitchkit] signManifest keyId must be a non-empty trimmed safe string',
    );
  }
  if (!privateKeyDesc?.enumerable || !('value' in privateKeyDesc)) {
    throw new TypeError('[stitchkit] an Ed25519 PKCS#8 private key is required');
  }
  const keyId = keyIdDesc.value;
  const privateKey = privateKeyOf(privateKeyDesc.value);
  const payload = manifestSigningPayload(manifest);
  const signature = cryptoSign(null, Buffer.from(payload, 'utf8'), privateKey);
  return {
    algorithm: 'ed25519',
    keyId,
    signature: signature.toString('base64'),
  };
}

function resolveTrustedKeys(trust: unknown): ReadonlyMap<string, KeyObject> | undefined {
  if (typeof trust !== 'object' || trust === null) return undefined;
  const cached = frozenTrustKeyCache.get(trust);
  if (cached !== undefined) return cached;
  if (!isPlainObjectOrNullProto(trust)) return undefined;
  const rootKeys = Reflect.ownKeys(trust);
  if (rootKeys.length !== 1 || rootKeys[0] !== 'keys') return undefined;
  const keysDesc = Object.getOwnPropertyDescriptor(trust, 'keys');
  if (!keysDesc?.enumerable || !('value' in keysDesc)) return undefined;
  const keys: unknown = keysDesc.value;
  if (!isPlainObjectOrNullProto(keys)) return undefined;
  const ownKeyIds = Reflect.ownKeys(keys);
  if (ownKeyIds.length === 0) return undefined;
  const resolved = new Map<string, KeyObject>();
  for (const keyId of ownKeyIds) {
    if (typeof keyId !== 'string' || !isValidTrustKeyId(keyId)) return undefined;
    const entryDesc = Object.getOwnPropertyDescriptor(keys, keyId);
    if (!entryDesc?.enumerable || !('value' in entryDesc)) return undefined;
    const material: unknown = entryDesc.value;
    if (typeof material !== 'string' || material.trim().length === 0) return undefined;
    resolved.set(keyId, publicKeyOf(material));
  }
  return resolved;
}

function readEnvelope(
  signature: unknown,
): { readonly keyId: string; readonly signatureBytes: Buffer } | undefined {
  if (!isPlainObjectOrNullProto(signature)) return undefined;
  const keys = Reflect.ownKeys(signature);
  if (keys.length !== 3) return undefined;
  const algDesc = Object.getOwnPropertyDescriptor(signature, 'algorithm');
  const keyIdDesc = Object.getOwnPropertyDescriptor(signature, 'keyId');
  const sigDesc = Object.getOwnPropertyDescriptor(signature, 'signature');
  if (
    !algDesc?.enumerable ||
    !('value' in algDesc) ||
    !keyIdDesc?.enumerable ||
    !('value' in keyIdDesc) ||
    !sigDesc?.enumerable ||
    !('value' in sigDesc)
  ) {
    return undefined;
  }
  if (algDesc.value !== 'ed25519') return undefined;
  if (typeof keyIdDesc.value !== 'string' || !isValidTrustKeyId(keyIdDesc.value)) {
    return undefined;
  }
  if (typeof sigDesc.value !== 'string') return undefined;
  const signatureBytes = decodeCanonicalEd25519Signature(sigDesc.value);
  if (signatureBytes === undefined) return undefined;
  return { keyId: keyIdDesc.value, signatureBytes };
}

function readOptionField(
  options: object,
  field: 'manifest' | 'signature' | 'trust',
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    const desc = Object.getOwnPropertyDescriptor(options, field);
    if (desc === undefined) return { ok: true, value: undefined };
    if (!('value' in desc)) return { ok: false };
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false };
  }
}

/**
 * Internal verifier shared with `stitchkit/cli` so manifest projection runs
 * strictly at Step 5 (after trust, signature envelope, and key lookup pass).
 */
export function verifyProjectedManifestSignature(
  options: VerifyManifestSignatureOptions,
  projectManifest?: (manifest: unknown) => unknown,
): ManifestSignatureVerdict {
  try {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      return 'invalid-trust-key';
    }
    const trustField = readOptionField(options, 'trust');
    if (!trustField.ok) return 'invalid-trust-key';
    const trust = trustField.value;

    // Step 1: trust root (strict empty root vs malformed/invalid trust root).
    if (trust === undefined || isStrictEmptyTrustRoot(trust)) return 'empty-trust-root';
    let trustedKeys: ReadonlyMap<string, KeyObject> | undefined;
    try {
      trustedKeys = resolveTrustedKeys(trust);
    } catch {
      return 'invalid-trust-key';
    }
    if (trustedKeys === undefined) return 'invalid-trust-key';

    // Step 2: signature presence.
    const signatureField = readOptionField(options, 'signature');
    if (!signatureField.ok) return 'malformed-signature';
    const signature = signatureField.value;
    if (signature === undefined || signature === null) return 'missing-signature';

    // Step 3: signature envelope structure & canonical 64-byte base64 encoding.
    let envelope: { readonly keyId: string; readonly signatureBytes: Buffer } | undefined;
    try {
      envelope = readEnvelope(signature);
    } catch {
      return 'malformed-signature';
    }
    if (envelope === undefined) return 'malformed-signature';

    // Step 4: key lookup.
    const publicKey = trustedKeys.get(envelope.keyId);
    if (publicKey === undefined) return 'unknown-key';

    // Step 5: optional Step-5 manifest projection + canonical JSON serialization.
    const manifestField = readOptionField(options, 'manifest');
    if (!manifestField.ok) return 'non-canonical-json';
    let targetManifest: unknown = manifestField.value;
    if (projectManifest !== undefined) {
      try {
        targetManifest = projectManifest(manifestField.value);
      } catch {
        return 'non-canonical-json';
      }
    }
    const canonical = tryManifestSigningPayload(targetManifest);
    if (!canonical.ok) return 'non-canonical-json';

    // Step 6: Ed25519 signature verification.
    try {
      const ok = cryptoVerify(
        null,
        Buffer.from(canonical.payload, 'utf8'),
        publicKey,
        envelope.signatureBytes,
      );
      return ok ? 'valid' : 'invalid-signature';
    } catch {
      return 'invalid-signature';
    }
  } catch {
    return 'invalid-trust-key';
  }
}

/**
 * Verify a detached Ed25519 signature over a plain-object manifest's canonical JSON against
 * a pinned trust root. Never throws; fails closed unless the returned verdict is `'valid'`.
 * Pass only the signed payload (omit detached `signature` and mutable mirror URLs).
 */
export function verifyManifestSignature(
  options: VerifyManifestSignatureOptions,
): ManifestSignatureVerdict {
  return verifyProjectedManifestSignature(options);
}
