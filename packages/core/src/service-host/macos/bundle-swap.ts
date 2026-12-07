import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  loadDarwinBinding,
  requireDarwinServiceHostMethod,
} from '../../internal/darwin-binding';
import { messageOf } from '../../internal/error-message';
import {
  assertCanonicalBundleTargetSafe,
  assertDirectoryNotSymlink,
  assertExistingBundleDirectory,
  assertNoRecoveryMarkers,
  collectRecoveryRoots,
  findInstalledBundleEntryName,
  MacosBundleInstallError,
  type MacosBundleStagingRoot,
  normalizeBundleTargetPath,
  type ResolveMacosBundleStagingRootOptions,
  removeDirIfEmpty,
  resolveMacosBundleStagingRoot,
  writeRecoveryMarker,
} from './bundle-staging';
import { forgetRegistration, registerBundle } from './launch-services';
import { isProtectedMacosSystemPath, macosPathExists } from './runner';

/** Injectable filesystem swap and LaunchServices host adapter for {@link replaceAppBundle}. */
export interface MacosBundleSwapAdapter {
  swapDirectories(fromDirPath: string, toDirPath: string): Promise<void>;
  /** Optional directory rename hook (defaults to `node:fs/promises` `rename`). */
  renameDirectory?: (fromDirPath: string, toDirPath: string) => Promise<void>;
  registerBundle(appPath: string): Promise<void>;
  forgetRegistration(appPath: string): Promise<void>;
}

/** Verification phase passed to {@link ReplaceAppBundleOptions.verify}. */
export type ReplaceAppBundlePhase = 'pre-swap' | 'post-swap';

/** Options for {@link replaceAppBundle}. */
export interface ReplaceAppBundleOptions<TVerified = void> {
  /** Absolute destination path ending in `.app` (never a symlink or protected system root). */
  bundlePath: string;
  /** Optional bundle identifier enabling off-Applications staging under `~/Library/Caches/<bundleIdentifier>/install.noindex`. */
  bundleIdentifier?: string;
  /** Populate the candidate `.app` bundle at `stagedAppPath` inside the isolated same-volume staging directory. */
  stage: (stagedAppPath: string) => Promise<void> | void;
  /**
   * Optional verifier invoked before swap (`'pre-swap'`) on the staged candidate and after swap
   * (`'post-swap'`) on the live destination. Throwing during `'post-swap'` triggers rollback.
   */
  verify?: (appPath: string, phase: ReplaceAppBundlePhase) => Promise<TVerified> | TVerified;
  /** Maintain LaunchServices registrations across the swap lifecycle (default: `true`). */
  registerWithLaunchServices?: boolean;
  /** Override staging root discovery options (`watchedDirs`, `cachesDir`, `deviceId`, `realpathFn`). */
  staging?: Omit<ResolveMacosBundleStagingRootOptions, 'bundlePath' | 'bundleIdentifier'>;
  /** Injectable swap, rename, and LaunchServices adapter. */
  adapter?: Partial<MacosBundleSwapAdapter>;
}

/** Outcome returned by {@link replaceAppBundle}. */
export interface ReplaceAppBundleResult<TVerified = void> {
  bundlePath: string;
  /** `'installed'` on fresh install, `'replaced'` on same-case `RENAME_SWAP`, `'case-renamed'` on APFS case-normalizing replace. */
  mode: 'installed' | 'replaced' | 'case-renamed';
  /** Prior on-disk directory entry name when `mode === 'case-renamed'`, otherwise `null`. */
  previousEntryName: string | null;
  /** Same-volume staging root selected for this run. */
  stagingRoot: MacosBundleStagingRoot;
  /** Value returned by `verify(bundlePath, 'post-swap')`, or `undefined` when `verify` was omitted. */
  verified: TVerified | undefined;
}

/** Atomically exchange two directories using pinned `dirfd`s and `renameatx_np(..., RENAME_SWAP)`. */
export async function swapDirectoriesDarwin(
  fromDirPath: string,
  toDirPath: string,
): Promise<void> {
  const renameSwapAt = requireDarwinServiceHostMethod(loadDarwinBinding(), 'renameSwapAt');
  const flags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY;
  const fromParent = await open(dirname(fromDirPath), flags);
  try {
    const toParent = await open(dirname(toDirPath), flags);
    try {
      renameSwapAt(fromParent.fd, basename(fromDirPath), toParent.fd, basename(toDirPath));
    } finally {
      await toParent.close();
    }
  } finally {
    await fromParent.close();
  }
}

/**
 * Build the default swap and LaunchServices adapter backed by Darwin N-API `renameSwapAt`
 * and `lsregister` (honoring `STITCHKIT_DISABLE_HOST_LSREGISTER` when not overridden).
 */
export function createDefaultMacosBundleSwapAdapter(
  overrides?: Partial<MacosBundleSwapAdapter>,
): MacosBundleSwapAdapter {
  return {
    swapDirectories: overrides?.swapDirectories ?? swapDirectoriesDarwin,
    renameDirectory: overrides?.renameDirectory ?? rename,
    registerBundle:
      overrides?.registerBundle ?? ((appPath) => registerBundle({ bundlePath: appPath })),
    forgetRegistration:
      overrides?.forgetRegistration ??
      (async (appPath) => {
        await forgetRegistration({ bundlePath: appPath });
      }),
  };
}

async function safeForget(adapter: MacosBundleSwapAdapter, appPath: string): Promise<void> {
  try {
    await adapter.forgetRegistration(appPath);
  } catch {
    // Best-effort LaunchServices cleanup must never mask primary install or rollback errors.
  }
}

async function safeRegister(adapter: MacosBundleSwapAdapter, appPath: string): Promise<void> {
  try {
    await adapter.registerBundle(appPath);
  } catch {
    // Best-effort LaunchServices recovery must never mask swap failures or cause false ROLLBACK_FAILED.
  }
}

async function assertStagedBundleDirectory(stagedApp: string): Promise<void> {
  try {
    const stats = await lstat(stagedApp);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new MacosBundleInstallError(
        'STAGING_FAILED',
        `Staged candidate at ${stagedApp} must be a non-symlink directory`,
      );
    }
  } catch (cause) {
    if (cause instanceof MacosBundleInstallError) throw cause;
    throw new MacosBundleInstallError(
      'STAGING_FAILED',
      `Staged candidate was not produced at ${stagedApp}: ${messageOf(cause)}`,
      { cause },
    );
  }
}

interface SwapRun<TVerified> {
  bundlePath: string;
  expectedName: string;
  stagedApp: string;
  workDir: string;
  shouldRegister: boolean;
  adapter: MacosBundleSwapAdapter;
  renameDir: (from: string, to: string) => Promise<void>;
  verify: ReplaceAppBundleOptions<TVerified>['verify'];
  displacedForgotten: boolean;
  keepForRecovery: boolean;
}

async function discardStagedAndRestoreRegistration<TVerified>(
  run: SwapRun<TVerified>,
  restorePath: string | null,
): Promise<void> {
  try {
    if (run.shouldRegister && (await macosPathExists(run.stagedApp))) {
      await safeForget(run.adapter, run.stagedApp);
      run.displacedForgotten = true;
    }
    await rm(run.stagedApp, { recursive: true, force: true }).catch(() => undefined);
  } finally {
    if (run.shouldRegister && restorePath !== null) {
      await safeRegister(run.adapter, restorePath);
    }
  }
}

async function commitAndRegister<TVerified>(
  run: SwapRun<TVerified>,
  displacedPath: string | null,
  removeDisplaced: boolean,
): Promise<void> {
  let cleanupError: unknown;
  try {
    if (displacedPath !== null) {
      if (run.shouldRegister) {
        await safeForget(run.adapter, displacedPath);
        run.displacedForgotten = true;
      }
      if (removeDisplaced) {
        await rm(displacedPath, { recursive: true, force: true });
      }
    }
  } catch (err) {
    cleanupError = err;
  } finally {
    if (run.shouldRegister) {
      if (cleanupError === undefined) await run.adapter.registerBundle(run.bundlePath);
      else await safeRegister(run.adapter, run.bundlePath);
    }
  }
  if (cleanupError !== undefined) throw cleanupError;
}

async function failRollback<TVerified>(
  run: SwapRun<TVerified>,
  cause: unknown,
  rollbackError: unknown,
  preservedPreviousBundlePath: string | undefined,
): Promise<never> {
  run.keepForRecovery = true;
  const detail = `${messageOf(cause)}; rollback also failed: ${messageOf(rollbackError)}`;
  const recoveryMarkerPath = await writeRecoveryMarker(run.workDir, [
    detail,
    `cause: ${messageOf(cause)}`,
    `rollback: ${messageOf(rollbackError)}`,
    ...(preservedPreviousBundlePath !== undefined
      ? [`preserved: ${preservedPreviousBundlePath}`]
      : []),
  ]);
  const message =
    recoveryMarkerPath === undefined
      ? `${detail}; warning: failed to write RECOVERY marker, so subsequent runs will not automatically block with RECOVERY_REQUIRED`
      : detail;
  throw new MacosBundleInstallError('ROLLBACK_FAILED', message, {
    cause,
    rolledBack: false,
    rollbackError,
    preservedPreviousBundlePath,
    recoveryMarkerPath,
  });
}

async function verifyOrRollback<TVerified>(
  run: SwapRun<TVerified>,
  params: {
    checkCase: boolean;
    rollbackFiles: () => Promise<void>;
    restoreLsPath: string | null;
    preservedOnFailure: string | undefined;
  },
): Promise<TVerified | undefined> {
  try {
    if (params.checkCase) {
      const installedName = await findInstalledBundleEntryName(run.bundlePath);
      if (installedName !== run.expectedName) {
        throw new MacosBundleInstallError(
          'VERIFICATION_FAILED',
          `Installed bundle directory is ${installedName ?? 'missing'}, expected ${run.expectedName}`,
        );
      }
    }
    return run.verify !== undefined
      ? await run.verify(run.bundlePath, 'post-swap')
      : undefined;
  } catch (verifyCause) {
    if (run.shouldRegister) await safeForget(run.adapter, run.bundlePath);
    try {
      await params.rollbackFiles();
    } catch (rbErr) {
      return await failRollback(run, verifyCause, rbErr, params.preservedOnFailure);
    }
    // Outside rollback try so an LS refresh error never causes a false ROLLBACK_FAILED.
    await discardStagedAndRestoreRegistration(run, params.restoreLsPath);
    throw new MacosBundleInstallError('VERIFICATION_FAILED', messageOf(verifyCause), {
      cause: verifyCause,
      rolledBack: true,
    });
  }
}

async function executeCaseRenameReplace<TVerified>(
  run: SwapRun<TVerified>,
  existingPath: string,
  backupPath: string,
): Promise<TVerified | undefined> {
  await mkdir(dirname(backupPath), { recursive: true, mode: 0o700 });
  if (run.shouldRegister) await safeForget(run.adapter, existingPath);

  try {
    await run.renameDir(existingPath, backupPath);
  } catch (swapCause) {
    await discardStagedAndRestoreRegistration(run, existingPath);
    throw new MacosBundleInstallError(
      'SWAP_FAILED',
      `Failed to move existing bundle ${existingPath} aside: ${messageOf(swapCause)}`,
      { cause: swapCause, rolledBack: false },
    );
  }

  if (run.shouldRegister) await safeForget(run.adapter, run.stagedApp);
  try {
    await run.renameDir(run.stagedApp, run.bundlePath);
  } catch (swapCause) {
    try {
      await run.renameDir(backupPath, existingPath);
    } catch (rbErr) {
      return await failRollback(run, swapCause, rbErr, backupPath);
    }
    await discardStagedAndRestoreRegistration(run, existingPath);
    throw new MacosBundleInstallError(
      'SWAP_FAILED',
      `Failed to move staged bundle into ${run.bundlePath}: ${messageOf(swapCause)}`,
      { cause: swapCause, rolledBack: true },
    );
  }

  const verified = await verifyOrRollback(run, {
    checkCase: true,
    rollbackFiles: async () => {
      await run.renameDir(run.bundlePath, run.stagedApp);
      await run.renameDir(backupPath, existingPath);
    },
    restoreLsPath: existingPath,
    preservedOnFailure: backupPath,
  });

  // Committed: post-swap verification passed; never roll back on cleanup or LS registration errors.
  await commitAndRegister(run, backupPath, true);
  return verified;
}

async function executeStandardReplace<TVerified>(
  run: SwapRun<TVerified>,
  replacing: boolean,
): Promise<TVerified | undefined> {
  if (replacing) {
    if (run.shouldRegister) await safeForget(run.adapter, run.bundlePath);
    try {
      await run.adapter.swapDirectories(run.stagedApp, run.bundlePath);
    } catch (swapCause) {
      await discardStagedAndRestoreRegistration(run, run.bundlePath);
      throw new MacosBundleInstallError(
        'SWAP_FAILED',
        `Failed to install staged bundle into ${run.bundlePath}: ${messageOf(swapCause)}`,
        { cause: swapCause, rolledBack: false },
      );
    }
  } else {
    if (run.shouldRegister) {
      await safeForget(run.adapter, run.stagedApp);
      run.displacedForgotten = true;
    }
    try {
      await run.renameDir(run.stagedApp, run.bundlePath);
    } catch (swapCause) {
      throw new MacosBundleInstallError(
        'SWAP_FAILED',
        `Failed to install staged bundle into ${run.bundlePath}: ${messageOf(swapCause)}`,
        { cause: swapCause, rolledBack: false },
      );
    }
  }

  const verified = await verifyOrRollback(run, {
    checkCase: false,
    rollbackFiles: async () => {
      if (replacing) await run.adapter.swapDirectories(run.stagedApp, run.bundlePath);
      else await run.renameDir(run.bundlePath, run.stagedApp);
    },
    restoreLsPath: replacing ? run.bundlePath : null,
    preservedOnFailure: replacing ? run.stagedApp : undefined,
  });

  // Committed: post-swap verification passed; never roll back on cleanup or LS registration errors.
  await commitAndRegister(run, replacing ? run.stagedApp : null, replacing);
  return verified;
}

/**
 * Stage, verify, atomically install (`renameatx_np(..., RENAME_SWAP)` or APFS case-normalizing
 * two-step rename), post-verify, and register any macOS `.app` bundle with canonical LaunchServices
 * ordering and `RECOVERY`-marked rollback preservation on double failure.
 */
export async function replaceAppBundle<TVerified = void>(
  options: ReplaceAppBundleOptions<TVerified>,
): Promise<ReplaceAppBundleResult<TVerified>> {
  const bundlePath = normalizeBundleTargetPath(options.bundlePath);
  await assertCanonicalBundleTargetSafe(bundlePath, options.staging?.realpathFn);

  const parentDir = dirname(bundlePath);
  const expectedName = basename(bundlePath);
  const actualName = await findInstalledBundleEntryName(bundlePath);
  const existingPath = actualName !== null ? join(parentDir, actualName) : null;
  if (existingPath !== null) await assertExistingBundleDirectory(existingPath);

  const isCaseRename = actualName !== null && actualName !== expectedName;
  const stagingRoot = await resolveMacosBundleStagingRoot({
    bundlePath,
    bundleIdentifier: options.bundleIdentifier,
    ...options.staging,
  });
  if (stagingRoot.kind === 'caches')
    await assertDirectoryNotSymlink(dirname(stagingRoot.root));
  await assertNoRecoveryMarkers(collectRecoveryRoots(stagingRoot, existingPath, isCaseRename));

  const adapter = createDefaultMacosBundleSwapAdapter(options.adapter);
  const renameDir = adapter.renameDirectory ?? rename;
  const shouldRegister = options.registerWithLaunchServices ?? true;

  await mkdir(parentDir, { recursive: true });
  await mkdir(stagingRoot.root, { recursive: true, mode: 0o700 });
  if (stagingRoot.kind === 'caches')
    await assertDirectoryNotSymlink(dirname(stagingRoot.root));
  await assertDirectoryNotSymlink(stagingRoot.root);
  const resolvedStagingRoot = await realpath(stagingRoot.root);
  if (
    isProtectedMacosSystemPath(
      resolvedStagingRoot,
      stagingRoot.kind === 'sibling' ? { applications: 'install-target' } : undefined,
    )
  ) {
    throw new MacosBundleInstallError(
      'INVALID_PATH',
      `Refusing to stage macOS bundle inside protected path: ${resolvedStagingRoot}`,
      { rolledBack: false },
    );
  }

  const workDir = await mkdtemp(join(stagingRoot.root, 'candidate-'));
  const stagedApp = join(workDir, expectedName);
  const backupPath = actualName !== null ? join(workDir, 'backup', actualName) : null;

  const run: SwapRun<TVerified> = {
    bundlePath,
    expectedName,
    stagedApp,
    workDir,
    shouldRegister,
    adapter,
    renameDir,
    verify: options.verify,
    displacedForgotten: false,
    keepForRecovery: false,
  };

  try {
    try {
      await options.stage(stagedApp);
      await assertStagedBundleDirectory(stagedApp);
    } catch (cause) {
      if (cause instanceof MacosBundleInstallError) throw cause;
      throw new MacosBundleInstallError('STAGING_FAILED', messageOf(cause), {
        cause,
        rolledBack: false,
      });
    }
    if (options.verify !== undefined) {
      try {
        await options.verify(stagedApp, 'pre-swap');
      } catch (cause) {
        if (cause instanceof MacosBundleInstallError) throw cause;
        throw new MacosBundleInstallError('VERIFICATION_FAILED', messageOf(cause), {
          cause,
          rolledBack: false,
        });
      }
    }

    const verified =
      isCaseRename && existingPath !== null && backupPath !== null
        ? await executeCaseRenameReplace(run, existingPath, backupPath)
        : await executeStandardReplace(run, actualName !== null);

    return {
      bundlePath,
      mode: isCaseRename ? 'case-renamed' : actualName !== null ? 'replaced' : 'installed',
      previousEntryName: isCaseRename ? actualName : null,
      stagingRoot,
      verified,
    };
  } finally {
    if (!run.keepForRecovery) {
      try {
        if (shouldRegister && !run.displacedForgotten) {
          if (await macosPathExists(stagedApp)) await safeForget(adapter, stagedApp);
          if (backupPath !== null && (await macosPathExists(backupPath))) {
            await safeForget(adapter, backupPath);
          }
        }
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        await removeDirIfEmpty(stagingRoot.root).catch(() => undefined);
        if (stagingRoot.kind === 'caches') {
          await removeDirIfEmpty(dirname(stagingRoot.root)).catch(() => undefined);
        }
      }
    }
  }
}
