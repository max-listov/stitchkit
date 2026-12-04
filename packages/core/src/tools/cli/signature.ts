/**
 * Who built the binary — which the asset digest cannot answer.
 *
 * The digest proves the bytes that arrived are the bytes the manifest named. It
 * proves nothing about who named them: the manifest and the assets come from
 * one origin, and whoever can replace one can replace the other. Authorship
 * needs a key the build carries and the server never holds.
 *
 * So the signature covers the manifest's identity AND every asset's digest —
 * `{name, version, commit, builtAt, assets[]}` — and the chain closes on the
 * file that will execute rather than on the document describing it. Signing the
 * document alone would leave an attacker free to swap an asset URL's contents
 * and keep a valid signature over an unchanged document.
 *
 * Ed25519 over `node:crypto`; no dependency is added for this.
 */

import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { z } from 'zod';
import { serializeCanonicalJson } from '../../internal/canonical-json';
import type { CliBuildManifest } from './manifest';

/** The detached signature a published manifest carries beside its own fields. */
export const CliBuildSignatureSchema = z.object({
  algorithm: z.literal('ed25519'),
  /** Which key signed it — so a root can rotate without a flag day. */
  keyId: z.string().min(1),
  /** Base64 of the raw 64-byte Ed25519 signature. */
  signature: z.string().min(1),
});

export type CliBuildSignature = z.infer<typeof CliBuildSignatureSchema>;

/**
 * What a verification concluded. Five answers, and `unenforced` is the one that
 * earns its keep: a build with no pinned key must keep updating, and the fact
 * that nothing was checked has to be VISIBLE rather than assumed. A silent
 * "fine" from a check that never ran is the failure mode this whole file exists
 * to remove.
 */
export type CliSignatureVerdict =
  | 'valid'
  | 'unenforced'
  | 'missing'
  | 'unknown-key'
  | 'invalid';

const UNSAFE_TRUST_KEY_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const CANONICAL_RAW_ED25519_BASE64 = /^[A-Za-z0-9+/]{43}=?$/;
const STRICT_SPKI_PUBLIC_KEY_PEM =
  /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/\r\n]+=*\r?\n-----END PUBLIC KEY-----$/;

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
  // Raw 32-byte Ed25519 key, base64 — wrapped in the fixed SPKI prefix the
  // algorithm's DER encoding uses, so a publisher can pin the key without
  // carrying PEM armour through a config file.
  if (!CANONICAL_RAW_ED25519_BASE64.test(trimmed)) {
    throw new Error('[stitchkit] an Ed25519 public key is 32 bytes or SPKI PEM');
  }
  const raw = Buffer.from(trimmed, 'base64');
  const canonical = raw.toString('base64');
  if (raw.length !== 32 || (trimmed !== canonical && trimmed !== canonical.slice(0, -1))) {
    throw new Error('[stitchkit] an Ed25519 public key is 32 bytes or SPKI PEM');
  }
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  return createPublicKey({ key: spki, format: 'der', type: 'spki' });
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

function hasOwnUnsafeTrustKeyId(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.getOwnPropertyNames(value).some((key) => UNSAFE_TRUST_KEY_IDS.has(key));
}

const trustKeysRecordSchema = z
  .record(trustKeyIdSchema, trustPublicKeySchema)
  .readonly()
  .refine(
    (keys) => Object.keys(keys).length > 0,
    'trust.keys must contain at least one signing key',
  );

/**
 * Schema for the keys a build trusts, by id.
 *
 * Requires at least one valid Ed25519 SPKI PEM or 32-byte base64 public key and rejects
 * empty, padded, or prototype-polluting key ids.
 */
export const CliTrustRootSchema = z.strictObject({
  /**
   * `keyId` → public key, as SPKI PEM or base64 of the raw 32-byte Ed25519 key.
   * Compiled into the binary: a trust root fetched at runtime from the same
   * origin as the manifest proves nothing.
   */
  keys: z
    .unknown()
    .refine(
      (value) => !hasOwnUnsafeTrustKeyId(value),
      'trust key id must not be a prototype property',
    )
    .pipe(trustKeysRecordSchema),
});

/** The keys a build trusts, by id. Enforce non-empty keys with {@link CliTrustRootSchema}. */
export type CliTrustRoot = z.infer<typeof CliTrustRootSchema>;

/** True when a trust key id is a prototype property name that must be refused. */
export function isUnsafeTrustKeyId(keyId: string): boolean {
  return UNSAFE_TRUST_KEY_IDS.has(keyId);
}

/**
 * True when `trust` is an explicit empty `{ keys: {} }` root with no own prototype-polluting
 * keys — the documented ADR 0193 unenforced update posture.
 */
export function isUnenforcedEmptyTrustRoot(trust: unknown): boolean {
  if (typeof trust !== 'object' || trust === null) return false;
  const keys: unknown = Reflect.get(trust, 'keys');
  if (typeof keys !== 'object' || keys === null || Array.isArray(keys)) return false;
  if (hasOwnUnsafeTrustKeyId(keys)) return false;
  return Object.keys(keys).length === 0;
}

/**
 * Return an immutable null-prototype snapshot of a trust root so caller mutation
 * after validation cannot alter signature checks mid-operation.
 */
export function freezeTrustRoot(trust: CliTrustRoot): CliTrustRoot {
  const keys: Record<string, string> = Object.create(null);
  for (const [keyId, material] of Object.entries(trust.keys)) {
    keys[keyId] = material;
  }
  return Object.freeze({ keys: Object.freeze(keys) });
}

/**
 * The exact bytes a signature covers.
 *
 * Canonical JSON, so two producers that agree on the content agree on the
 * bytes — key order and whitespace are not allowed to decide whether a
 * signature verifies. Every asset contributes its target, its compression, its
 * size and its digest; `url` does not, because where a file is served from is
 * the publisher's business and moving it must not invalidate the proof of what
 * it contains. Everything that decides what happens to the bytes BEFORE the
 * digest can be checked is signed; only the address is free.
 */
export function cliManifestSigningPayload(manifest: CliBuildManifest): string {
  return serializeCanonicalJson({
    name: manifest.name,
    version: manifest.version,
    commit: manifest.commit,
    builtAt: manifest.builtAt,
    assets: manifest.assets.map((asset) => ({
      platform: asset.platform,
      arch: asset.arch,
      // `compression` is signed because it decides how the transferred bytes
      // are expanded, and expansion happens BEFORE the digest can be checked.
      // Left unsigned, one byte of the document turns a 300 KB download into a
      // 300 MB allocation with the signature still valid.
      compression: asset.compression,
      size: asset.size,
      sha256: asset.sha256,
    })),
  });
}

/**
 * A private key as it comes out of a file or a secret store: PEM text, or DER
 * bytes.
 *
 * Deliberately not `KeyObject`. That type belongs to `node:crypto`, and naming
 * it in a published signature puts `import("node:crypto")` into the declaration
 * files of a package whose browser-safe entries a consumer resolves without
 * Node types at all — the whole surface stops typechecking for them over a
 * function they never call.
 */
export type CliSigningKey = string | Uint8Array;

/** Sign a manifest — for the publisher, which is the only side that holds a key. */
export function signCliManifest(
  manifest: CliBuildManifest,
  options: { keyId: string; privateKey: CliSigningKey },
): CliBuildSignature {
  const signature = cryptoSign(
    null,
    Buffer.from(cliManifestSigningPayload(manifest), 'utf8'),
    createPrivateKey(
      typeof options.privateKey === 'string'
        ? options.privateKey
        : { key: Buffer.from(options.privateKey), format: 'der', type: 'pkcs8' },
    ),
  );
  return {
    algorithm: 'ed25519',
    keyId: options.keyId,
    signature: signature.toString('base64'),
  };
}

/**
 * Verify a manifest against the build's own trust root.
 *
 * Never throws: a verdict is the answer, including for a malformed key or a
 * signature that is not base64 at all. A caller deciding whether to download
 * something wants a decision, not an exception to translate into one.
 */
export function verifyCliManifest(
  manifest: CliBuildManifest,
  signature: CliBuildSignature | undefined,
  trust?: CliTrustRoot,
): CliSignatureVerdict {
  const keys = trust?.keys;
  if (!keys || Object.keys(keys).length === 0) return 'unenforced';
  if (!signature) return 'missing';
  const material = Object.hasOwn(keys, signature.keyId) ? keys[signature.keyId] : undefined;
  if (material === undefined) return 'unknown-key';
  try {
    const ok = cryptoVerify(
      null,
      Buffer.from(cliManifestSigningPayload(manifest), 'utf8'),
      publicKeyOf(material),
      Buffer.from(signature.signature, 'base64'),
    );
    return ok ? 'valid' : 'invalid';
  } catch {
    return 'invalid';
  }
}

/** Whether a verdict permits installing the build it describes. */
export function cliSignatureAccepted(verdict: CliSignatureVerdict): boolean {
  return verdict === 'valid' || verdict === 'unenforced';
}
