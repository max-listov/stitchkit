import { lstat, mkdir, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { messageOf } from '../../internal/error-message';
import { createCandidateDirectory, removeAbandonedCandidates } from './bundle-candidates';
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
import {
  createDefaultMacosBundleSwapAdapter,
  type MacosBundleSwapAdapter,
  prepareSwapDarwin,
  safeForget,
  safeRegister,
} from './bundle-swap-adapter';
import { isProtectedMacosSystemPath, macosPathExists } from './runner';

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
  verify?: (
    appPath: string,
    phase: ReplaceAppBundlePhase,
  ) => Promise<TVerified> | TVerified;
  /**
   * Called when the candidate is copied and verified, right before it takes the place: for what has to
   * be short, such as asking the running app to quit. Throwing leaves everything as it was.
   */
  beforeSwap?: () => Promise<void> | void;
  /**
   * Called when the new bundle is in its place, verified and registered, before the leftovers are
   * tidied up: for starting it. Throwing does not take the new bundle away.
   */
  afterSwap?: () => Promise<void> | void;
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
  keepForRecovery: boolean;
}

async function discardStagedAndRestoreRegistration<TVerified>(
  run: SwapRun<TVerified>,
  restorePath: string | null,
): Promise<void> {
  try {
    if (run.shouldRegister && (await macosPathExists(run.stagedApp))) {
      await safeForget(run.adapter, run.stagedApp);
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
      if (run.shouldRegister) await safeForget(run.adapter, displacedPath);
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
    if (run.shouldRegister) await safeForget(run.adapter, run.stagedApp);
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
  await assertNoRecoveryMarkers(
    collectRecoveryRoots(stagingRoot, existingPath, isCaseRename),
  );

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

  const workDir = await createCandidateDirectory(stagingRoot.root);
  const stagedApp = join(workDir, expectedName);
  const backupPath = isCaseRename ? join(workDir, 'backup', actualName) : null;

  const run: SwapRun<TVerified> = {
    bundlePath,
    expectedName,
    stagedApp,
    workDir,
    shouldRegister,
    adapter,
    renameDir,
    verify: options.verify,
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

    if (actualName !== null && !isCaseRename && !options.adapter?.swapDirectories)
      try {
        prepareSwapDarwin();
      } catch (cause) {
        throw new MacosBundleInstallError(
          'SWAP_FAILED',
          `Failed to install staged bundle into ${bundlePath}: ${messageOf(cause)}`,
          { cause, rolledBack: false },
        );
      }
    await options.beforeSwap?.();
    const verified =
      isCaseRename && existingPath !== null && backupPath !== null
        ? await executeCaseRenameReplace(run, existingPath, backupPath)
        : await executeStandardReplace(run, actualName !== null);
    await options.afterSwap?.();
    // The bundle is in its place, so what cannot be tidied up is no failure.
    await removeAbandonedCandidates({
      stagingRoot,
      forget: shouldRegister ? (path) => safeForget(adapter, path) : undefined,
    }).catch(() => undefined);

    return {
      bundlePath,
      mode: isCaseRename
        ? 'case-renamed'
        : actualName !== null
          ? 'replaced'
          : 'installed',
      previousEntryName: isCaseRename ? actualName : null,
      stagingRoot,
      verified,
    };
  } finally {
    if (!run.keepForRecovery) {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      // `lsd` registers a bundle it noticed on its own schedule, so a record may appear after the
      // forget that preceded the removal. Once the files are gone no new one can.
      if (shouldRegister) {
        await safeForget(adapter, stagedApp);
        if (backupPath !== null) await safeForget(adapter, backupPath);
      }
      await removeDirIfEmpty(stagingRoot.root).catch(() => undefined);
      if (stagingRoot.kind === 'caches') {
        await removeDirIfEmpty(dirname(stagingRoot.root)).catch(() => undefined);
      }
    }
  }
}
