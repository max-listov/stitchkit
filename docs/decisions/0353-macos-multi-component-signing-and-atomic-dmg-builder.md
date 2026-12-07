---
title: "ADR 0353: Multi-component inside-out macOS .app signing, entitlements isolation, atomic signed .dmg packaging, and public secretsEqual"
description: "Amends ADR 0313 to add inside-out multi-component Developer ID .app signing without --deep, strict XML 1.0 entitlements parsing and isolation auditing with post-sign execution smoke, atomic same-volume .dmg staging/signing/verification, and exports secretsEqual from stitchkit/server and stitchkit/node."
type: decision
status: accepted
amends: ["0313"]
created: 2026-12-07 23:34 +04:00
updated: 2026-12-07 23:34 +04:00
---

# ADR 0353: Multi-component inside-out macOS `.app` signing, entitlements isolation, atomic signed `.dmg` packaging, and public `secretsEqual`

**Relations:** Amends [ADR 0313](0313-service-host-macos-signed-bundles-and-launch-services.md) to extend `stitchkit/service-host/macos` with inside-out multi-component `.app` signing, entitlements parsing/auditing, post-sign execution smoke, and atomic signed `.dmg` packaging, while leaving [ADR 0352](0352-macos-bundle-swap-launchservices-and-test-isolation.md) bundle staging, `replaceAppBundle`, LaunchServices ordering, and `ensureSignedBundle` unchanged. Also exposes the existing constant-time `secretsEqual` helper from `stitchkit/server` and `stitchkit/node` alongside `createLocalHostGuard` ([ADR 0303](0303-a-host-beside-its-window-is-an-ordinary-server.md)).

Serves **I8**, **I9**, **I10**, **I12**, and **I13**.

## Context

Desktop macOS applications frequently ship a native GUI executable under `Contents/MacOS/` alongside multiple nested helper binaries under `Contents/Helpers/` or `Contents/Frameworks/` (for example, C launchers, Go workers, and compiled Bun executables) plus a signed `.dmg` distribution image:

1. **`codesign --deep` during signing breaks entitlement isolation:** Passing `--deep` when signing an `.app` applies one entitlement set across every nested executable — either granting JIT/unsigned-executable-memory entitlements to native Swift/C/Go binaries that must stay hardened without them, or omitting required Hardened Runtime exceptions from compiled runtime helpers. Signing must instead proceed strictly inside-out (deepest nested components first, outer `.app` bundle last, never `--deep` during signing), followed by `codesign --verify --deep --strict`, exact per-binary entitlement auditing, and optional post-sign execution smoke (catching broken `__BUN` payloads or Hardened Runtime launch failures that signature verification alone does not detect).
2. **Ad-hoc `.dmg` build scripts leak partial files and Spotlight entries:** Invoking `hdiutil create` directly at the final output path exposes truncated or unsigned `.dmg` artifacts on failure, while staging `.app` copies in an ordinary temporary directory lets Spotlight index the duplicate bundle.
3. **Custom loopback control routes duplicated constant-time secret comparisons:** `createLocalHostGuard` handles loopback `Host`, `Origin`, and constant-time Bearer checking (including native-only `origins: []`), yet consumers checking rotating file-backed tokens or non-standard headers had no public constant-time comparator because `secretsEqual` remained internal.

## Decision

1. **Extend `stitchkit/service-host/macos` with inside-out multi-component `.app` signing and verification (`signMultiComponentAppBundle`, `verifyMultiComponentAppBundle`):**
   - Accept an explicit `components` list (`AppBundleSigningComponent`) with bundle-relative paths (rejecting absolute paths, `..`, symlinks, escapes outside `realpath(bundlePath)`, and APFS case-folded duplicates), optional `entitlementsPath`, optional `identifier`, optional `hardenedRuntime`, and optional `smoke` (`AppBundleComponentSmoke`).
   - Validate and parse all declared entitlements plists before signing via a bounded, strict XML 1.0 plist parser (`parseCodesignEntitlements`, depth cap 32, refusing DTD internal subsets, duplicate keys, and illegal XML 1.0 control characters), reject enabled `forbiddenEntitlements` (default `DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS = ['com.apple.security.cs.allow-dyld-environment-variables']`), and stage frozen `0o600` copies in a temporary directory cleaned in `finally`.
   - Sort components strictly inside-out (descending path depth, preserving declaration order on ties), invoke `signBundle` with `deep: false` on each component and then on the outer `.app` last, and share one Apple-anchored Developer ID verification core (`verifyDeveloperIdArtifact`, `-R=` with `anchor apple generic`, Developer ID OIDs, and pinned `TeamIdentifier`) across outer `.app` (`--deep --strict`), every component (`--strict`), and `.dmg` images.
   - Audit embedded entitlements via `readSignedEntitlements` (`codesign -d --entitlements - --xml`) on the outer `.app` and every component: components without `entitlementsPath` (including the outer bundle when `bundleEntitlementsPath` is omitted) must carry zero entitlements (`{}`), while components with `entitlementsPath` must match exact canonical keys and values with zero enabled forbidden keys.
   - Execute optional `smoke` commands only after all signature and entitlement audits succeed, asserting exit code and optional `stdout` substring/regex match under bounded `MacosCommandRunner` execution.
2. **Extend `stitchkit/service-host/macos` with atomic signed `.dmg` packaging (`buildSignedDmg`, `verifySignedDmg`, `MacosDmgError`, `HDIUTIL_PATH`):**
   - Validate `appPath` (real non-symlink `.app` directory), `outputPath` (clean `.dmg` path outside protected macOS system paths and outside `appPath`, never overwriting a symlink or directory), `volumeName`, `format` (`'UDZO' | 'ULFO' | 'UDBZ'`), and resolve a valid Developer ID identity fail-closed before touching the filesystem.
   - Stage into a same-volume `mkdtemp` directory beside `outputPath` using a `stage.noindex/` subdirectory (preventing Spotlight indexing of the copied `.app`) with an optional `Applications -> /Applications` symlink, run `/usr/bin/hdiutil create` into a temporary `.dmg` bearing the final basename (for a clean `CodeDirectory` identifier), sign via `signBundle` (`hardenedRuntime: false`, `deep: false`, `timestamp: true` by default), verify via `verifySignedDmg`, stream-hash (`byteLength`, `sha256`) in O(1) memory, atomically publish via `rename`, and remove the staging directory in `finally`.
3. **Export `secretsEqual` from `stitchkit/server` and `stitchkit/node`:**
   - Re-export the single existing pure-JS constant-time `secretsEqual(given, expected)` owner (`src/internal/secret-equal.ts`) on both `stitchkit/server` and its `stitchkit/node` mirror, and document both native-only `createLocalHostGuard({ secret, origins: [] })` and direct `secretsEqual` usage in `docs/guide/server.md`.

## Consequences

- Multi-component macOS `.app` bundles and `.dmg` installers reuse one fail-closed, Apple-anchored signing, entitlements-isolation, smoke-verification, and atomic packaging implementation across Bun and Node.
- All changes are strictly additive with zero breaking union widenings (`MacosCodesignErrorCode` stays unchanged; `.dmg` errors use dedicated `MacosDmgError`).
- Pure parsers, signing order, entitlements isolation, forbidden-key refusal, smoke controls, and atomic `.dmg` staging/publish/rollback run deterministically on Linux and macOS CI; live `hdiutil` and `codesign` integration checks live in `packages/core/tests/service-host-macos-darwin.test.ts`.
