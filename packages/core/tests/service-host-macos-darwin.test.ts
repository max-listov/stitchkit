import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertValidIcnsBytes,
  compileMacosLauncher,
  createDefaultMacosCommandRunner,
  forgetRegistration,
  generateAppIconIcns,
  inspectResponsibleProcess,
  LAUNCHER_EXIT_NOT_LAUNCHD,
  MACOS_DISABLE_LSREGISTER_ENV,
  registerBundle,
  renderBundleInfoPlist,
  replaceAppBundle,
  scanLsregisterDump,
  swapDirectoriesDarwin,
} from '../src/entrypoints/service-host/macos';
import { runNativeCommand } from '../src/process/command';
import { lintLaunchdPlist, readLaunchdPlist } from '../src/service-host/launchd-plist';
import { renderLaunchdPlist } from '../src/service-host/launchd-render';
import { reapAfterEachTest, trackGroupLeader } from './support/process-reaper';

reapAfterEachTest();

describe.skipIf(process.platform !== 'darwin')(
  'service-host/macos live Darwin integration',
  () => {
    test('compiled C11 launcher exits 78 when ppid != 1 and spawns target ignoring extra argv when requireLaunchdParent: false', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'stitchkit-darwin-launcher-'));
      try {
        const strictBin = join(dir, 'strict-launcher');
        await compileMacosLauncher({
          config: {
            targetExecutable: '/bin/echo',
            fixedArgs: ['fixed-only'],
            requireLaunchdParent: true,
          },
          outputPath: strictBin,
        });

        const denied = await runNativeCommand({
          executable: strictBin,
          args: ['ignored'],
          timeoutMs: 10_000,
          capture: true,
          maxOutputBytes: 64 * 1024,
          onLeaderStarted: trackGroupLeader,
        });
        expect(denied.exitCode).toBe(LAUNCHER_EXIT_NOT_LAUNCHD);

        const permissiveBin = join(dir, 'permissive-launcher');
        await compileMacosLauncher({
          config: {
            targetExecutable: '/bin/echo',
            fixedArgs: ['fixed-only'],
            forwardArgv: false,
            requireLaunchdParent: false,
          },
          outputPath: permissiveBin,
        });

        const allowed = await runNativeCommand({
          executable: permissiveBin,
          args: ['injected-arg'],
          timeoutMs: 10_000,
          capture: true,
          maxOutputBytes: 64 * 1024,
          onLeaderStarted: trackGroupLeader,
        });
        expect(allowed.exitCode).toBe(0);
        expect(new TextDecoder().decode(allowed.stdout).trim()).toBe('fixed-only');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test('plutil lints and reads a rendered LaunchAgent plist on real macOS', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'stitchkit-darwin-plist-'));
      try {
        const plistPath = join(dir, 'com.example.test.plist');
        const xml = renderLaunchdPlist({
          label: 'com.example.test',
          associatedBundleIdentifiers: 'com.example.app',
          programArguments: ['/usr/bin/true'],
          limitLoadToSessionType: 'Aqua',
        });
        await lintLaunchdPlist({ content: xml });
        await writeFile(plistPath, xml, 'utf8');
        await lintLaunchdPlist({ path: plistPath });
        const parsed = await readLaunchdPlist({ path: plistPath });
        expect(parsed?.Label).toBe('com.example.test');
        expect(parsed?.AssociatedBundleIdentifiers).toBe('com.example.app');
        expect(parsed?.LimitLoadToSessionType).toBe('Aqua');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test('swapDirectoriesDarwin atomically exchanges two directories via renameatx_np RENAME_SWAP', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'stitchkit-darwin-swap-'));
      try {
        const left = join(dir, 'Left.app');
        const right = join(dir, 'Right.app');
        await mkdir(left, { recursive: true });
        await mkdir(right, { recursive: true });
        await writeFile(join(left, 'id.txt'), 'left', 'utf8');
        await writeFile(join(right, 'id.txt'), 'right', 'utf8');

        await swapDirectoriesDarwin(left, right);
        expect(await readFile(join(left, 'id.txt'), 'utf8')).toBe('right');
        expect(await readFile(join(right, 'id.txt'), 'utf8')).toBe('left');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test('inspectResponsibleProcess observes the current process on Darwin', async () => {
      const result = await inspectResponsibleProcess({ pid: process.pid });
      expect(result.status).toBe('observed');
      expect(result.responsiblePid).toBeGreaterThan(0);
      expect(result.responsiblePath?.startsWith('/')).toBe(true);
    });

    test('generateAppIconIcns builds a valid AppIcon.icns from SVG using qlmanage, sips, and iconutil', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'stitchkit-darwin-icon-'));
      try {
        const icnsPath = join(dir, 'AppIcon.icns');
        const built = await generateAppIconIcns({
          source: {
            kind: 'svg',
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="#2563eb"/></svg>',
            backgroundColor: '#0f172a',
          },
          outputPath: icnsPath,
        });
        expect(built.byteLength).toBeGreaterThan(8);
        assertValidIcnsBytes(new Uint8Array(await readFile(icnsPath)));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 30_000);

    test('replaceAppBundle stages outside ~/Applications, leaves LIVE=1 DEAD=0 in lsregister -dump across repeated swaps and APFS case rename, and respects test LS isolation', async () => {
      const token = randomBytes(6).toString('hex');
      const bundleId = `com.stitchkit.darwin-test-${token}`;
      const appsDir = join(homedir(), 'Applications');
      const lowerAppPath = join(appsDir, `stitchkit-swap-${token}.app`);
      const canonicalAppPath = join(appsDir, `Stitchkit-Swap-${token}.app`);
      const hostRunner = createDefaultMacosCommandRunner();
      const liveLsAdapter = {
        registerBundle: (appPath: string) =>
          registerBundle({ bundlePath: appPath, runner: hostRunner }),
        forgetRegistration: async (appPath: string) => {
          await forgetRegistration({ bundlePath: appPath, runner: hostRunner });
        },
      };

      const buildMinimalBundle = async (stagedApp: string, version: string) => {
        const macosDir = join(stagedApp, 'Contents', 'MacOS');
        await mkdir(macosDir, { recursive: true });
        const execPath = join(macosDir, 'test-bin');
        await writeFile(execPath, '#!/bin/sh\nexit 0\n', 'utf8');
        await chmod(execPath, 0o755);
        await writeFile(
          join(stagedApp, 'Contents', 'Info.plist'),
          renderBundleInfoPlist({
            bundleIdentifier: bundleId,
            bundleName: `Stitchkit Swap ${token}`,
            executableName: 'test-bin',
            bundleVersion: version,
            specDigest: version.padStart(64, '0'),
          }),
          'utf8',
        );
      };

      await mkdir(appsDir, { recursive: true });
      try {
        // 1. Fresh install + 3 repeated swaps in ~/Applications (staged in ~/Library/Caches/<bundleId>/install.noindex)
        for (const version of ['1', '2', '3', '4']) {
          const result = await replaceAppBundle({
            bundlePath: lowerAppPath,
            bundleIdentifier: bundleId,
            stage: (stagedApp) => buildMinimalBundle(stagedApp, version),
            adapter: liveLsAdapter,
          });
          expect(result.stagingRoot.kind).toBe('caches');
        }

        // 2. APFS case-only rename (stitchkit-swap-... -> Stitchkit-Swap-...)
        const renamed = await replaceAppBundle({
          bundlePath: canonicalAppPath,
          bundleIdentifier: bundleId,
          stage: (stagedApp) => buildMinimalBundle(stagedApp, '5'),
          adapter: liveLsAdapter,
        });
        expect(renamed.mode).toBe('case-renamed');
        expect(await readdir(appsDir)).toContain(`Stitchkit-Swap-${token}.app`);

        // 3. Positive & negative control in live lsregister -dump: exact 1 live canonical path && DEAD === 0
        const livePaths: string[] = [];
        let deadCount = 0;
        await scanLsregisterDump({
          runner: hostRunner,
          async onRecord(record) {
            if (record.bundleIdentifier !== bundleId) return;
            const onDisk = await lstat(record.path).then(
              () => true,
              () => false,
            );
            if (onDisk) livePaths.push(record.path);
            else deadCount += 1;
          },
        });
        expect(livePaths).toEqual([canonicalAppPath]);
        expect(deadCount).toBe(0);

        // 4. Isolated tmpdir run under STITCHKIT_DISABLE_HOST_LSREGISTER=1 leaves 0 host lsd records
        const tmpDir = await mkdtemp(join(tmpdir(), 'stitchkit-ls-isolated-'));
        const tmpBundleId = `com.stitchkit.darwin-isolated-${token}`;
        const saved = process.env[MACOS_DISABLE_LSREGISTER_ENV];
        try {
          process.env[MACOS_DISABLE_LSREGISTER_ENV] = '1';
          await replaceAppBundle({
            bundlePath: join(tmpDir, 'Isolated.app'),
            bundleIdentifier: tmpBundleId,
            stage: (stagedApp) => buildMinimalBundle(stagedApp, '1'),
          });
        } finally {
          if (saved === undefined) delete process.env[MACOS_DISABLE_LSREGISTER_ENV];
          else process.env[MACOS_DISABLE_LSREGISTER_ENV] = saved;
          await rm(tmpDir, { recursive: true, force: true });
        }
        let leakedTmpCount = 0;
        await scanLsregisterDump({
          runner: hostRunner,
          onRecord(record) {
            if (record.bundleIdentifier === tmpBundleId) leakedTmpCount += 1;
          },
        });
        expect(leakedTmpCount).toBe(0);
      } finally {
        await forgetRegistration({ bundlePath: canonicalAppPath, runner: hostRunner }).catch(
          () => undefined,
        );
        await forgetRegistration({ bundlePath: lowerAppPath, runner: hostRunner }).catch(
          () => undefined,
        );
        await rm(canonicalAppPath, { recursive: true, force: true }).catch(() => undefined);
        await rm(lowerAppPath, { recursive: true, force: true }).catch(() => undefined);
        await rm(join(homedir(), 'Library', 'Caches', bundleId), {
          recursive: true,
          force: true,
        }).catch(() => undefined);
      }
    }, 30_000);
  },
);
