---
title: "ADR 0352: Off-Applications macOS bundle staging, composable replaceAppBundle, LaunchServices ordering, and test isolation"
description: "Amends ADR 0313 to stage macOS .app replacements outside LaunchServices-watched Applications roots on matching st_dev, export composable resolveMacosBundleStagingRoot and replaceAppBundle with APFS case normalization and RECOVERY markers, enforce same-team pinning in ensureSignedBundle, and isolate default host lsregister calls in tests via STITCHKIT_DISABLE_HOST_LSREGISTER."
type: decision
status: accepted
amends: ["0313"]
amendedBy: ["0362", "0427"]
created: 2026-12-07 00:39 +04:00
updated: 2026-12-16 13:02 +04:00
---

# ADR 0352: Off-Applications macOS bundle staging, composable `replaceAppBundle`, LaunchServices ordering, and test isolation

**Relations:** Amends [ADR 0313](0313-service-host-macos-signed-bundles-and-launch-services.md) on staging placement, LaunchServices transaction ordering, composable bundle replacement, team pinning, and host `lsregister` test isolation. Keeps the ADR 0313 C11 launcher, `codesign` anchor verification, `AppIcon.icns` generation, streaming `lsregister -dump`, and TCC responsibility inspection unchanged.

Serves **I8**, **I9**, **I10**, **I11**, **I12**, and **I13**.

## Context

Live macOS 27 testing of atomic `.app` replacements uncovered four defects in the initial ADR 0313 `ensureSignedBundle` design and surface:

1. **Staging inside `~/Applications` or `/Applications` races LaunchServices (`lsd`):** `.noindex` hides directories from Spotlight (`mds`), not from `lsd`'s FSEvents subscription on `~/Applications/**` and `/Applications/**`. Staging a candidate `.app` directly in `dirname(bundlePath)` lets `lsd` asynchronously register incomplete or displaced bundles.
2. **Post-swap `lsregister -f <installed>` before `lsregister -u <staged>` leaves ghost records:** Calling `registerBundle(bundlePath)` before unregistering and deleting the displaced bundle at `stagedApp` — or skipping `forgetRegistration(bundlePath)` before `RENAME_SWAP` — allows `lsd` to rebind the old inode onto the staging path and leave dead entries behind. The same race occurs on swap failure and rollback if `registerBundle` runs before the rejected candidate is unregistered and removed.
3. **No composable low-level bundle swap primitive:** Consuming projects installing non-C11 bundles (archives, native/desktop helpers, or pre-built bundles) could not reuse the verified `RENAME_SWAP` transaction, APFS case-only directory rename handling, or `RECOVERY` marker refusal, leading to duplicated installer scripts.
4. **No built-in test isolation for host `lsregister` and no same-team pinning:** Default host adapters invoked `/System/.../lsregister` on temporary test paths when callers omitted custom stubs, polluting the host `lsd` database. Rebuilds in multi-team keychains also risked silently switching `TeamIdentifier`, resetting macOS TCC Local Network grants.

## Decision

1. **Off-Applications same-volume staging (`resolveMacosBundleStagingRoot`):**
   - For targets inside LaunchServices-watched roots (`~/Applications`, `/Applications`, and their subdirectories, normalized with ancestor-aware `realpath` and APFS case folding), select `~/Library/Caches/<bundleIdentifier>/install.noindex` when its nearest existing ancestor shares `st_dev` with the target's parent — verified without creating directories or following dangling symlinks.
   - Fall back to `<bundlePath>.install.noindex` for unwatched directories, omitted `bundleIdentifier`, dangling cache symlinks, or cross-volume destinations. Clean only the run's own `candidate-*` work directory, then `rmdir` empty `stagingRoot` and (for cache roots) its `<bundleIdentifier>` parent.
2. **Composable replacement primitive (`replaceAppBundle` + `createDefaultMacosBundleSwapAdapter`):**
   - Export `replaceAppBundle` as the single owner of macOS `.app` staging, pre/post verification (`ReplaceAppBundlePhase`), atomic `swapDirectoriesDarwin` (`renameatx_np(..., RENAME_SWAP)`), APFS case-only two-step directory rename (moving the old-case bundle into an isolated `backup/` subdirectory inside the run's work directory), canonical LaunchServices ordering, and `0o600` `RECOVERY` markers (`MACOS_BUNDLE_RECOVERY_MARKER`, written via `writeFileAtomic(..., { mode: 0o600, replace: false })`).
   - Canonical LaunchServices order on replacement: `forgetRegistration(existing)` before swap/rename → post-swap verification → mark commit boundary → `forgetRegistration(displaced)` while still on disk → `rm(displaced)` → `registerBundle(installed)` in `finally`. (amended by [ADR 0362](0362-a-transient-bundle-path-is-forgotten-after-its-removal.md): the transient paths are unregistered once more after their removal) (amended by [ADR 0427](0427-an-app-is-closed-when-the-new-one-is-ready.md): `beforeSwap` runs before the first step and `afterSwap` after the last) On swap failure or post-swap rollback: `forgetRegistration(installed)` before rollback → rollback files → outside the rollback `try`, `forgetRegistration(staged)` + `rm(staged)` before best-effort `registerBundle(existing)`.
   - On double failure (verification failure plus rollback failure), `MacosBundleInstallError('ROLLBACK_FAILED')` retains its ADR 0313 structured recovery fields (`cause`, `rollbackError`, `preservedPreviousBundlePath`, and `recoveryMarkerPath`) rather than collapsing into an untyped `AggregateError` (narrow exception to [ADR 0326](0326-a-double-failure-is-one-aggregate-error-led-by-the-first.md) so callers can locate the preserved previous bundle and `RECOVERY` marker directly), and appends an explicit warning if writing the marker itself fails (e.g. `ENOSPC`). Subsequent runs fail closed with `MacosBundleInstallError('RECOVERY_REQUIRED')` across both cache and legacy sibling roots (checking on-disk casing first during APFS case-only renames) until an operator resolves the recovery directory.
3. **Migrate `ensureSignedBundle` onto `replaceAppBundle` and enforce same-team pinning:**
   - `ensureSignedBundle` validates `renderBundleInfoPlist` before checking `state: 'current'` or invoking `clang` (preventing unsafe `executableName` segments from escaping `Contents/MacOS`), stages any `entitlementsPath` bytes inside the run's isolated `workDir` (`0o600`) to eliminate hash-to-sign TOCTOU, checks `RECOVERY` markers before its `state: 'current'` short-circuit, detects on-disk APFS case mismatches as requiring reinstall, inspects any valid installed bundle's `TeamIdentifier` (failing closed on operational `codesign` errors), binds `identifier` in `verifySignedBundle`'s `-R=` requirement, extends `ResolveSigningIdentityOptions` with `teamId` to select/validate the matching team, and refuses in-place team changes fail-closed.
   - All swap, rollback, and LaunchServices logic lives exclusively in `bundle-staging.ts` and `bundle-swap.ts`.
4. **Explicit host `lsregister` test isolation (`MACOS_DISABLE_LSREGISTER_ENV` / `isHostLaunchServicesDisabled`):**
   - `STITCHKIT_DISABLE_HOST_LSREGISTER` (`'1'`, `'true'`, `'yes'`, read dynamically at call time) suppresses default host `lsregister -f`/`-u` mutations and short-circuits default-runner `forgetStaleRegistrations`/`forgetBuildTree` sweeps (returning zero counts rather than misreporting live host entries as `alreadyAbsent`) when no explicit `runner` or LaunchServices override is supplied, while keeping path validation and injected test runners active (production callers requiring immunity to ambient env pass an explicit `runner`).
   - StitchKit's own leak gate (`scripts/test-leak-gate.ts`) defaults `STITCHKIT_DISABLE_HOST_LSREGISTER=1` when unset so unit suites on macOS never pollute the host `lsd` database, while live Darwin integration tests explicitly opt into the host runner and verify `LIVE === 1 && DEAD === 0`.

## Consequences

- `MacosBundleInstallErrorCode` gains `'RECOVERY_REQUIRED'` (a breaking union widening documented in the changelog and upgrade guide).
- Consuming projects can replace custom macOS `.app` install scripts with `resolveMacosBundleStagingRoot` and `replaceAppBundle` over Darwin N-API `renameSwapAt`.
- Repeat installs on macOS stage outside `~/Applications` / `/Applications`, preserve team attribution across rebuilds, and leave zero dead `lsregister` records.
