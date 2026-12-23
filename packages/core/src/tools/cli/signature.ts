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
 * Delegates Ed25519 canonical-JSON signing and verification to the shared
 * `internal/signed-manifest.ts` core (→ ADR 0193, ADR 0357).
 */

import { z } from 'zod';
import {
  freezeManifestTrustRoot,
  isStrictEmptyTrustRoot,
  isUnsafeManifestTrustKeyId,
  type ManifestSigningKey,
  type ManifestTrustRoot,
  ManifestTrustRootSchema,
  manifestSigningPayload,
  signManifest,
  verifyProjectedManifestSignature,
} from '../../internal/signed-manifest';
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

/**
 * Schema for the keys a build trusts, by id.
 *
 * Requires at least one valid Ed25519 SPKI PEM or 32-byte base64 public key and rejects
 * empty, padded, or prototype-polluting key ids.
 */
// alias: a public name of `stitchkit/cli` over the shared signing core (ADR 0357).
export const CliTrustRootSchema = ManifestTrustRootSchema;

/** The keys a build trusts, by id. Enforce non-empty keys with {@link CliTrustRootSchema}. */
// biome-ignore lint/plugin/no-useless-type-alias: a public name of `stitchkit/cli` over the shared signing core (ADR 0357).
export type CliTrustRoot = ManifestTrustRoot; // alias: a public name.

/** True when a trust key id is a prototype property name that must be refused. */
export function isUnsafeTrustKeyId(keyId: string): boolean {
  return isUnsafeManifestTrustKeyId(keyId);
}

/**
 * True when `trust` is an explicit strict empty `{ keys: {} }` root with no extra fields or
 * own prototype-polluting keys — the documented ADR 0193 unenforced update posture.
 */
export function isUnenforcedEmptyTrustRoot(trust: unknown): boolean {
  return isStrictEmptyTrustRoot(trust);
}

/**
 * Return an immutable null-prototype snapshot of a trust root so caller mutation
 * after validation cannot alter signature checks mid-operation.
 */
export function freezeTrustRoot(trust: CliTrustRoot): CliTrustRoot {
  return freezeManifestTrustRoot(trust);
}

function cliManifestSignedDocument(manifest: CliBuildManifest): Record<string, unknown> {
  return {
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
  };
}

const MAX_CLI_MANIFEST_ASSETS = 25_000;

function isPlainObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwnEnumerableData(
  obj: object,
  key: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (desc === undefined) return { ok: true, value: undefined };
  if (!desc.enumerable || !('value' in desc)) return { ok: false };
  return { ok: true, value: desc.value };
}

function tryCliManifestSignedDocument(
  manifest: unknown,
): Record<string, unknown> | undefined {
  try {
    if (!isPlainObject(manifest)) return undefined;
    const nameField = readOwnEnumerableData(manifest, 'name');
    const versionField = readOwnEnumerableData(manifest, 'version');
    const commitField = readOwnEnumerableData(manifest, 'commit');
    const builtAtField = readOwnEnumerableData(manifest, 'builtAt');
    const assetsField = readOwnEnumerableData(manifest, 'assets');
    if (
      !nameField.ok ||
      !versionField.ok ||
      !commitField.ok ||
      !builtAtField.ok ||
      !assetsField.ok
    ) {
      return undefined;
    }
    const assets = assetsField.value;
    if (!Array.isArray(assets) || Object.getPrototypeOf(assets) !== Array.prototype) {
      return undefined;
    }
    const lenDesc = Object.getOwnPropertyDescriptor(assets, 'length');
    if (
      !lenDesc ||
      !('value' in lenDesc) ||
      typeof lenDesc.value !== 'number' ||
      !Number.isInteger(lenDesc.value) ||
      lenDesc.value < 0 ||
      lenDesc.value > MAX_CLI_MANIFEST_ASSETS
    ) {
      return undefined;
    }
    const length = lenDesc.value;
    if (Reflect.ownKeys(assets).length !== length + 1) return undefined;
    const projectedAssets: Array<Record<string, unknown>> = [];
    for (let index = 0; index < length; index += 1) {
      const itemDesc = Object.getOwnPropertyDescriptor(assets, String(index));
      if (!itemDesc?.enumerable || !('value' in itemDesc)) return undefined;
      const asset: unknown = itemDesc.value;
      if (!isPlainObject(asset)) return undefined;
      const platformField = readOwnEnumerableData(asset, 'platform');
      const archField = readOwnEnumerableData(asset, 'arch');
      const compressionField = readOwnEnumerableData(asset, 'compression');
      const sizeField = readOwnEnumerableData(asset, 'size');
      const sha256Field = readOwnEnumerableData(asset, 'sha256');
      if (
        !platformField.ok ||
        !archField.ok ||
        !compressionField.ok ||
        !sizeField.ok ||
        !sha256Field.ok
      ) {
        return undefined;
      }
      projectedAssets.push({
        platform: platformField.value,
        arch: archField.value,
        compression: compressionField.value,
        size: sizeField.value,
        sha256: sha256Field.value,
      });
    }
    return {
      name: nameField.value,
      version: versionField.value,
      commit: commitField.value,
      builtAt: builtAtField.value,
      assets: projectedAssets,
    };
  } catch {
    return undefined;
  }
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
  return manifestSigningPayload(cliManifestSignedDocument(manifest));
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
// biome-ignore lint/plugin/no-useless-type-alias: a public name of `stitchkit/cli` over the shared signing core (ADR 0357).
export type CliSigningKey = ManifestSigningKey; // alias: a public name.

/** Sign a manifest — for the publisher, which is the only side that holds a key. */
export function signCliManifest(
  manifest: CliBuildManifest,
  options: { keyId: string; privateKey: CliSigningKey },
): CliBuildSignature {
  return signManifest(cliManifestSignedDocument(manifest), options);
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
  const verdict = verifyProjectedManifestSignature(
    { manifest, signature, trust },
    tryCliManifestSignedDocument,
  );
  if (verdict === 'valid') return 'valid';
  if (verdict === 'empty-trust-root') return 'unenforced';
  if (verdict === 'missing-signature') return 'missing';
  if (verdict === 'unknown-key') return 'unknown-key';
  return 'invalid';
}

/** Whether a verdict permits installing the build it describes. */
export function cliSignatureAccepted(verdict: CliSignatureVerdict): boolean {
  return verdict === 'valid' || verdict === 'unenforced';
}
