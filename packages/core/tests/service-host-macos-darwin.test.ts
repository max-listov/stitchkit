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
  buildSignedDmg,
  CODESIGN_PATH,
  compileMacosLauncher,
  createDefaultMacosCommandRunner,
  findDeveloperIds,
  forgetRegistration,
  generateAppIconIcns,
  HDIUTIL_PATH,
  ICONUTIL_PATH,
  inspectResponsibleProcess,
  LAUNCHER_EXIT_NOT_LAUNCHD,
  MACOS_DISABLE_LSREGISTER_ENV,
  readSignedEntitlements,
  registerBundle,
  renderBundleInfoPlist,
  replaceAppBundle,
  scanLsregisterDump,
  signMultiComponentAppBundle,
  swapDirectoriesDarwin,
  verifyMultiComponentAppBundle,
  verifySignedDmg,
} from '../src/entrypoints/service-host/macos';
import { runNativeCommand } from '../src/process/command';
import { lintLaunchdPlist, readLaunchdPlist } from '../src/service-host/launchd-plist';
import { renderLaunchdPlist } from '../src/service-host/launchd-render';
import { cornerOpacity } from '../src/service-host/macos/icon-raster';
import { reapAfterEachTest, trackGroupLeader } from './support/process-reaper';

reapAfterEachTest();

/** One throwaway application in `~/Applications` and the real LaunchServices behind it. */
function liveSwapFixture() {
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
  const removeEverything = async () => {
    const force = { recursive: true, force: true };
    await rm(canonicalAppPath, force).catch(() => undefined);
    await rm(lowerAppPath, force).catch(() => undefined);
    // Forget after the removal: `lsd` may record a bundle it can still see at any moment.
    await liveLsAdapter.forgetRegistration(canonicalAppPath).catch(() => undefined);
    await liveLsAdapter.forgetRegistration(lowerAppPath).catch(() => undefined);
    await rm(join(homedir(), 'Library', 'Caches', bundleId), force).catch(
      () => undefined,
    );
  };
  return {
    token,
    bundleId,
    appsDir,
    lowerAppPath,
    canonicalAppPath,
    hostRunner,
    liveLsAdapter,
    buildMinimalBundle,
    removeEverything,
  };
}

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
          exitTimeoutSec: 30,
          startInterval: 60,
          startCalendarInterval: [{ weekday: 1, hour: 9, minute: 0 }, {}],
          limitLoadToSessionType: 'Aqua',
        });
        await lintLaunchdPlist({ content: xml });
        await writeFile(plistPath, xml, 'utf8');
        await lintLaunchdPlist({ path: plistPath });
        const parsed = await readLaunchdPlist({ path: plistPath });
        expect(parsed?.Label).toBe('com.example.test');
        expect(parsed?.AssociatedBundleIdentifiers).toBe('com.example.app');
        expect(parsed?.ExitTimeOut).toBe(30);
        expect(parsed?.StartInterval).toBe(60);
        expect(parsed?.StartCalendarInterval).toEqual([
          { Weekday: 1, Hour: 9, Minute: 0 },
          {},
        ]);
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

    test('generateAppIconIcns builds a valid AppIcon.icns from SVG with transparent corners, using AppKit, sips, and iconutil', async () => {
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
        // What the system will show, not what was drawn on the way there.
        const slots = join(dir, 'Back.iconset');
        const unpacked = await createDefaultMacosCommandRunner().runCommand(
          ICONUTIL_PATH,
          ['-c', 'iconset', icnsPath, '-o', slots],
        );
        expect(unpacked.exitCode).toBe(0);
        for (const slot of ['icon_128x128.png', 'icon_512x512@2x.png'])
          expect(cornerOpacity(new Uint8Array(await readFile(join(slots, slot))))).toBe(
            0,
          );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 30_000);

    test('replaceAppBundle stages outside ~/Applications, leaves LIVE=1 DEAD=0 in lsregister -dump across repeated swaps and APFS case rename, and respects test LS isolation', async () => {
      const {
        token,
        bundleId,
        appsDir,
        lowerAppPath,
        canonicalAppPath,
        hostRunner,
        liveLsAdapter,
        buildMinimalBundle,
        removeEverything,
      } = liveSwapFixture();

      await mkdir(appsDir, { recursive: true });
      try {
        // 1. Fresh install + 2 repeated swaps in ~/Applications (staged in ~/Library/Caches/<bundleId>/install.noindex)
        for (const version of ['1', '2', '3']) {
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
          stage: (stagedApp) => buildMinimalBundle(stagedApp, '4'),
          adapter: liveLsAdapter,
        });
        expect(renamed.mode).toBe('case-renamed');
        expect(await readdir(appsDir)).toContain(`Stitchkit-Swap-${token}.app`);

        // 3. Isolated tmpdir run under STITCHKIT_DISABLE_HOST_LSREGISTER=1 must leave 0 host lsd records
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

        // 4. Single live lsregister -dump pass verifying positive control (LIVE=1, DEAD=0) and negative control (0 isolated records)
        const livePaths: string[] = [];
        const deadPaths: string[] = [];
        let leakedTmpCount = 0;
        await scanLsregisterDump({
          runner: hostRunner,
          async onRecord(record) {
            if (record.bundleIdentifier === tmpBundleId) {
              leakedTmpCount += 1;
              return;
            }
            if (record.bundleIdentifier !== bundleId) return;
            const onDisk = await lstat(record.path).then(
              () => true,
              () => false,
            );
            if (onDisk) livePaths.push(record.path);
            else deadPaths.push(record.path);
          },
        });
        expect(livePaths).toEqual([canonicalAppPath]);
        expect(deadPaths).toEqual([]);
        expect(leakedTmpCount).toBe(0);
      } finally {
        await removeEverything();
      }
    }, 90_000);

    test('a registration macOS adds between the forget and the removal does not outlive the swap', async () => {
      const fixture = liveSwapFixture();
      const { liveLsAdapter, hostRunner, bundleId, canonicalAppPath, lowerAppPath } =
        fixture;
      // `lsd` adds such a record on its own schedule; here one follows every forget.
      const lateRecords: string[] = [];
      const forgottenAfterRemoval: string[] = [];
      const adapter = {
        ...liveLsAdapter,
        forgetRegistration: async (appPath: string) => {
          await liveLsAdapter.forgetRegistration(appPath);
          const onDisk = await lstat(appPath).then(
            () => true,
            () => false,
          );
          if (!appPath.includes('install.noindex')) return;
          if (!onDisk) {
            forgottenAfterRemoval.push(appPath);
            return;
          }
          await liveLsAdapter.registerBundle(appPath);
          lateRecords.push(appPath);
        },
      };
      await mkdir(fixture.appsDir, { recursive: true });
      try {
        // A fresh install, six replacements and a case rename.
        const targets = [...Array<string>(7).fill(lowerAppPath), canonicalAppPath];
        for (const [index, bundlePath] of targets.entries()) {
          await replaceAppBundle({
            bundlePath,
            bundleIdentifier: bundleId,
            stage: (stagedApp) => fixture.buildMinimalBundle(stagedApp, `${index + 1}`),
            adapter,
          });
        }
        // One late record per run, and one more for the backup of the rename.
        expect(lateRecords).toHaveLength(9);
        const recorded: string[] = [];
        await scanLsregisterDump({
          runner: hostRunner,
          onRecord(record) {
            if (record.bundleIdentifier === bundleId) recorded.push(record.path);
          },
        });
        expect(recorded).toEqual([canonicalAppPath]);
        // macOS sometimes drops a dead record before the dump, so the dump alone can pass by luck.
        expect(forgottenAfterRemoval).toEqual(lateRecords);
      } finally {
        for (const path of lateRecords) {
          await liveLsAdapter.forgetRegistration(path).catch(() => undefined);
        }
        await fixture.removeEverything();
      }
    }, 90_000);

    test('readSignedEntitlements, verifyMultiComponentAppBundle, and DMG verification enforce live macOS codesign and hdiutil controls', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'stitchkit-darwin-sign-dmg-'));
      const hostRunner = createDefaultMacosCommandRunner();
      try {
        const appPath = join(dir, 'LiveSample.app');
        const macosDir = join(appPath, 'Contents', 'MacOS');
        const helpersDir = join(appPath, 'Contents', 'Helpers');
        await mkdir(macosDir, { recursive: true });
        await mkdir(helpersDir, { recursive: true });

        const mainBin = join(macosDir, 'live-sample');
        const helperPlain = join(helpersDir, 'helper-plain');
        const helperEntitled = join(helpersDir, 'helper-entitled');
        await compileMacosLauncher({
          config: {
            targetExecutable: '/bin/echo',
            fixedArgs: ['main-ok'],
            requireLaunchdParent: false,
          },
          outputPath: mainBin,
        });
        await compileMacosLauncher({
          config: {
            targetExecutable: '/bin/echo',
            fixedArgs: ['plain-ok'],
            requireLaunchdParent: false,
          },
          outputPath: helperPlain,
        });
        await compileMacosLauncher({
          config: {
            targetExecutable: '/bin/echo',
            fixedArgs: ['entitled-ok'],
            requireLaunchdParent: false,
          },
          outputPath: helperEntitled,
        });

        await writeFile(
          join(appPath, 'Contents', 'Info.plist'),
          renderBundleInfoPlist({
            bundleIdentifier: 'com.stitchkit.darwin.live-sample',
            bundleName: 'LiveSample',
            executableName: 'live-sample',
            bundleVersion: '1',
            specDigest: '1'.repeat(64),
          }),
          'utf8',
        );

        const helperEntPath = join(dir, 'helper.entitlements.plist');
        await writeFile(
          helperEntPath,
          [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            '<plist version="1.0">',
            '<dict>',
            '  <key>com.apple.security.cs.allow-jit</key>',
            '  <true/>',
            '  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>',
            '  <true/>',
            '  <key>com.apple.security.cs.disable-library-validation</key>',
            '  <true/>',
            '</dict>',
            '</plist>',
            '',
          ].join('\n'),
          'utf8',
        );

        // Live ad-hoc codesign + readSignedEntitlements verifies real codesign -d --entitlements - --xml parsing.
        const adhocEntSign = await hostRunner.runCommand(CODESIGN_PATH, [
          '--force',
          '--sign',
          '-',
          '--entitlements',
          helperEntPath,
          helperEntitled,
        ]);
        expect(adhocEntSign.exitCode).toBe(0);
        expect(
          await readSignedEntitlements({
            targetPath: helperEntitled,
            runner: hostRunner,
          }),
        ).toEqual({
          'com.apple.security.cs.allow-jit': true,
          'com.apple.security.cs.allow-unsigned-executable-memory': true,
          'com.apple.security.cs.disable-library-validation': true,
        });

        const adhocPlainSign = await hostRunner.runCommand(CODESIGN_PATH, [
          '--force',
          '--sign',
          '-',
          helperPlain,
        ]);
        expect(adhocPlainSign.exitCode).toBe(0);
        expect(
          await readSignedEntitlements({ targetPath: helperPlain, runner: hostRunner }),
        ).toEqual({});

        const adhocOuterSign = await hostRunner.runCommand(CODESIGN_PATH, [
          '--force',
          '--sign',
          '-',
          appPath,
        ]);
        expect(adhocOuterSign.exitCode).toBe(0);

        // Negative controls: ad-hoc bundle and ad-hoc DMG must always be rejected fail-closed.
        await expect(
          verifyMultiComponentAppBundle({
            bundlePath: appPath,
            expectedBundleId: 'com.stitchkit.darwin.live-sample',
            components: [
              { relativePath: 'Contents/Helpers/helper-plain' },
              {
                relativePath: 'Contents/Helpers/helper-entitled',
                entitlementsPath: helperEntPath,
              },
            ],
            runner: hostRunner,
          }),
        ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });

        const dmgPath = join(dir, 'LiveSample.dmg');
        await expect(
          buildSignedDmg({
            appPath,
            outputPath: dmgPath,
            signingIdentity: '-',
            runner: hostRunner,
          }),
        ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });

        // Live hdiutil create + unsigned & ad-hoc DMG negative controls.
        const hdi = await hostRunner.runCommand(HDIUTIL_PATH, [
          'create',
          '-volname',
          'LiveSample',
          '-srcfolder',
          appPath,
          '-ov',
          '-format',
          'UDZO',
          dmgPath,
        ]);
        expect(hdi.exitCode).toBe(0);
        await expect(
          verifySignedDmg({ dmgPath, runner: hostRunner }),
        ).rejects.toMatchObject({
          code: 'VERIFICATION_FAILED',
        });
        const adhocDmg = await hostRunner.runCommand(CODESIGN_PATH, [
          '--force',
          '--sign',
          '-',
          dmgPath,
        ]);
        expect(adhocDmg.exitCode).toBe(0);
        await expect(
          verifySignedDmg({ dmgPath, runner: hostRunner }),
        ).rejects.toMatchObject({
          code: 'VERIFICATION_FAILED',
        });

        // Positive control when the host keychain carries a unique valid Developer ID Application identity.
        const devIds = await findDeveloperIds({ runner: hostRunner }).catch(() => []);
        if (devIds.length === 1 && devIds[0] !== undefined) {
          const signed = await signMultiComponentAppBundle({
            bundlePath: appPath,
            expectedBundleId: 'com.stitchkit.darwin.live-sample',
            identity: devIds[0].commonName,
            components: [
              { relativePath: 'Contents/Helpers/helper-plain' },
              {
                relativePath: 'Contents/Helpers/helper-entitled',
                entitlementsPath: helperEntPath,
                smoke: { args: [], expectedStdout: 'entitled-ok' },
              },
            ],
            runner: hostRunner,
          });
          expect(signed.bundleEntitlements).toEqual({});
          expect(signed.components[0]?.entitlements).toEqual({});
          expect(
            signed.components[1]?.entitlements['com.apple.security.cs.allow-jit'],
          ).toBe(true);
          expect(signed.components[1]?.smoke?.exitCode).toBe(0);

          const builtDmg = await buildSignedDmg({
            appPath,
            outputPath: join(dir, 'LiveSample-Signed.dmg'),
            signingIdentity: devIds[0].commonName,
            runner: hostRunner,
          });
          expect(builtDmg.byteLength).toBeGreaterThan(0);
          expect(builtDmg.sha256).toMatch(/^[0-9a-f]{64}$/);
          expect(builtDmg.signature.teamIdentifier).toBe(signed.signature.teamIdentifier);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 90_000);
  },
);
