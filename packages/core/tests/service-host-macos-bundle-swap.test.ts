import { describe, expect, test } from 'bun:test';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createDefaultMacosBundleSwapAdapter,
  MACOS_BUNDLE_RECOVERY_MARKER,
  MacosBundleInstallError,
  type MacosBundleSwapAdapter,
  replaceAppBundle,
  resolveMacosBundleStagingRoot,
} from '../src/entrypoints/service-host/macos';
import { collectRecoveryRoots } from '../src/service-host/macos/bundle-staging';

async function swapTwoDirs(fromPath: string, toPath: string): Promise<void> {
  const tempPath = `${fromPath}.swap-tmp-${Math.random().toString(16).slice(2)}`;
  await rename(toPath, tempPath);
  await rename(fromPath, toPath);
  await rename(tempPath, fromPath);
}

async function exists(targetPath: string): Promise<boolean> {
  return lstat(targetPath).then(
    () => true,
    () => false,
  );
}

describe('service-host/macos resolveMacosBundleStagingRoot', () => {
  test('selects caches root for watched Applications (including subdirectories) on matching st_dev without creating directories, and falls back on mismatch or unwatched dirs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-staging-root-'));
    try {
      const appsDir = join(dir, 'Applications');
      const nestedAppsDir = join(appsDir, 'Utilities');
      const cachesDir = join(dir, 'Library', 'Caches');
      await mkdir(nestedAppsDir, { recursive: true });
      await mkdir(cachesDir, { recursive: true });

      const directTarget = join(appsDir, 'Example.app');
      const nestedTarget = join(nestedAppsDir, 'Nested.app');
      const unwatchedTarget = join(dir, 'Standalone', 'Example.app');

      // Matching st_dev under watched dir -> caches/install.noindex, without creating <bundleId> dir!
      const direct = await resolveMacosBundleStagingRoot({
        bundlePath: directTarget,
        bundleIdentifier: 'com.example.direct',
        watchedDirs: [appsDir],
        cachesDir,
      });
      expect(direct).toEqual({
        root: join(cachesDir, 'com.example.direct', 'install.noindex'),
        fallbackRoot: `${directTarget}.install.noindex`,
        kind: 'caches',
      });
      expect(await exists(join(cachesDir, 'com.example.direct'))).toBe(false);

      // Subdirectory under watched dir also routes to caches
      const nested = await resolveMacosBundleStagingRoot({
        bundlePath: nestedTarget,
        bundleIdentifier: 'com.example.nested',
        watchedDirs: [appsDir],
        cachesDir,
      });
      expect(nested.kind).toBe('caches');
      expect(nested.root).toBe(join(cachesDir, 'com.example.nested', 'install.noindex'));

      // st_dev mismatch -> falls back to sibling without creating caches/<bundleId>
      const crossVolume = await resolveMacosBundleStagingRoot({
        bundlePath: directTarget,
        bundleIdentifier: 'com.example.xdev',
        watchedDirs: [appsDir],
        cachesDir,
        deviceId: (targetPath) => (targetPath.startsWith(cachesDir) ? 200 : 100),
      });
      expect(crossVolume).toEqual({
        root: `${directTarget}.install.noindex`,
        fallbackRoot: `${directTarget}.install.noindex`,
        kind: 'sibling',
      });
      expect(await exists(join(cachesDir, 'com.example.xdev'))).toBe(false);

      // Unwatched directory or omitted bundleIdentifier -> sibling fallback
      const unwatched = await resolveMacosBundleStagingRoot({
        bundlePath: unwatchedTarget,
        bundleIdentifier: 'com.example.direct',
        watchedDirs: [appsDir],
        cachesDir,
      });
      expect(unwatched.kind).toBe('sibling');

      const omittedId = await resolveMacosBundleStagingRoot({
        bundlePath: directTarget,
        watchedDirs: [appsDir],
        cachesDir,
      });
      expect(omittedId.kind).toBe('sibling');

      // Dangling symlink at cachesDir falls back safely to sibling
      const danglingCaches = join(dir, 'DanglingCaches');
      await symlink(join(dir, 'nonexistent-volume-mount'), danglingCaches);
      const dangling = await resolveMacosBundleStagingRoot({
        bundlePath: directTarget,
        bundleIdentifier: 'com.example.dangling',
        watchedDirs: [appsDir],
        cachesDir: danglingCaches,
      });
      expect(dangling.kind).toBe('sibling');

      // Symlinked watched dir canonicalized via realpathFn even when subdirectory does not exist yet
      const resolvedViaRealpath = await resolveMacosBundleStagingRoot({
        bundlePath: '/var/custom-apps/Sub/Example.app',
        bundleIdentifier: 'com.example.sym',
        watchedDirs: ['/private/var/real-apps'],
        cachesDir: '/private/var/caches',
        realpathFn: async (p) => {
          if (p === '/var/custom-apps/Sub') {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
          return p === '/var/custom-apps' ? '/private/var/real-apps' : p;
        },
        deviceId: () => 42,
      });
      expect(resolvedViaRealpath.kind).toBe('caches');
      expect(resolvedViaRealpath.root).toBe(
        '/private/var/caches/com.example.sym/install.noindex',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('refuses unsafe bundleIdentifier, protected or watched cachesDir, and symlinked system parent targets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-staging-refuse-'));
    try {
      const appsDir = join(dir, 'Applications');
      await mkdir(appsDir, { recursive: true });
      const target = join(appsDir, 'Example.app');

      for (const badId of [
        '',
        '.',
        '..',
        'a/b',
        'a\\b',
        'bad id',
        'bad\0id',
        'bad\nid',
      ]) {
        await expect(
          resolveMacosBundleStagingRoot({
            bundlePath: target,
            bundleIdentifier: badId,
            watchedDirs: [appsDir],
          }),
        ).rejects.toMatchObject({ code: 'INVALID_PATH' });
      }

      // cachesDir inside watched Applications or protected /System is refused
      await expect(
        resolveMacosBundleStagingRoot({
          bundlePath: target,
          bundleIdentifier: 'com.example.app',
          watchedDirs: [appsDir],
          cachesDir: join(appsDir, 'Caches'),
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' });
      await expect(
        resolveMacosBundleStagingRoot({
          bundlePath: target,
          bundleIdentifier: 'com.example.app',
          watchedDirs: [appsDir],
          cachesDir: '/System/Library/Caches',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' });

      // Parent symlink pointing to protected /System is refused
      const sysLink = join(dir, 'sys-link');
      await symlink('/System', sysLink);
      await expect(
        resolveMacosBundleStagingRoot({
          bundlePath: join(sysLink, 'Evil.app'),
          bundleIdentifier: 'com.example.app',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('service-host/macos replaceAppBundle', () => {
  test('stages outside watched Applications, enforces canonical LaunchServices order, and cleans empty staging roots without touching sibling candidates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-replace-order-'));
    try {
      const appsDir = join(dir, 'Applications');
      const cachesDir = join(dir, 'Library', 'Caches');
      await mkdir(appsDir, { recursive: true });
      await mkdir(cachesDir, { recursive: true });
      const bundlePath = join(appsDir, 'Example.app');
      const expectedCacheRoot = join(cachesDir, 'com.example.app', 'install.noindex');

      // 1. Fresh install with sibling candidate preserved during cleanup; forget(staged) runs while staged still exists on disk
      const siblingWork = join(expectedCacheRoot, 'candidate-other-run');
      await mkdir(join(siblingWork, 'Example.app'), { recursive: true });

      const freshTrace: string[] = [];
      let seenStagedPath = '';
      const fresh = await replaceAppBundle<string>({
        bundlePath,
        bundleIdentifier: 'com.example.app',
        staging: { watchedDirs: [appsDir], cachesDir },
        async stage(stagedApp) {
          seenStagedPath = stagedApp;
          expect(stagedApp.startsWith(expectedCacheRoot)).toBe(true);
          expect(stagedApp.startsWith(appsDir)).toBe(false);
          await mkdir(join(stagedApp, 'Contents'), { recursive: true });
          await writeFile(join(stagedApp, 'Contents', 'v.txt'), 'v1', 'utf8');
        },
        verify(appPath, phase) {
          freshTrace.push(`verify:${phase}:${appPath}`);
          return `verified-${phase}`;
        },
        adapter: {
          swapDirectories: swapTwoDirs,
          async forgetRegistration(p) {
            freshTrace.push(`forget:${p}:exists=${await exists(p)}`);
          },
          async registerBundle(p) {
            freshTrace.push(`register:${p}`);
          },
        },
      });
      expect(fresh.mode).toBe('installed');
      expect(fresh.previousEntryName).toBeNull();
      expect(fresh.stagingRoot.kind).toBe('caches');
      expect(fresh.verified).toBe('verified-post-swap');
      expect(freshTrace).toEqual([
        `verify:pre-swap:${seenStagedPath}`,
        `forget:${seenStagedPath}:exists=true`,
        `verify:post-swap:${bundlePath}`,
        `register:${bundlePath}`,
        `forget:${seenStagedPath}:exists=false`,
      ]);
      // Sibling candidate was untouched!
      expect(await exists(join(siblingWork, 'Example.app'))).toBe(true);
      await rm(siblingWork, { recursive: true, force: true });

      // 2. Replace existing bundle: forget(installed) BEFORE swap, forget(staged) WHILE displaced still on disk, rm(staged) BEFORE register(installed), then empty cache parent rmdir'd!
      const replaceTrace: string[] = [];
      let stagedReplacePath = '';
      const replaced = await replaceAppBundle<string>({
        bundlePath,
        bundleIdentifier: 'com.example.app',
        staging: { watchedDirs: [appsDir], cachesDir },
        async stage(stagedApp) {
          stagedReplacePath = stagedApp;
          await mkdir(join(stagedApp, 'Contents'), { recursive: true });
          await writeFile(join(stagedApp, 'Contents', 'v.txt'), 'v2', 'utf8');
        },
        verify(appPath, phase) {
          replaceTrace.push(`verify:${phase}:${appPath}`);
          return phase;
        },
        adapter: {
          async swapDirectories(fromDir, toDir) {
            replaceTrace.push(`swap:${fromDir}->${toDir}`);
            await swapTwoDirs(fromDir, toDir);
          },
          async forgetRegistration(p) {
            replaceTrace.push(`forget:${p}:exists=${await exists(p)}`);
          },
          async registerBundle(p) {
            replaceTrace.push(
              `register:${p}:displacedGone=${!(await exists(stagedReplacePath))}`,
            );
          },
        },
      });
      expect(replaced.mode).toBe('replaced');
      expect(await readFile(join(bundlePath, 'Contents', 'v.txt'), 'utf8')).toBe('v2');
      expect(replaceTrace).toEqual([
        `verify:pre-swap:${stagedReplacePath}`,
        `forget:${bundlePath}:exists=true`,
        `swap:${stagedReplacePath}->${bundlePath}`,
        `verify:post-swap:${bundlePath}`,
        `forget:${stagedReplacePath}:exists=true`,
        `register:${bundlePath}:displacedGone=true`,
        `forget:${stagedReplacePath}:exists=false`,
      ]);
      // Both stagingRoot and parent <bundleId> cache dir cleaned via rmdir
      expect(await exists(expectedCacheRoot)).toBe(false);
      expect(await exists(join(cachesDir, 'com.example.app'))).toBe(false);
      expect(await exists(cachesDir)).toBe(true);

      // 3. registerWithLaunchServices: false skips all LS calls
      const skippedLsCalls: string[] = [];
      await replaceAppBundle({
        bundlePath,
        bundleIdentifier: 'com.example.app',
        registerWithLaunchServices: false,
        staging: { watchedDirs: [appsDir], cachesDir },
        async stage(stagedApp) {
          await mkdir(join(stagedApp, 'Contents'), { recursive: true });
          await writeFile(join(stagedApp, 'Contents', 'v.txt'), 'v3', 'utf8');
        },
        adapter: {
          swapDirectories: swapTwoDirs,
          async forgetRegistration(p) {
            skippedLsCalls.push(`forget:${p}`);
          },
          async registerBundle(p) {
            skippedLsCalls.push(`register:${p}`);
          },
        },
      });
      expect(skippedLsCalls).toEqual([]);
      expect(await readFile(join(bundlePath, 'Contents', 'v.txt'), 'utf8')).toBe('v3');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('enforces symmetric LaunchServices cleanup on EXDEV swap failure, rollback with throwing register, post-commit error preservation, and RECOVERY_REQUIRED', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-replace-failures-'));
    try {
      const appsDir = join(dir, 'Applications');
      const cachesDir = join(dir, 'Library', 'Caches');
      await mkdir(appsDir, { recursive: true });
      await mkdir(cachesDir, { recursive: true });
      const bundlePath = join(appsDir, 'Example.app');
      await mkdir(join(bundlePath, 'Contents'), { recursive: true });
      await writeFile(join(bundlePath, 'Contents', 'v.txt'), 'v1', 'utf8');

      // Case 1: SWAP_FAILED (EXDEV) forgets & deletes staged BEFORE best-effort register(installed) even when register throws
      const exdevTrace: string[] = [];
      let exdevStaged = '';
      await expect(
        replaceAppBundle({
          bundlePath,
          bundleIdentifier: 'com.example.fail',
          staging: { watchedDirs: [appsDir], cachesDir },
          async stage(stagedApp) {
            exdevStaged = stagedApp;
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
          },
          adapter: {
            async swapDirectories() {
              exdevTrace.push('swap-throw');
              throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
            },
            async forgetRegistration(p) {
              exdevTrace.push(`forget:${p}:exists=${await exists(p)}`);
            },
            async registerBundle(p) {
              exdevTrace.push(`register:${p}:stagedGone=${!(await exists(exdevStaged))}`);
              throw new Error('lsregister failed transiently');
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'SWAP_FAILED', rolledBack: false });
      expect(exdevTrace).toEqual([
        `forget:${bundlePath}:exists=true`,
        'swap-throw',
        `forget:${exdevStaged}:exists=true`,
        `register:${bundlePath}:stagedGone=true`,
        `forget:${exdevStaged}:exists=false`,
      ]);
      expect(await readFile(join(bundlePath, 'Contents', 'v.txt'), 'utf8')).toBe('v1');

      // Case 2: Post-swap verify failure rolls back, forgets+deletes staged BEFORE best-effort register(installed),
      // and a throwing registerBundle MUST NOT cause false ROLLBACK_FAILED!
      const rbTrace: string[] = [];
      let rbStaged = '';
      await expect(
        replaceAppBundle({
          bundlePath,
          bundleIdentifier: 'com.example.fail',
          staging: { watchedDirs: [appsDir], cachesDir },
          async stage(stagedApp) {
            rbStaged = stagedApp;
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
            await writeFile(join(stagedApp, 'Contents', 'v.txt'), 'bad-v2', 'utf8');
          },
          verify(_p, phase) {
            rbTrace.push(`verify:${phase}`);
            if (phase === 'post-swap') throw new Error('post-swap health check failed');
          },
          adapter: {
            async swapDirectories(fromDir, toDir) {
              rbTrace.push('swap');
              await swapTwoDirs(fromDir, toDir);
            },
            async forgetRegistration(p) {
              rbTrace.push(`forget:${p}:exists=${await exists(p)}`);
            },
            async registerBundle(p) {
              rbTrace.push(`register:${p}:stagedGone=${!(await exists(rbStaged))}`);
              throw new Error('lsd busy during rollback recovery');
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED', rolledBack: true });
      expect(rbTrace).toEqual([
        'verify:pre-swap',
        `forget:${bundlePath}:exists=true`,
        'swap',
        'verify:post-swap',
        `forget:${bundlePath}:exists=true`,
        'swap',
        `forget:${rbStaged}:exists=true`,
        `register:${bundlePath}:stagedGone=true`,
        `forget:${rbStaged}:exists=false`,
      ]);
      expect(await readFile(join(bundlePath, 'Contents', 'v.txt'), 'utf8')).toBe('v1');

      // Case 3: Post-commit registerBundle failure propagates untouched WITHOUT rolling back live bundle
      const lsBoom = new Error('lsregister -f post-commit error');
      await expect(
        replaceAppBundle({
          bundlePath,
          bundleIdentifier: 'com.example.fail',
          staging: { watchedDirs: [appsDir], cachesDir },
          async stage(stagedApp) {
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
            await writeFile(join(stagedApp, 'Contents', 'v.txt'), 'committed-v2', 'utf8');
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async () => undefined,
            async registerBundle() {
              throw lsBoom;
            },
          },
        }),
      ).rejects.toBe(lsBoom);
      expect(await readFile(join(bundlePath, 'Contents', 'v.txt'), 'utf8')).toBe(
        'committed-v2',
      );

      // Case 4: Stage error after creating stagedApp unregisters stagedApp before rm; missing dir fails STAGING_FAILED
      const buildFailForgotten: string[] = [];
      let partialStaged = '';
      await expect(
        replaceAppBundle({
          bundlePath,
          bundleIdentifier: 'com.example.fail',
          staging: { watchedDirs: [appsDir], cachesDir },
          async stage(stagedApp) {
            partialStaged = stagedApp;
            await mkdir(stagedApp, { recursive: true });
            throw new Error('compiler failed mid-build');
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            async forgetRegistration(p) {
              buildFailForgotten.push(`${p}:exists=${await exists(p)}`);
            },
            registerBundle: async () => undefined,
          },
        }),
      ).rejects.toMatchObject({ code: 'STAGING_FAILED', rolledBack: false });
      expect(buildFailForgotten).toEqual([`${partialStaged}:exists=false`]);

      await expect(
        replaceAppBundle({
          bundlePath,
          bundleIdentifier: 'com.example.fail',
          staging: { watchedDirs: [appsDir], cachesDir },
          stage: () => undefined,
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        }),
      ).rejects.toMatchObject({ code: 'STAGING_FAILED', rolledBack: false });

      // Case 5: Double failure writes 0o600 RECOVERY marker, preserves previous bundle, and blocks future runs with RECOVERY_REQUIRED
      let swapNum = 0;
      let caughtDouble: unknown;
      try {
        await replaceAppBundle({
          bundlePath,
          bundleIdentifier: 'com.example.fail',
          staging: { watchedDirs: [appsDir], cachesDir },
          async stage(stagedApp) {
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
            await writeFile(join(stagedApp, 'Contents', 'v.txt'), 'bad-v3', 'utf8');
          },
          verify(_p, phase) {
            if (phase === 'post-swap') throw new Error('post-swap broken');
          },
          adapter: {
            async swapDirectories(fromDir, toDir) {
              swapNum += 1;
              if (swapNum === 1) await swapTwoDirs(fromDir, toDir);
              else throw new Error('EIO on rollback swap');
            },
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        });
      } catch (err) {
        caughtDouble = err;
      }
      expect(caughtDouble).toBeInstanceOf(MacosBundleInstallError);
      const rbFailed =
        caughtDouble instanceof MacosBundleInstallError ? caughtDouble : null;
      expect(rbFailed?.code).toBe('ROLLBACK_FAILED');
      expect(rbFailed?.rolledBack).toBe(false);
      expect(rbFailed?.preservedPreviousBundlePath).toBeDefined();
      expect(rbFailed?.recoveryMarkerPath).toBeDefined();
      const markerPath = rbFailed?.recoveryMarkerPath ?? '';
      expect((await stat(markerPath)).mode & 0o777).toBe(0o600);
      expect(
        await readFile(
          join(rbFailed?.preservedPreviousBundlePath ?? '', 'Contents', 'v.txt'),
          'utf8',
        ),
      ).toBe('committed-v2');

      // Subsequent run refuses with RECOVERY_REQUIRED before staging anything
      let stageRan = false;
      await expect(
        replaceAppBundle({
          bundlePath,
          bundleIdentifier: 'com.example.fail',
          staging: { watchedDirs: [appsDir], cachesDir },
          stage() {
            stageRan = true;
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        }),
      ).rejects.toMatchObject({
        code: 'RECOVERY_REQUIRED',
        recoveryMarkerPath: markerPath,
      });
      expect(stageRan).toBe(false);

      // Removing recovery dir allows installs again, and a legacy fallback RECOVERY marker also blocks!
      await rm(dirname(markerPath), { recursive: true, force: true });
      const legacyDir = join(`${bundlePath}.install.noindex`, 'candidate-legacy');
      await mkdir(legacyDir, { recursive: true });
      const legacyMarker = join(legacyDir, MACOS_BUNDLE_RECOVERY_MARKER);
      await writeFile(legacyMarker, 'legacy recovery\n', 'utf8');
      await expect(
        replaceAppBundle({
          bundlePath,
          bundleIdentifier: 'com.example.fail',
          staging: { watchedDirs: [appsDir], cachesDir },
          stage() {
            stageRan = true;
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        }),
      ).rejects.toMatchObject({
        code: 'RECOVERY_REQUIRED',
        recoveryMarkerPath: legacyMarker,
      });
      expect(stageRan).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'darwin')(
    'without its native module it refuses while the app still runs',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-swap-module-'));
      try {
        const bundlePath = join(dir, 'Applications', 'Example.app');
        const told: string[] = [];
        const put = () =>
          replaceAppBundle({
            bundlePath,
            bundleIdentifier: 'com.example.app',
            staging: { watchedDirs: [], cachesDir: join(dir, 'Caches') },
            stage: async (stagedApp) => {
              await mkdir(stagedApp, { recursive: true });
            },
            beforeSwap: () => {
              told.push('quit');
            },
            adapter: {
              forgetRegistration: async (path) => {
                if (path === bundlePath) told.push('forget');
              },
              registerBundle: async () => undefined,
            },
          });
        // Nothing changes places here, so nothing has to be loaded.
        await put();
        expect(told).toEqual(['quit']);
        await expect(put()).rejects.toMatchObject({
          code: 'SWAP_FAILED',
          rolledBack: false,
        });
        expect(told).toEqual(['quit']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test('beforeSwap comes after the check and can refuse, afterSwap before the tidying and takes nothing back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-swap-hooks-'));
    try {
      const bundlePath = join(dir, 'Applications', 'Example.app');
      const trace: string[] = [];
      const put = (version: string, hooks: { before?: Error; after?: Error } = {}) =>
        replaceAppBundle({
          bundlePath,
          bundleIdentifier: 'com.example.app',
          staging: { watchedDirs: [], cachesDir: join(dir, 'Caches') },
          async stage(stagedApp) {
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
            await writeFile(join(stagedApp, 'Contents', 'v.txt'), version, 'utf8');
          },
          verify: (_, phase) => {
            trace.push(phase);
          },
          beforeSwap: () => {
            trace.push('before');
            if (hooks.before) throw hooks.before;
          },
          afterSwap: () => {
            trace.push('after');
            if (hooks.after) throw hooks.after;
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            async forgetRegistration() {
              trace.push('forget');
            },
            async registerBundle() {
              trace.push('register');
            },
          },
        });
      const version = () => readFile(join(bundlePath, 'Contents', 'v.txt'), 'utf8');
      await put('v1');
      trace.length = 0;
      await put('v2');
      expect(trace).toEqual([
        ...['pre-swap', 'before', 'forget', 'post-swap', 'forget', 'register'],
        ...['after', 'forget'],
      ]);
      const before = new Error('the app did not quit');
      trace.length = 0;
      await expect(put('v3', { before })).rejects.toBe(before);
      expect(await version()).toBe('v2');
      expect(trace).not.toContain('register');
      const after = new Error('the app did not start');
      await expect(put('v4', { after })).rejects.toBe(after);
      expect(await version()).toBe('v4');
      expect(await exists(join(dir, 'Caches', 'com.example.app'))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('removes what a killed installation left, and nothing of one that still runs or was marked', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-killed-'));
    try {
      const appsDir = join(dir, 'Applications');
      const cachesDir = join(dir, 'Library', 'Caches');
      const bundlePath = join(appsDir, 'Example.app');
      const root = join(cachesDir, 'com.example.killed', 'install.noindex');
      const beside = `${bundlePath}.install.noindex`;
      await mkdir(cachesDir, { recursive: true });
      const killed = Bun.spawn(['/bin/sh', '-c', 'exit 0']);
      await killed.exited;
      const left = async (directory: string, pid: number, app = 'Example.app') => {
        const candidate = join(directory, `candidate-${pid}-abc123`);
        await mkdir(join(candidate, app, 'Contents'), { recursive: true });
        return candidate;
      };
      const forgotten: string[] = [];
      const install = () =>
        replaceAppBundle({
          bundlePath,
          bundleIdentifier: 'com.example.killed',
          staging: { watchedDirs: [appsDir], cachesDir },
          stage: async (path) => {
            await mkdir(join(path, 'Contents'), { recursive: true });
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async (path) => {
              forgotten.push(path);
            },
            registerBundle: async () => undefined,
          },
        });

      const abandoned = [
        await left(root, killed.pid),
        await left(root, killed.pid, join('backup', 'example.app')),
        await left(beside, killed.pid),
      ];
      const running = await left(root, process.pid);
      await install();
      for (const path of abandoned) expect(await exists(path)).toBe(false);
      expect(await exists(beside)).toBe(false);
      expect(await exists(running)).toBe(true);
      expect(forgotten).toContain(
        join(root, `candidate-${killed.pid}-abc123`, 'Example.app'),
      );
      expect(forgotten).toContain(
        join(root, `candidate-${killed.pid}-abc123`, 'backup', 'example.app'),
      );
      await rm(running, { recursive: true });
      await install();
      expect(await exists(dirname(root))).toBe(false);

      // The only copy of an app is somebody's to look at.
      const marked = await left(root, killed.pid);
      await writeFile(join(marked, MACOS_BUNDLE_RECOVERY_MARKER), 'look here');
      await expect(install()).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
      expect(await exists(marked)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('handles APFS case-only rename with two-step rename, rollback, double failure, and canonical LaunchServices ordering', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-case-rename-'));
    try {
      const appsDir = join(dir, 'Applications');
      const cachesDir = join(dir, 'Library', 'Caches');
      await mkdir(appsDir, { recursive: true });
      await mkdir(cachesDir, { recursive: true });

      const wrongCase = join(appsDir, 'example.app');
      const expectedTarget = join(appsDir, 'Example.app');
      await mkdir(join(wrongCase, 'Contents'), { recursive: true });
      await writeFile(join(wrongCase, 'Contents', 'v.txt'), 'old-lower', 'utf8');

      // 1. Step 2 rename failure rolls back backup -> wrongCase (SWAP_FAILED, rolledBack: true)
      let renameCall = 0;
      await expect(
        replaceAppBundle({
          bundlePath: expectedTarget,
          bundleIdentifier: 'com.example.case',
          staging: { watchedDirs: [appsDir], cachesDir },
          async stage(stagedApp) {
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
            await writeFile(
              join(stagedApp, 'Contents', 'v.txt'),
              'new-step2-fail',
              'utf8',
            );
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            async renameDirectory(fromDir, toDir) {
              renameCall += 1;
              if (renameCall === 2) throw new Error('EXDEV on step 2');
              await rename(fromDir, toDir);
            },
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        }),
      ).rejects.toMatchObject({ code: 'SWAP_FAILED', rolledBack: true });
      expect(await readdir(appsDir)).toEqual(['example.app']);
      expect(await readFile(join(wrongCase, 'Contents', 'v.txt'), 'utf8')).toBe(
        'old-lower',
      );

      // 2. Post-swap verification failure restores wrongCase and swallows throwing LS recovery outside rollback try
      const caseRbTrace: string[] = [];
      await expect(
        replaceAppBundle({
          bundlePath: expectedTarget,
          bundleIdentifier: 'com.example.case',
          staging: { watchedDirs: [appsDir], cachesDir },
          async stage(stagedApp) {
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
            await writeFile(join(stagedApp, 'Contents', 'v.txt'), 'bad-case-v2', 'utf8');
          },
          verify(_p, phase) {
            caseRbTrace.push(`verify:${phase}`);
            if (phase === 'post-swap') throw new Error('case post-swap rejected');
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            async forgetRegistration(p) {
              caseRbTrace.push(`forget:${p}`);
            },
            async registerBundle(p) {
              caseRbTrace.push(`register:${p}`);
              throw new Error('lsregister throw must not cause ROLLBACK_FAILED');
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED', rolledBack: true });
      expect(caseRbTrace[0]).toBe('verify:pre-swap');
      expect(caseRbTrace[1]).toBe(`forget:${wrongCase}`);
      expect(caseRbTrace[2]).toContain('forget:');
      expect(caseRbTrace[3]).toBe('verify:post-swap');
      expect(caseRbTrace[4]).toBe(`forget:${expectedTarget}`);
      expect(caseRbTrace.at(-3)).toBe(`register:${wrongCase}`);
      expect(
        caseRbTrace.slice(-2).every((step) => step.includes('install.noindex')),
      ).toBe(true);
      expect(await readdir(appsDir)).toEqual(['example.app']);
      expect(await readFile(join(wrongCase, 'Contents', 'v.txt'), 'utf8')).toBe(
        'old-lower',
      );

      // 3. Successful case-only rename produces exact Example.app, unregisters old case AND stagedApp while on disk before rename, unregisters backup before rm, registers Example.app
      const okTrace: string[] = [];
      let observedBackup = '';
      let observedStaged = '';
      const ok = await replaceAppBundle({
        bundlePath: expectedTarget,
        bundleIdentifier: 'com.example.case',
        staging: { watchedDirs: [appsDir], cachesDir },
        async stage(stagedApp) {
          observedStaged = stagedApp;
          await mkdir(join(stagedApp, 'Contents'), { recursive: true });
          await writeFile(join(stagedApp, 'Contents', 'v.txt'), 'canonical-v2', 'utf8');
        },
        verify(p, phase) {
          okTrace.push(`verify:${phase}:${p}`);
        },
        adapter: {
          swapDirectories: swapTwoDirs,
          async renameDirectory(fromDir, toDir) {
            if (fromDir === wrongCase) observedBackup = toDir;
            await rename(fromDir, toDir);
          },
          async forgetRegistration(p) {
            okTrace.push(`forget:${p}:exists=${await exists(p)}`);
          },
          async registerBundle(p) {
            okTrace.push(`register:${p}:backupGone=${!(await exists(observedBackup))}`);
          },
        },
      });
      expect(ok.mode).toBe('case-renamed');
      expect(ok.previousEntryName).toBe('example.app');
      expect(observedBackup).toContain(`${join('backup', 'example.app')}`);
      expect(okTrace).toContain(`forget:${wrongCase}:exists=true`);
      expect(okTrace).toContain(`forget:${observedStaged}:exists=true`);
      expect(okTrace).toContain(`forget:${observedBackup}:exists=true`);
      // Both transient paths are forgotten again once nothing is left there to register.
      expect(okTrace.slice(-3)).toEqual([
        `register:${expectedTarget}:backupGone=true`,
        `forget:${observedStaged}:exists=false`,
        `forget:${observedBackup}:exists=false`,
      ]);
      expect(await readdir(appsDir)).toEqual(['Example.app']);
      expect(await readFile(join(expectedTarget, 'Contents', 'v.txt'), 'utf8')).toBe(
        'canonical-v2',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('createDefaultMacosBundleSwapAdapter returns a complete swap adapter and fresh-install double failure preserves recovery marker without preservedPreviousBundlePath', async () => {
    const adapter: MacosBundleSwapAdapter = createDefaultMacosBundleSwapAdapter();
    expect(typeof adapter.swapDirectories).toBe('function');
    expect(typeof adapter.renameDirectory).toBe('function');
    expect(typeof adapter.registerBundle).toBe('function');
    expect(typeof adapter.forgetRegistration).toBe('function');

    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-fresh-rb-'));
    try {
      const bundlePath = join(dir, 'Fresh.app');
      let renameCount = 0;
      let caught: unknown;
      try {
        await replaceAppBundle({
          bundlePath,
          async stage(stagedApp) {
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
          },
          verify(_p, phase) {
            if (phase === 'post-swap') throw new Error('fresh post-swap rejected');
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            async renameDirectory(fromDir, toDir) {
              renameCount += 1;
              if (renameCount === 1) await rename(fromDir, toDir);
              else throw new Error('EIO on fresh rollback rename');
            },
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MacosBundleInstallError);
      const err = caught instanceof MacosBundleInstallError ? caught : null;
      expect(err?.code).toBe('ROLLBACK_FAILED');
      expect(err?.preservedPreviousBundlePath).toBeUndefined();
      expect(err?.recoveryMarkerPath).toBeDefined();
      expect(await exists(err?.recoveryMarkerPath ?? '')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('guards case-rename legacy RECOVERY root, symlink/regular-file staging roots, case-rename step-1/step-2 failures, fresh rollback without LS register, and throwing forgetRegistration', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-edge-guards-'));
    try {
      const appsDir = join(dir, 'Applications');
      const cachesDir = join(dir, 'Library', 'Caches');
      await mkdir(appsDir, { recursive: true });
      await mkdir(cachesDir, { recursive: true });

      const wrongCase = join(appsDir, 'edge.app');
      const target = join(appsDir, 'Edge.app');
      await mkdir(join(wrongCase, 'Contents'), { recursive: true });

      // 1. RECOVERY marker inside ${existingPath}.install.noindex (wrong-case sibling root) blocks case-only rename
      const wrongCaseRecoveryDir = join(
        `${wrongCase}.install.noindex`,
        'candidate-stuck',
      );
      await mkdir(wrongCaseRecoveryDir, { recursive: true });
      const wrongCaseMarker = join(wrongCaseRecoveryDir, MACOS_BUNDLE_RECOVERY_MARKER);
      await writeFile(wrongCaseMarker, 'wrong-case recovery\n', 'utf8');
      await expect(
        replaceAppBundle({
          bundlePath: target,
          bundleIdentifier: 'com.example.edge',
          staging: { watchedDirs: [appsDir], cachesDir },
          stage: () => undefined,
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        }),
      ).rejects.toMatchObject({
        code: 'RECOVERY_REQUIRED',
        recoveryMarkerPath: wrongCaseMarker,
      });
      await rm(`${wrongCase}.install.noindex`, { recursive: true, force: true });

      // 2. Direct root/RECOVERY file blocks install too
      const cacheRoot = join(cachesDir, 'com.example.edge', 'install.noindex');
      await mkdir(cacheRoot, { recursive: true });
      const directMarker = join(cacheRoot, MACOS_BUNDLE_RECOVERY_MARKER);
      await writeFile(directMarker, 'direct root marker\n', 'utf8');
      await expect(
        replaceAppBundle({
          bundlePath: target,
          bundleIdentifier: 'com.example.edge',
          staging: { watchedDirs: [appsDir], cachesDir },
          stage: () => undefined,
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        }),
      ).rejects.toMatchObject({
        code: 'RECOVERY_REQUIRED',
        recoveryMarkerPath: directMarker,
      });
      await rm(join(cachesDir, 'com.example.edge'), { recursive: true, force: true });

      // 3. Symlinked staging root, symlinked <bundleId> cache parent, and regular-file staging root fail with INVALID_PATH (never RECOVERY_REQUIRED)
      const outside = join(dir, 'outside-target');
      await mkdir(outside, { recursive: true });
      await symlink(outside, join(cachesDir, 'com.example.edge'));
      await expect(
        replaceAppBundle({
          bundlePath: target,
          bundleIdentifier: 'com.example.edge',
          staging: { watchedDirs: [appsDir], cachesDir },
          stage: () => undefined,
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' });
      await rm(join(cachesDir, 'com.example.edge'), { force: true });

      await mkdir(join(cachesDir, 'com.example.edge'), { recursive: true });
      await writeFile(cacheRoot, 'not-a-dir', 'utf8');
      await expect(
        replaceAppBundle({
          bundlePath: target,
          bundleIdentifier: 'com.example.edge',
          staging: { watchedDirs: [appsDir], cachesDir },
          stage: () => undefined,
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' });
      await rm(join(cachesDir, 'com.example.edge'), { recursive: true, force: true });

      // 4. Case-rename step 1 failure restores LS registration cleanly even when forgetRegistration throws
      const step1Registered: string[] = [];
      await expect(
        replaceAppBundle({
          bundlePath: target,
          bundleIdentifier: 'com.example.edge',
          staging: { watchedDirs: [appsDir], cachesDir },
          async stage(stagedApp) {
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            async renameDirectory() {
              throw new Error('EACCES on step 1');
            },
            async forgetRegistration() {
              throw new Error('transient lsd error');
            },
            async registerBundle(p) {
              step1Registered.push(p);
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'SWAP_FAILED', rolledBack: false });
      expect(step1Registered).toEqual([wrongCase]);

      // 5. Case-rename step 2 double failure writes RECOVERY and preserves backupPath
      let renameAttempt = 0;
      let step2Double: unknown;
      try {
        await replaceAppBundle({
          bundlePath: target,
          bundleIdentifier: 'com.example.edge',
          staging: { watchedDirs: [appsDir], cachesDir },
          async stage(stagedApp) {
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            async renameDirectory(fromDir, toDir) {
              renameAttempt += 1;
              if (renameAttempt === 1) await rename(fromDir, toDir);
              else throw new Error(`rename failure #${renameAttempt}`);
            },
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        });
      } catch (err) {
        step2Double = err;
      }
      expect(step2Double).toBeInstanceOf(MacosBundleInstallError);
      const step2Err =
        step2Double instanceof MacosBundleInstallError ? step2Double : null;
      expect(step2Err?.code).toBe('ROLLBACK_FAILED');
      expect(step2Err?.preservedPreviousBundlePath).toContain(join('backup', 'edge.app'));
      expect(step2Err?.recoveryMarkerPath).toBeDefined();

      // 6. Fresh-install post-swap rollback NEVER calls registerBundle (restoreLsPath: null)
      const freshRegistered: string[] = [];
      await expect(
        replaceAppBundle({
          bundlePath: join(appsDir, 'BrandNew.app'),
          bundleIdentifier: 'com.example.fresh',
          staging: { watchedDirs: [appsDir], cachesDir },
          async stage(stagedApp) {
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
          },
          verify(_p, phase) {
            if (phase === 'post-swap') throw new Error('fresh reject');
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async () => undefined,
            async registerBundle(p) {
              freshRegistered.push(p);
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED', rolledBack: true });
      expect(freshRegistered).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('collectRecoveryRoots orders on-disk case sibling before target fallback for both caches and sibling modes', () => {
    const cachesOrder = collectRecoveryRoots(
      {
        kind: 'caches',
        root: '/Users/example-user/Library/Caches/com.example.app/install.noindex',
        fallbackRoot: '/Users/example-user/Applications/Edge.app.install.noindex',
      },
      '/Users/example-user/Applications/edge.app',
      true,
    );
    expect(cachesOrder).toEqual([
      '/Users/example-user/Library/Caches/com.example.app/install.noindex',
      '/Users/example-user/Applications/edge.app.install.noindex',
      '/Users/example-user/Applications/Edge.app.install.noindex',
    ]);

    const siblingOrder = collectRecoveryRoots(
      {
        kind: 'sibling',
        root: '/Users/example-user/Custom/Edge.app.install.noindex',
        fallbackRoot: '/Users/example-user/Custom/Edge.app.install.noindex',
      },
      '/Users/example-user/Custom/edge.app',
      true,
    );
    expect(siblingOrder).toEqual([
      '/Users/example-user/Custom/edge.app.install.noindex',
      '/Users/example-user/Custom/Edge.app.install.noindex',
    ]);
  });

  test('sibling-mode APFS case-rename reports on-disk RECOVERY casing, regular-file cachesDir falls back, and dangling parent is refused', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sk-bundle-swap-sibling-apfs-'));
    try {
      const customDir = join(dir, 'Custom');
      await mkdir(join(customDir, 'edge.app', 'Contents'), { recursive: true });
      const legacySibling = join(customDir, 'edge.app.install.noindex');
      await mkdir(legacySibling, { recursive: true });
      await writeFile(
        join(legacySibling, MACOS_BUNDLE_RECOVERY_MARKER),
        'previous failure\n',
      );

      let caught: unknown;
      try {
        await replaceAppBundle({
          bundlePath: join(customDir, 'Edge.app'),
          staging: { watchedDirs: [], cachesDir: join(dir, 'Caches') },
          async stage(stagedApp) {
            await mkdir(join(stagedApp, 'Contents'), { recursive: true });
          },
          adapter: {
            swapDirectories: swapTwoDirs,
            forgetRegistration: async () => undefined,
            registerBundle: async () => undefined,
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MacosBundleInstallError);
      const recoveryErr = caught instanceof MacosBundleInstallError ? caught : null;
      expect(recoveryErr?.code).toBe('RECOVERY_REQUIRED');
      expect(recoveryErr?.recoveryMarkerPath).toBe(
        join(legacySibling, MACOS_BUNDLE_RECOVERY_MARKER),
      );

      const appsDir = join(dir, 'Applications');
      await mkdir(appsDir, { recursive: true });
      const fileAsCaches = join(dir, 'not-a-dir-caches');
      await writeFile(fileAsCaches, 'file');
      await expect(
        resolveMacosBundleStagingRoot({
          bundlePath: join(appsDir, 'App.app'),
          bundleIdentifier: 'com.example.app',
          watchedDirs: [appsDir],
          cachesDir: fileAsCaches,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' });

      const danglingParent = join(dir, 'dangling-apps');
      await symlink(join(dir, 'does-not-exist'), danglingParent);
      await expect(
        resolveMacosBundleStagingRoot({
          bundlePath: join(danglingParent, 'App.app'),
          bundleIdentifier: 'com.example.app',
          watchedDirs: [appsDir],
          cachesDir: join(dir, 'Caches'),
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
