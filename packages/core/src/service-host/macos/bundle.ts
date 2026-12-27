import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { readRegularFile } from '../../files/regular-file';
import { writeFileAtomic } from '../../internal/atomic-file';
import { messageOf } from '../../internal/error-message';
import { computeSha256Hex } from '../artifact-manifest';
import {
  createDefaultLaunchdHostAdapter,
  lintLaunchdPlist,
  readLaunchdPlist,
} from '../launchd-plist';
import {
  BUNDLE_SPEC_DIGEST_PLIST_KEY,
  computeBundleSpecDigest,
  type MacosBundleDigestInput,
  renderBundleInfoPlist,
} from './bundle-plist';
import {
  assertCanonicalBundleTargetSafe,
  assertDirectoryNotSymlink,
  assertExistingBundleDirectory,
  assertNoRecoveryMarkers,
  collectRecoveryRoots,
  failInvalidBundlePath,
  findInstalledBundleEntryName,
  hasAsciiControlChar,
  MacosBundleInstallError,
  normalizeBundleTargetPath,
  type ResolveMacosBundleStagingRootOptions,
  resolveMacosBundleStagingRoot,
} from './bundle-staging';
import { replaceAppBundle } from './bundle-swap';
import {
  createDefaultMacosBundleSwapAdapter,
  type MacosBundleSwapAdapter,
} from './bundle-swap-adapter';
import { MacosCodesignError, resolveSigningIdentity, signBundle } from './codesign';
import { type VerifiedBundleSignature, verifySignedBundle } from './codesign-verify';
import { generateAppIconIcns } from './icon';
import { forgetRegistration, registerBundle } from './launch-services';
import {
  compileMacosLauncher,
  type MacosLauncherConfig,
  renderMacosLauncherSource,
} from './launcher';
import { createDefaultMacosCommandRunner, type MacosCommandRunner } from './runner';

/** Injectable host operations boundary for {@link ensureSignedBundle}. */
export interface MacosBundleHostAdapter extends MacosBundleSwapAdapter {
  runner: MacosCommandRunner;
  readPlist(plistPath: string): Promise<Record<string, unknown> | null>;
  lintPlist(plistPath: string): Promise<void>;
  rasterizeSvg?: (svg: string, sizePx: number, outPngPath: string) => Promise<void>;
}

/** Options for {@link ensureSignedBundle}. */
export interface EnsureSignedBundleOptions extends MacosBundleDigestInput {
  /** Absolute destination path ending in `.app` (never a symlink or system directory). */
  bundlePath: string;
  launcher: MacosLauncherConfig;
  signingIdentity?: string | null;
  expectedTeamId?: string;
  /** Rebuild and reinstall even when the existing bundle matches `specDigest` and verifies cleanly. */
  force?: boolean;
  /** Register the installed bundle with LaunchServices and forget displaced staging paths (default: `true`). */
  registerWithLaunchServices?: boolean;
  /** Optional post-swap check; throwing triggers automatic rollback to the previous bundle. */
  afterSwapVerify?: (signature: VerifiedBundleSignature) => Promise<void>;
  arch?: 'arm64' | 'x86_64';
  /** Override staging root discovery options (`watchedDirs`, `cachesDir`, `deviceId`, `realpathFn`). */
  staging?: Omit<ResolveMacosBundleStagingRootOptions, 'bundlePath' | 'bundleIdentifier'>;
  adapter?: Partial<MacosBundleHostAdapter>;
}

/** Outcome returned by {@link ensureSignedBundle}. */
export interface EnsureSignedBundleResult {
  state: 'current' | 'installed';
  bundlePath: string;
  specDigest: string;
  signature: VerifiedBundleSignature;
}

/** Build the default macOS bundle host adapter backed by real macOS utilities and Darwin N-API. */
export function createDefaultMacosBundleHostAdapter(
  overrides?: Partial<MacosBundleHostAdapter>,
): MacosBundleHostAdapter {
  const customRunner = overrides?.runner;
  const runner = customRunner ?? createDefaultMacosCommandRunner();
  const launchdAdapter = createDefaultLaunchdHostAdapter();
  const swapAdapter = createDefaultMacosBundleSwapAdapter({
    swapDirectories: overrides?.swapDirectories,
    renameDirectory: overrides?.renameDirectory,
    registerBundle:
      overrides?.registerBundle ??
      (customRunner !== undefined
        ? (appPath) => registerBundle({ bundlePath: appPath, runner: customRunner })
        : undefined),
    forgetRegistration:
      overrides?.forgetRegistration ??
      (customRunner !== undefined
        ? async (appPath) => {
            await forgetRegistration({ bundlePath: appPath, runner: customRunner });
          }
        : undefined),
  });
  return {
    ...swapAdapter,
    runner,
    readPlist:
      overrides?.readPlist ??
      ((plistPath) => readLaunchdPlist({ path: plistPath, adapter: launchdAdapter })),
    lintPlist:
      overrides?.lintPlist ??
      ((plistPath) => lintLaunchdPlist({ path: plistPath, adapter: launchdAdapter })),
    rasterizeSvg: overrides?.rasterizeSvg,
  };
}

/** The launcher of this very app: see `appIdentifier` of the launcher. */
const launcherOf = ({ launcher, bundleIdentifier }: EnsureSignedBundleOptions) => ({
  appIdentifier: bundleIdentifier,
  ...launcher,
});

function assertValidEntitlementsPath(entitlementsPath: string): void {
  if (
    !entitlementsPath.startsWith('/') ||
    hasAsciiControlChar(entitlementsPath) ||
    entitlementsPath.split('/').includes('..')
  ) {
    failInvalidBundlePath(
      `entitlementsPath must be a clean absolute path: ${JSON.stringify(entitlementsPath)}`,
    );
  }
}

async function inspectExistingInstalledBundle(
  existingPath: string,
  options: EnsureSignedBundleOptions,
  adapter: MacosBundleHostAdapter,
): Promise<{
  plist: Record<string, unknown> | null;
  signature: VerifiedBundleSignature | null;
}> {
  let plist: Record<string, unknown> | null = null;
  let plistMissing = false;
  try {
    plist = await adapter.readPlist(join(existingPath, 'Contents', 'Info.plist'));
    plistMissing = plist === null;
  } catch {
    // Info.plist exists or plutil failed (e.g. non-JSON <date>/<data>); still verify signature so team pinning never fails open.
    plist = null;
  }
  if (plistMissing) return { plist: null, signature: null };
  try {
    const signature = await verifySignedBundle({
      bundlePath: existingPath,
      expectedBundleId: options.bundleIdentifier,
      requireHardenedRuntime: false,
      runner: adapter.runner,
    });
    return { plist, signature };
  } catch (cause) {
    if (cause instanceof MacosCodesignError && cause.code === 'VERIFICATION_FAILED') {
      return { plist, signature: null };
    }
    throw cause;
  }
}

async function buildAndSignStagedBundle(
  options: EnsureSignedBundleOptions,
  stagedApp: string,
  infoPlist: string,
  entitlementsBytes: Uint8Array | null,
  resolvedIdentity: string | undefined,
  effectiveTeamId: string | undefined,
  adapter: MacosBundleHostAdapter,
): Promise<void> {
  const contentsDir = join(stagedApp, 'Contents');
  const macosDir = join(contentsDir, 'MacOS');
  const resourcesDir = join(contentsDir, 'Resources');
  await mkdir(macosDir, { recursive: true });
  await mkdir(resourcesDir, { recursive: true });

  const launcherOutputPath = join(macosDir, options.executableName);
  if (dirname(launcherOutputPath) !== macosDir) {
    failInvalidBundlePath(
      `executableName must stay inside Contents/MacOS: ${JSON.stringify(options.executableName)}`,
    );
  }

  await compileMacosLauncher({
    config: launcherOf(options),
    outputPath: launcherOutputPath,
    arch: options.arch,
    runner: adapter.runner,
  });

  if (options.icon !== undefined) {
    await generateAppIconIcns({
      source: options.icon,
      outputPath: join(resourcesDir, 'AppIcon.icns'),
      runner: adapter.runner,
      rasterizeSvg: adapter.rasterizeSvg,
    });
  }

  const infoPlistPath = join(contentsDir, 'Info.plist');
  await writeFileAtomic(infoPlistPath, infoPlist, { mode: 0o644 });
  await adapter.lintPlist(infoPlistPath);

  let stagedEntitlementsPath: string | undefined;
  if (entitlementsBytes !== null) {
    stagedEntitlementsPath = join(dirname(stagedApp), 'entitlements.plist');
    await writeFile(stagedEntitlementsPath, entitlementsBytes, { mode: 0o600 });
  }

  const identity =
    resolvedIdentity ??
    (await resolveSigningIdentity({
      identity: options.signingIdentity,
      teamId: effectiveTeamId,
      runner: adapter.runner,
    }));
  await signBundle({
    bundlePath: stagedApp,
    identity,
    hardenedRuntime: options.requireHardenedRuntime ?? true,
    entitlementsPath: stagedEntitlementsPath,
    runner: adapter.runner,
  });
}

/**
 * Idempotently build, sign, pre-verify, atomically swap via {@link replaceAppBundle},
 * post-verify, preserve installed team pinning, and register a macOS `.app` launcher bundle.
 * Preserves staging with a `RECOVERY` marker and reports `preservedPreviousBundlePath` on double failure.
 */
export async function ensureSignedBundle(
  rawOptions: EnsureSignedBundleOptions,
): Promise<EnsureSignedBundleResult> {
  const bundlePath = normalizeBundleTargetPath(rawOptions.bundlePath);
  await assertCanonicalBundleTargetSafe(bundlePath, rawOptions.staging?.realpathFn);
  const options: EnsureSignedBundleOptions =
    bundlePath === rawOptions.bundlePath ? rawOptions : { ...rawOptions, bundlePath };

  const parentDir = dirname(bundlePath);
  const expectedName = basename(bundlePath);
  const actualName = await findInstalledBundleEntryName(bundlePath);
  const existingPath = actualName !== null ? join(parentDir, actualName) : null;
  if (existingPath !== null) await assertExistingBundleDirectory(existingPath);
  const isCaseRename = actualName !== null && actualName !== expectedName;

  const adapter = createDefaultMacosBundleHostAdapter(options.adapter);
  const existing =
    existingPath !== null
      ? await inspectExistingInstalledBundle(existingPath, options, adapter)
      : { plist: null, signature: null };
  const installedTeam = existing.signature?.teamIdentifier ?? null;
  const effectiveTeamId = options.expectedTeamId ?? installedTeam ?? undefined;

  // Validate explicit signingIdentity BEFORE RECOVERY / state: 'current' so forbidden identities
  // (e.g. null, ad-hoc '-') and mismatched teams always fail closed immediately.
  const resolvedExplicitIdentity =
    options.signingIdentity !== undefined
      ? await resolveSigningIdentity({
          identity: options.signingIdentity,
          teamId: effectiveTeamId,
          runner: adapter.runner,
        })
      : undefined;

  if (
    installedTeam !== null &&
    options.expectedTeamId !== undefined &&
    options.expectedTeamId !== installedTeam
  ) {
    throw new MacosBundleInstallError(
      'VERIFICATION_FAILED',
      `Installed bundle at ${existingPath ?? bundlePath} is signed by team ${installedTeam}, expected ${options.expectedTeamId}; remove the installed bundle to change teams on purpose`,
    );
  }

  // Enforce staging symlink & RECOVERY pre-checks BEFORE state: 'current' so broken rollbacks never appear current.
  const stagingRoot = await resolveMacosBundleStagingRoot({
    bundlePath,
    bundleIdentifier: options.bundleIdentifier,
    ...options.staging,
  });
  if (stagingRoot.kind === 'caches')
    await assertDirectoryNotSymlink(dirname(stagingRoot.root));
  await assertNoRecoveryMarkers(
    collectRecoveryRoots(stagingRoot, existingPath, isCaseRename),
  );

  let entitlementsBytes: Uint8Array | null = null;
  let entitlementsSha256: string | null = null;
  if (options.entitlementsPath !== undefined) {
    assertValidEntitlementsPath(options.entitlementsPath);
    try {
      entitlementsBytes = await readRegularFile(options.entitlementsPath);
      entitlementsSha256 = computeSha256Hex(entitlementsBytes);
    } catch (cause) {
      throw new MacosBundleInstallError(
        'STAGING_FAILED',
        `Unable to read entitlementsPath ${options.entitlementsPath}: ${messageOf(cause)}`,
        { cause },
      );
    }
  }

  const specDigest = computeBundleSpecDigest(
    {
      ...options,
      entitlementsSha256,
      signingIdentity: resolvedExplicitIdentity ?? options.signingIdentity,
    },
    renderMacosLauncherSource(launcherOf(options)),
  );

  // Validate Info.plist fields (including executableName segment safety) BEFORE state: 'current' or clang compilation.
  const renderedInfoPlist = renderBundleInfoPlist({
    bundleIdentifier: options.bundleIdentifier,
    bundleName: options.bundleName,
    displayName: options.displayName,
    executableName: options.executableName,
    bundleVersion: options.bundleVersion,
    shortVersionString: options.shortVersionString,
    iconFile: options.icon !== undefined ? 'AppIcon' : undefined,
    lsBackgroundOnly: options.lsBackgroundOnly,
    lsUIElement: options.lsUIElement,
    lsMinimumSystemVersion: options.lsMinimumSystemVersion,
    specDigest,
    extraEntries: options.extraInfoPlistEntries,
  });

  const requireHardenedRuntime = options.requireHardenedRuntime ?? true;
  if (
    !options.force &&
    !isCaseRename &&
    existing.plist !== null &&
    existing.signature !== null &&
    existing.plist[BUNDLE_SPEC_DIGEST_PLIST_KEY] === specDigest &&
    (!requireHardenedRuntime || existing.signature.hasHardenedRuntime) &&
    (options.expectedTeamId === undefined ||
      existing.signature.teamIdentifier === options.expectedTeamId)
  ) {
    return {
      state: 'current',
      bundlePath,
      specDigest,
      signature: existing.signature,
    };
  }

  let stagedCdHash: string | undefined;
  const replaced = await replaceAppBundle<VerifiedBundleSignature>({
    bundlePath,
    bundleIdentifier: options.bundleIdentifier,
    staging: options.staging,
    registerWithLaunchServices: options.registerWithLaunchServices,
    adapter,
    stage: (stagedApp) =>
      buildAndSignStagedBundle(
        options,
        stagedApp,
        renderedInfoPlist,
        entitlementsBytes,
        resolvedExplicitIdentity,
        effectiveTeamId,
        adapter,
      ),
    verify: async (appPath, phase) => {
      const signature = await verifySignedBundle({
        bundlePath: appPath,
        expectedBundleId: options.bundleIdentifier,
        expectedTeamId: effectiveTeamId,
        requireHardenedRuntime,
        runner: adapter.runner,
      });
      if (phase === 'pre-swap') {
        stagedCdHash = signature.cdHash;
        return signature;
      }
      if (stagedCdHash !== undefined && signature.cdHash !== stagedCdHash) {
        throw new MacosBundleInstallError(
          'VERIFICATION_FAILED',
          `Post-swap CDHash mismatch for ${bundlePath}: expected ${stagedCdHash}, observed ${signature.cdHash}`,
        );
      }
      if (options.afterSwapVerify !== undefined) await options.afterSwapVerify(signature);
      return signature;
    },
  });

  if (replaced.verified === undefined) {
    throw new MacosBundleInstallError(
      'VERIFICATION_FAILED',
      `Post-swap verification returned no signature for ${bundlePath}`,
    );
  }
  return {
    state: 'installed',
    bundlePath: replaced.bundlePath,
    specDigest,
    signature: replaced.verified,
  };
}
