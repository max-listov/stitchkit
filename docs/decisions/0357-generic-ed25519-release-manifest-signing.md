---
title: Generic Ed25519 release manifest signing by keyId
description: Unify Ed25519 canonical-JSON manifest signing and key-id trust roots behind one internal core exposed for arbitrary multi-part release manifests on stitchkit/service-host while keeping stitchkit/cli wire-compatible.
type: decision
status: accepted
created: 2026-12-08
updated: 2026-12-08
---

# 0357 — Generic Ed25519 release manifest signing by keyId

**Relations:** Extends [ADR 0193](./0193-an-unchecked-signature-must-be-visible.md), [ADR 0245](./0245-cli-publication-is-an-evolving-leaf.md), and [ADR 0309](./0309-service-host-supervision-primitives.md).

## Context

`stitchkit/cli` already provides Ed25519 release signing by `keyId` (`signCliManifest`, `verifyCliManifest`, `cliManifestSigningPayload`, `CliTrustRootSchema`), but its payload projection is tied to `CliBuildManifest` (`{ name, version, commit, builtAt, assets[] }`), which describes one single-file executable per target. Consuming desktop runtimes and host services also distribute multi-part release bundles (such as a primary package archive paired with versioned module inventories, code-signature metadata, and platform descriptors) that need the exact same canonical-JSON Ed25519 authorship check and overlapping key rotation without re-implementing cryptography locally.

At the same time, `stitchkit/cli` is a stable entrypoint scoped to what a CLI binary needs at runtime (ADR 0245), and `verifyCliManifest` deliberately treats an empty `{ keys: {} }` trust root as `'unenforced'` for legacy unsigned CLI updaters (ADR 0193). A general release-manifest verifier should live beside artifact verification (`ArtifactManifestSchema`, `verifyArtifactDirectory`), stay evolving and peer-free for Bun and Node hosts without browser dependencies, and fail closed on empty or malformed trust roots.

## Decision

1. **One shared Ed25519 canonical-JSON signing core (I8).** Place the single implementation of Ed25519 key parsing, trust-root validation, bounded canonical JSON serialization, signing, and verification in `packages/core/src/internal/signed-manifest.ts`, and share `CanonicalJsonError` via `packages/core/src/internal/canonical-json-error.ts` (re-exported directly from `stitchkit/primitives`). `packages/core/src/tools/cli/signature.ts` delegates `CliTrustRootSchema`, `freezeTrustRoot`, `isUnenforcedEmptyTrustRoot`, `cliManifestSigningPayload`, `signCliManifest`, and `verifyCliManifest` to this core with byte-for-byte identical canonical payloads and signatures and unchanged `CliSignatureVerdict` semantics for existing CLI clients.
2. **Owned by `stitchkit/service-host` (I4, I14).** Re-export 12 generic manifest-signing symbols directly from `stitchkit/service-host` (evolving, peer-free, Bun and Node): `ManifestSignatureSchema`, `ManifestSignature`, `ManifestTrustRootSchema`, `ManifestTrustRoot`, `ManifestSigningKey`, `SignManifestOptions`, `VerifyManifestSignatureOptions`, `ManifestSignatureVerdict`, `freezeManifestTrustRoot`, `manifestSigningPayload`, `signManifest`, and `verifyManifestSignature`. `ManifestSigningKey` remains `string | Uint8Array` so published declarations never pull `node:crypto`'s `KeyObject` into consumer `.d.ts` builds; all `node:crypto` calls occur lazily inside functions so empty-shim leaf loading succeeds.
3. **Fail-closed verification with a closed 8-value verdict union (I3, I9, I12, I13).** `verifyManifestSignature({ manifest, signature, trust })` requires named `signature` and `trust` fields, inspects own enumerable data descriptors without invoking getters, never throws (even on hostile getters or revoked Proxies), and only authorizes the manifest on `'valid'`:
   - `'empty-trust-root'`: `trust` is `undefined` or strictly `{ keys: {} }` (no extra fields, no unsafe keys); unlike `verifyCliManifest`'s legacy `'unenforced'`, generic verification never accepts an empty trust root.
   - `'invalid-trust-key'`: malformed `trust` shape, extra root fields, blank/padded/prototype `keyId`, or any invalid/non-Ed25519 public key material anywhere in `trust.keys` (entire trust root validated fail-closed; `freezeManifestTrustRoot` caches the parsed key map in a `WeakMap` over a frozen null-prototype snapshot copied from `ManifestTrustRootSchema.parse(trust)`).
   - `'missing-signature'`: `signature` is `undefined` or `null`.
   - `'malformed-signature'`: `signature` fails the exact `ManifestSignatureSchema` contract (wrong shape, extra keys, `algorithm !== 'ed25519'`, invalid/unsafe `keyId`, or non-canonical / non-64-byte base64).
   - `'unknown-key'`: `signature.keyId` is absent from the verified trust root.
   - `'non-canonical-json'`: `manifest` is not a bounded plain JSON object (non-object root, `-0`, `NaN`/`Infinity`, `Date`/class instance, `BigInt`, function, symbol key, accessor, sparse array, cycle, own `__proto__` property — checked inside `jsonDataRefusal` via `rejectProtoKey: true` before `omitObjectUndefined` — or exceeds 100 depth / 200,000 nodes / 4 MiB).
   - `'invalid-signature'`: Ed25519 verification failed (tampered field, wrong private key under the same `keyId`, or corrupted signature bytes).
4. **Strict signing boundary (I10, I12).** `manifestSigningPayload(manifest)` throws `CanonicalJsonError` on non-canonicalizable inputs and signs the exact object provided (callers strip detached `signature` and unsigned delivery URLs before signing/verifying). `signManifest(manifest, { keyId, privateKey })` validates trimmed non-unsafe `keyId`, enforces strict PKCS#8 PEM framing (`BEGIN PRIVATE KEY` with no surrounding junk) or non-empty PKCS#8 DER bytes, requires `key.type === 'private' && key.asymmetricKeyType === 'ed25519'`, and throws `TypeError` with `{ cause }` without exposing key bytes in error messages.

## Consequences

- Desktop runtimes and host services can sign and verify arbitrary multi-part release manifests with overlapping key rotation directly from `stitchkit/service-host` without adding dependencies or duplicating cryptography.
- `stitchkit/cli` stays stable and wire-compatible while gaining strict empty-trust-root checks (`{ keys: {}, extra: true }` no longer degrades to `'unenforced'`), non-throwing malformed-manifest projection, and canonical 64-byte signature validation through the unified core.
- `stitchkit/primitives` keeps the exact same `CanonicalJsonError` class identity (`error instanceof CanonicalJsonError`) for callers checking `manifestSigningPayload` / `signManifest` refusals.
