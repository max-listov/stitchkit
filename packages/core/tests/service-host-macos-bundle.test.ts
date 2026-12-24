import { describe, expect, test } from 'bun:test';
import {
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
import { join } from 'node:path';
import {
  BUNDLE_SPEC_DIGEST_PLIST_KEY,
  CLANG_PATH,
  CODESIGN_PATH,
  computeBundleSpecDigest,
  type EnsureSignedBundleOptions,
  ensureSignedBundle,
  type MacosBundleHostAdapter,
  MacosBundleInstallError,
  type MacosCommandRunner,
  renderBundleInfoPlist,
  renderMacosLauncherSource,
} from '../src/entrypoints/service-host/macos';
import { NativeCommandError } from '../src/process/contract';
import { isProtectedMacosSystemPath } from '../src/service-host/macos/runner';
import { loadOnDemand } from './support/load-on-demand';

const VALID_DEV_ID = 'Developer ID Application: Example Corp (A1B2C3D4E5)';

function codesignDvvvStderr(bundleId: string, cdHash: string): string {
  return [
    `Identifier=${bundleId}`,
    'CodeDirectory v=20500 size=512 flags=0x10000(runtime) hashes=10+3 location=embedded',
    `CDHash=${cdHash}`,
    'Signature size=9024',
    `Authority=${VALID_DEV_ID}`,
    'Authority=Developer ID Certification Authority',
    'Authority=Apple Root CA',
    'TeamIdentifier=A1B2C3D4E5',
  ].join('\n');
}

function parseDigestFromInfoPlistXml(xml: string): Record<string, unknown> {
  const match = new RegExp(
    `<key>${BUNDLE_SPEC_DIGEST_PLIST_KEY}</key>\\s*<string>([0-9a-f]{64})</string>`,
  ).exec(xml);
  return match?.[1] !== undefined ? { [BUNDLE_SPEC_DIGEST_PLIST_KEY]: match[1] } : {};
}

const noopAsync = async (): Promise<void> => undefined;

async function swapTwoDirs(fromPath: string, toPath: string): Promise<void> {
  const tempPath = `${fromPath}.swap-tmp-${Math.random().toString(16).slice(2)}`;
  await rename(toPath, tempPath);
  await rename(fromPath, toPath);
  await rename(tempPath, fromPath);
}

describe('service-host/macos bundle Info.plist and ensureSignedBundle', () => {
  test('renderBundleInfoPlist embeds StitchkitBundleSpecDigest and computeBundleSpecDigest detects config drift', () => {
    const baseSpec: EnsureSignedBundleOptions = {
      bundlePath: '/Users/example-user/Applications/Example.app',
      bundleIdentifier: 'com.example.daemon',
      bundleName: 'Example Daemon',
      executableName: 'example-launcher',
      launcher: {
        targetExecutable: '/Users/example-user/.local/bin/daemon',
        fixedArgs: ['--serve'],
      },
    };
    const digestA = computeBundleSpecDigest(
      baseSpec,
      renderMacosLauncherSource(baseSpec.launcher),
    );
    const drifted: EnsureSignedBundleOptions = {
      ...baseSpec,
      launcher: {
        targetExecutable: '/Users/example-user/.local/bin/daemon',
        fixedArgs: ['--serve', '--port', '9000'],
      },
    };
    const digestB = computeBundleSpecDigest(
      drifted,
      renderMacosLauncherSource(drifted.launcher),
    );
    expect(digestA).not.toBe(digestB);

    const plist = renderBundleInfoPlist({
      bundleIdentifier: 'com.example.daemon',
      bundleName: 'Example Daemon',
      displayName: 'Example Daemon',
      executableName: 'example-launcher',
      iconFile: 'AppIcon',
      specDigest: digestA,
    });
    expect(plist).toContain(
      `<key>${BUNDLE_SPEC_DIGEST_PLIST_KEY}</key>\n    <string>${digestA}</string>`,
    );
    expect(plist).toContain('<key>CFBundleIconFile</key>\n    <string>AppIcon</string>');

    for (const forbiddenKey of [
      BUNDLE_SPEC_DIGEST_PLIST_KEY,
      'CFBundleIdentifier',
      'CFBundleExecutable',
      'LSBackgroundOnly',
    ]) {
      expect(() =>
        renderBundleInfoPlist({
          bundleIdentifier: 'com.example.daemon',
          bundleName: 'Example Daemon',
          executableName: 'example-launcher',
          specDigest: digestA,
          extraEntries: { [forbiddenKey]: 'forged' },
        }),
      ).toThrow();
    }
  });

  test('the document types, the links and the languages of an app are its own', () => {
    const base = {
      bundleIdentifier: 'com.example.player',
      bundleName: 'Player',
      executableName: 'Player',
      specDigest: 'a'.repeat(64),
    };
    const regions = (plist: string) =>
      [...plist.matchAll(/CFBundleDevelopmentRegion<\/key>\s*<string>(\w+)</g)].map(
        ([, region]) => region,
      );
    expect(regions(renderBundleInfoPlist(base))).toEqual(['en']);
    const plist = renderBundleInfoPlist({
      ...base,
      extraEntries: {
        CFBundleDevelopmentRegion: 'de',
        CFBundleLocalizations: ['de', 'en'],
        CFBundleDocumentTypes: [{ CFBundleTypeExtensions: ['torrent'] }],
        CFBundleURLTypes: [{ CFBundleURLSchemes: ['magnet'] }],
      },
    });
    expect(regions(plist)).toEqual(['de']);
    for (const text of ['CFBundleLocalizations', 'torrent', 'magnet'])
      expect(plist).toContain(text);
  });

  test('renderBundleInfoPlist renders every MacosBundleInfoPlistConfig option including boolean toggles, versions, icon, digest, and extraEntries', () => {
    const digest = 'a'.repeat(64);
    const fullPlist = renderBundleInfoPlist({
      bundleIdentifier: 'com.example.full',
      bundleName: 'Full Bundle',
      displayName: 'Full Display Name',
      executableName: 'full-launcher',
      bundleVersion: '42',
      shortVersionString: '2.3.4',
      iconFile: 'CustomIcon',
      lsUIElement: true,
      lsBackgroundOnly: true,
      lsMinimumSystemVersion: '14.0',
      specDigest: digest,
      extraEntries: {
        CustomNote: 'alpha',
        CustomFlag: true,
        CustomRetries: 3,
      },
    });

    expect(fullPlist).toContain(
      '<key>CFBundleIdentifier</key>\n    <string>com.example.full</string>',
    );
    expect(fullPlist).toContain(
      '<key>CFBundleName</key>\n    <string>Full Bundle</string>',
    );
    expect(fullPlist).toContain(
      '<key>CFBundleDisplayName</key>\n    <string>Full Display Name</string>',
    );
    expect(fullPlist).toContain(
      '<key>CFBundleExecutable</key>\n    <string>full-launcher</string>',
    );
    expect(fullPlist).toContain('<key>CFBundleVersion</key>\n    <string>42</string>');
    expect(fullPlist).toContain(
      '<key>CFBundleShortVersionString</key>\n    <string>2.3.4</string>',
    );
    expect(fullPlist).toContain(
      '<key>CFBundleIconFile</key>\n    <string>CustomIcon</string>',
    );
    expect(fullPlist).toContain('<key>LSUIElement</key>\n    <true/>');
    expect(fullPlist).toContain('<key>LSBackgroundOnly</key>\n    <true/>');
    expect(fullPlist).toContain(
      '<key>LSMinimumSystemVersion</key>\n    <string>14.0</string>',
    );
    expect(fullPlist).toContain(
      `<key>${BUNDLE_SPEC_DIGEST_PLIST_KEY}</key>\n    <string>${digest}</string>`,
    );
    expect(fullPlist).toContain('<key>CustomFlag</key>\n    <true/>');
    expect(fullPlist).toContain('<key>CustomNote</key>\n    <string>alpha</string>');
    expect(fullPlist).toContain('<key>CustomRetries</key>\n    <integer>3</integer>');

    // Negative / toggle control: toggling booleans to false and changing versions/optional fields
    const toggledDigest = 'b'.repeat(64);
    const toggledPlist = renderBundleInfoPlist({
      bundleIdentifier: 'com.example.toggled',
      bundleName: 'Toggled Bundle',
      executableName: 'toggled-launcher',
      bundleVersion: '99',
      shortVersionString: '3.0.0',
      lsUIElement: false,
      lsBackgroundOnly: false,
      lsMinimumSystemVersion: '15.2',
      specDigest: toggledDigest,
    });

    expect(toggledPlist).toContain('<key>LSUIElement</key>\n    <false/>');
    expect(toggledPlist).not.toContain('<key>LSUIElement</key>\n    <true/>');
    expect(toggledPlist).toContain('<key>LSBackgroundOnly</key>\n    <false/>');
    expect(toggledPlist).not.toContain('<key>LSBackgroundOnly</key>\n    <true/>');
    expect(toggledPlist).toContain(
      '<key>LSMinimumSystemVersion</key>\n    <string>15.2</string>',
    );
    expect(toggledPlist).toContain('<key>CFBundleVersion</key>\n    <string>99</string>');
    expect(toggledPlist).toContain(
      '<key>CFBundleShortVersionString</key>\n    <string>3.0.0</string>',
    );
    expect(toggledPlist).toContain(
      `<key>${BUNDLE_SPEC_DIGEST_PLIST_KEY}</key>\n    <string>${toggledDigest}</string>`,
    );
    expect(toggledPlist).not.toContain('<key>CFBundleDisplayName</key>');
    expect(toggledPlist).not.toContain('<key>CFBundleIconFile</key>');
    expect(toggledPlist).not.toContain('<key>CustomNote</key>');
  });

  test('refuses non-.app, system root (including //System and /./System), regular file, and symlink target paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-bundle-invalid-'));
    try {
      const realTarget = join(dir, 'Real.app');
      const linkTarget = join(dir, 'Link.app');
      const fileTarget = join(dir, 'RegularFile.app');
      await mkdir(realTarget, { recursive: true });
      await symlink(realTarget, linkTarget);
      await writeFile(fileTarget, 'not-a-directory', 'utf8');

      for (const badPath of [
        'relative/Example.app',
        join(dir, 'NotAnApp'),
        '/.app',
        '/System/Library/CoreServices/Fake.app',
        '//System/Library/CoreServices/Fake.app',
        '/./System/Library/CoreServices/Fake.app',
        `${dir}/../System/Fake.app`,
        '/Library/Apple/Fake.app',
        '/usr/local/Fake.app',
        '/bin/Fake.app',
        '/sbin/Fake.app',
        linkTarget,
        fileTarget,
      ]) {
        await expect(
          ensureSignedBundle({
            bundlePath: badPath,
            bundleIdentifier: 'com.example.daemon',
            bundleName: 'Example',
            executableName: 'example-launcher',
            launcher: { targetExecutable: '/usr/bin/true' },
            signingIdentity: VALID_DEV_ID,
          }),
        ).rejects.toMatchObject({ code: 'INVALID_PATH' });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('installs fresh bundle, skips rebuild when current, and rebuilds on config drift or force: true', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-bundle-idempotent-'));
    try {
      const bundlePath = join(dir, 'Example.app');
      let compileCount = 0;
      let swapCount = 0;
      const registered: string[] = [];
      const forgotten: string[] = [];
      let currentHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

      const runner: MacosCommandRunner = {
        async runCommand(exe, args) {
          if (exe === CLANG_PATH) {
            compileCount += 1;
            const outPath = args[args.indexOf('-o') + 1] ?? '';
            await writeFile(outPath, `binary-${compileCount}`, 'utf8');
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '--force') {
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '--verify') {
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '-dvvv') {
            return {
              exitCode: 0,
              stdout: '',
              stderr: codesignDvvvStderr('com.example.daemon', currentHash),
            };
          }
          if (exe === '/usr/bin/sips') {
            const outPath = args[args.indexOf('--out') + 1] ?? '';
            await writeFile(
              outPath,
              new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            );
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === '/usr/bin/iconutil') {
            const outPath = args[args.indexOf('-o') + 1] ?? '';
            const icns = new Uint8Array(16);
            icns.set([0x69, 0x63, 0x6e, 0x73], 0);
            new DataView(icns.buffer).setUint32(4, 16, false);
            await writeFile(outPath, icns);
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          return {
            exitCode: 1,
            stdout: '',
            stderr: `unexpected ${exe} ${args.join(' ')}`,
          };
        },
      };

      const adapter: MacosBundleHostAdapter = {
        runner,
        async swapDirectories(fromDir, toDir) {
          swapCount += 1;
          await swapTwoDirs(fromDir, toDir);
        },
        async readPlist(plistPath) {
          const text = await readFile(plistPath, 'utf8').catch(() => null);
          return text === null ? null : parseDigestFromInfoPlistXml(text);
        },
        lintPlist: noopAsync,
        async registerBundle(appPath) {
          registered.push(appPath);
        },
        async forgetRegistration(appPath) {
          forgotten.push(appPath);
        },
      };

      const baseOpts: EnsureSignedBundleOptions = {
        bundlePath,
        bundleIdentifier: 'com.example.daemon',
        bundleName: 'Example Daemon',
        executableName: 'example-launcher',
        launcher: {
          targetExecutable: '/Users/example-user/bin/daemon',
          fixedArgs: ['--v1'],
        },
        signingIdentity: VALID_DEV_ID,
        adapter,
      };

      // 1. Fresh install
      const first = await ensureSignedBundle(baseOpts);
      expect(first.state).toBe('installed');
      expect(first.signature.cdHash).toBe(currentHash);
      expect(compileCount).toBe(1);
      expect(swapCount).toBe(0);
      expect(registered).toEqual([bundlePath]);
      // Once before the move and once after the staging directory is gone.
      expect(forgotten).toHaveLength(2);
      expect(forgotten[0]).toContain('.install.noindex');
      expect(forgotten[1]).toBe(forgotten[0]);
      expect(await readdir(dir)).toEqual(['Example.app']);

      // 2. Idempotent second call -> state: 'current' with zero rebuilds
      const second = await ensureSignedBundle(baseOpts);
      expect(second.state).toBe('current');
      expect(compileCount).toBe(1);
      expect(swapCount).toBe(0);

      // 3. Config drift triggers rebuild + atomic swapDirectories
      currentHash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const third = await ensureSignedBundle({
        ...baseOpts,
        launcher: {
          targetExecutable: '/Users/example-user/bin/daemon',
          fixedArgs: ['--v2'],
        },
      });
      expect(third.state).toBe('installed');
      expect(third.signature.cdHash).toBe(currentHash);
      expect(compileCount).toBe(2);
      expect(swapCount).toBe(1);

      // 4. force: true rebuilds even with unchanged spec; registerWithLaunchServices: false skips registration;
      //    requireHardenedRuntime, expectedTeamId, icon, and extraInfoPlistEntries flow into the built bundle.
      const regCountBefore = registered.length;
      const fourth = await ensureSignedBundle({
        ...baseOpts,
        launcher: {
          targetExecutable: '/Users/example-user/bin/daemon',
          fixedArgs: ['--v2'],
        },
        force: true,
        registerWithLaunchServices: false,
        requireHardenedRuntime: true,
        expectedTeamId: 'A1B2C3D4E5',
        icon: {
          kind: 'png',
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          applySquircleFrame: false,
        },
        extraInfoPlistEntries: { CustomBuildTag: 'r4' },
      });
      expect(fourth.state).toBe('installed');
      expect(compileCount).toBe(3);
      expect(swapCount).toBe(2);
      expect(registered).toHaveLength(regCountBefore);
      const plistAfterFourth = await readFile(
        join(bundlePath, 'Contents', 'Info.plist'),
        'utf8',
      );
      expect(plistAfterFourth).toContain(
        '<key>CustomBuildTag</key>\n    <string>r4</string>',
      );
      expect(plistAfterFourth).toContain(
        '<key>CFBundleIconFile</key>\n    <string>AppIcon</string>',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('aborts BEFORE swap when staged pre-verification fails and leaves existing bundle untouched', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-bundle-preswap-'));
    try {
      const bundlePath = join(dir, 'Example.app');
      await mkdir(join(bundlePath, 'Contents', 'MacOS'), { recursive: true });
      await writeFile(join(bundlePath, 'Contents', 'marker.txt'), 'previous-v1', 'utf8');
      let swapCalls = 0;

      const runner: MacosCommandRunner = {
        async runCommand(exe, args) {
          if (exe === CLANG_PATH) {
            await writeFile(args[args.indexOf('-o') + 1] ?? '', 'new-bin', 'utf8');
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '--force') {
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '--verify') {
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'sealed resource is missing or invalid',
            };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };

      await expect(
        ensureSignedBundle({
          bundlePath,
          bundleIdentifier: 'com.example.daemon',
          bundleName: 'Example',
          executableName: 'example-launcher',
          launcher: { targetExecutable: '/Users/example-user/bin/daemon' },
          signingIdentity: VALID_DEV_ID,
          adapter: {
            runner,
            async swapDirectories() {
              swapCalls += 1;
            },
            async readPlist() {
              return null;
            },
            lintPlist: noopAsync,
            registerBundle: noopAsync,
            forgetRegistration: noopAsync,
          },
        }),
      ).rejects.toMatchObject({ rolledBack: false });

      expect(swapCalls).toBe(0);
      expect(await readFile(join(bundlePath, 'Contents', 'marker.txt'), 'utf8')).toBe(
        'previous-v1',
      );
      expect(await readdir(dir)).toEqual(['Example.app']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('rolls back on post-swap verification failure and preserves stagingDir when rollback itself fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-bundle-rollback-'));
    try {
      const bundlePath = join(dir, 'Example.app');
      await mkdir(join(bundlePath, 'Contents', 'MacOS'), { recursive: true });
      await writeFile(
        join(bundlePath, 'Contents', 'marker.txt'),
        'known-good-v1',
        'utf8',
      );

      // Case A: post-swap verification fails (CDHash mismatch) -> automatic rollback restores known-good-v1
      let verifyStageCount = 0;
      const postFailRunner: MacosCommandRunner = {
        async runCommand(exe, args) {
          if (exe === CLANG_PATH) {
            await writeFile(args[args.indexOf('-o') + 1] ?? '', 'candidate-v2', 'utf8');
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '--force') {
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '--verify') {
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '-dvvv') {
            verifyStageCount += 1;
            const hash =
              verifyStageCount === 1
                ? '1111111111111111111111111111111111111111'
                : '2222222222222222222222222222222222222222';
            return {
              exitCode: 0,
              stdout: '',
              stderr: codesignDvvvStderr('com.example.daemon', hash),
            };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };

      await expect(
        ensureSignedBundle({
          bundlePath,
          bundleIdentifier: 'com.example.daemon',
          bundleName: 'Example',
          executableName: 'example-launcher',
          launcher: { targetExecutable: '/Users/example-user/bin/daemon' },
          signingIdentity: VALID_DEV_ID,
          adapter: {
            runner: postFailRunner,
            swapDirectories: swapTwoDirs,
            async readPlist() {
              return null;
            },
            lintPlist: noopAsync,
            registerBundle: noopAsync,
            forgetRegistration: noopAsync,
          },
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED', rolledBack: true });

      expect(await readFile(join(bundlePath, 'Contents', 'marker.txt'), 'utf8')).toBe(
        'known-good-v1',
      );
      expect(await readdir(dir)).toEqual(['Example.app']);

      // Case B: double failure (afterSwapVerify throws AND rollback swap throws)
      // MUST NOT delete stagingDir and MUST report preservedPreviousBundlePath!
      let swapAttempt = 0;
      const okRunner: MacosCommandRunner = {
        async runCommand(exe, args) {
          if (exe === CLANG_PATH) {
            await writeFile(args[args.indexOf('-o') + 1] ?? '', 'candidate-v3', 'utf8');
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '-dvvv') {
            return {
              exitCode: 0,
              stdout: '',
              stderr: codesignDvvvStderr(
                'com.example.daemon',
                '3333333333333333333333333333333333333333',
              ),
            };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };

      let caught: unknown;
      try {
        await ensureSignedBundle({
          bundlePath,
          bundleIdentifier: 'com.example.daemon',
          bundleName: 'Example',
          executableName: 'example-launcher',
          launcher: { targetExecutable: '/Users/example-user/bin/daemon' },
          signingIdentity: VALID_DEV_ID,
          async afterSwapVerify() {
            throw new Error('health check failed after swap');
          },
          adapter: {
            runner: okRunner,
            async swapDirectories(fromDir, toDir) {
              swapAttempt += 1;
              if (swapAttempt === 1) {
                await swapTwoDirs(fromDir, toDir);
                return;
              }
              throw new Error('EIO during rollback swap');
            },
            async readPlist() {
              return null;
            },
            lintPlist: noopAsync,
            registerBundle: noopAsync,
            forgetRegistration: noopAsync,
          },
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(MacosBundleInstallError);
      const installErr = caught instanceof MacosBundleInstallError ? caught : null;
      expect(installErr?.code).toBe('ROLLBACK_FAILED');
      expect(installErr?.rolledBack).toBe(false);
      expect(installErr?.preservedPreviousBundlePath).toBeDefined();
      const preservedPath = installErr?.preservedPreviousBundlePath ?? '';
      expect((await stat(preservedPath)).isDirectory()).toBe(true);
      expect(await readFile(join(preservedPath, 'Contents', 'marker.txt'), 'utf8')).toBe(
        'known-good-v1',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('validates signingIdentity BEFORE current short-circuit, hashes entitlements/arch/identity drift, handles SWAP_FAILED and fresh-install rollback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-bundle-edge-'));
    try {
      const bundlePath = join(dir, 'Example.app');
      const entPath = join(dir, 'entitlements.plist');
      await writeFile(
        entPath,
        '<plist version="1.0"><dict><key>v</key><string>1</string></dict></plist>',
        'utf8',
      );

      let compileCount = 0;
      const hash = 'cccccccccccccccccccccccccccccccccccccccc';
      const runner: MacosCommandRunner = {
        async runCommand(exe, args) {
          if (exe === CLANG_PATH) {
            compileCount += 1;
            await writeFile(
              args[args.indexOf('-o') + 1] ?? '',
              `bin-${compileCount}`,
              'utf8',
            );
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '-dvvv') {
            return {
              exitCode: 0,
              stdout: '',
              stderr: codesignDvvvStderr('com.example.daemon', hash),
            };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };
      const baseAdapter: MacosBundleHostAdapter = {
        runner,
        swapDirectories: swapTwoDirs,
        async readPlist(plistPath) {
          const text = await readFile(plistPath, 'utf8').catch(() => null);
          return text === null ? null : parseDigestFromInfoPlistXml(text);
        },
        lintPlist: noopAsync,
        registerBundle: noopAsync,
        forgetRegistration: noopAsync,
      };
      const baseOpts: EnsureSignedBundleOptions = {
        bundlePath,
        bundleIdentifier: 'com.example.daemon',
        bundleName: 'Example',
        executableName: 'example-launcher',
        launcher: { targetExecutable: '/Users/example-user/bin/daemon' },
        signingIdentity: VALID_DEV_ID,
        entitlementsPath: entPath,
        arch: 'arm64',
        adapter: baseAdapter,
      };

      // Fresh install rollback cleans up newly moved bundlePath on post-swap failure
      await expect(
        ensureSignedBundle({
          ...baseOpts,
          async afterSwapVerify() {
            throw new Error('fresh post-swap failure');
          },
        }),
      ).rejects.toMatchObject({ rolledBack: true });
      await expect(stat(bundlePath)).rejects.toThrow();

      // Successful fresh install
      const installed = await ensureSignedBundle(baseOpts);
      expect(installed.state).toBe('installed');

      // Forbidden signingIdentity ('-' or null) MUST fail even when existing bundle is current!
      await expect(
        ensureSignedBundle({ ...baseOpts, signingIdentity: '-' }),
      ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });
      await expect(
        ensureSignedBundle({ ...baseOpts, signingIdentity: null }),
      ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });

      // Drift in entitlements file content, arch, or signingIdentity triggers rebuild
      await writeFile(
        entPath,
        '<plist version="1.0"><dict><key>v</key><string>2</string></dict></plist>',
        'utf8',
      );
      const entDrifted = await ensureSignedBundle(baseOpts);
      expect(entDrifted.state).toBe('installed');

      const archDrifted = await ensureSignedBundle({ ...baseOpts, arch: 'x86_64' });
      expect(archDrifted.state).toBe('installed');

      // SWAP_FAILED classification when swapDirectories throws directly
      await expect(
        ensureSignedBundle({
          ...baseOpts,
          force: true,
          adapter: {
            ...baseAdapter,
            async swapDirectories() {
              throw new Error('EXDEV');
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'SWAP_FAILED', rolledBack: false });

      // Trailing slash on a symlinked .app target and mixed-case forbidden prefix are refused
      const linkPath = join(dir, 'Link.app');
      await (await loadOnDemand(() => import('node:fs/promises'))).symlink(
        bundlePath,
        linkPath,
      );
      await expect(
        ensureSignedBundle({ ...baseOpts, bundlePath: `${linkPath}/` }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' });
      await expect(
        ensureSignedBundle({ ...baseOpts, bundlePath: '/SYSTEM/Library/Example.app' }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' });

      // Invalid entitlementsPath is rejected with INVALID_PATH BEFORE reading, and non-regular files fail via readRegularFile
      for (const badEntitlements of [
        'relative/entitlements.plist',
        '/tmp/../etc/entitlements.plist',
        '/tmp/ent\n.plist',
        '/tmp/ent\0.plist',
      ]) {
        await expect(
          ensureSignedBundle({ ...baseOpts, entitlementsPath: badEntitlements }),
        ).rejects.toMatchObject({ code: 'INVALID_PATH' });
      }
      await expect(
        ensureSignedBundle({ ...baseOpts, entitlementsPath: '/dev/null' }),
      ).rejects.toMatchObject({ code: 'STAGING_FAILED' });
      await expect(
        ensureSignedBundle({ ...baseOpts, entitlementsPath: dir }),
      ).rejects.toMatchObject({ code: 'STAGING_FAILED' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('ensureSignedBundle enforces same-team pinning, refuses RECOVERY before current short-circuit, normalizes casing, and forwards staging options', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-bundle-team-'));
    try {
      const appsDir = join(dir, 'Applications');
      const cachesDir = join(dir, 'Library', 'Caches');
      await mkdir(appsDir, { recursive: true });
      await mkdir(cachesDir, { recursive: true });

      const TEAM_A = 'A1B2C3D4E5';
      const TEAM_B = 'Z9Y8X7W6V5';
      const DEV_ID_A = `Developer ID Application: Alpha Corp (${TEAM_A})`;
      const DEV_ID_B = `Developer ID Application: Beta Corp (${TEAM_B})`;
      const SHA_A = '0123456789ABCDEF0123456789ABCDEF01234567';
      const SHA_B = 'FEDCBA9876543210FEDCBA9876543210FEDCBA98';

      const bundlePath = join(appsDir, 'Example.app');
      const signedBy: string[] = [];
      let compileCount = 0;
      let activeTeam = TEAM_A;
      const teamBySignedPath = new Map<string, string>();
      let activeHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

      const runner: MacosCommandRunner = {
        async runCommand(exe, args) {
          if (exe === '/usr/bin/security') {
            return {
              exitCode: 0,
              stdout: [`  1) ${SHA_A} "${DEV_ID_A}"`, `  2) ${SHA_B} "${DEV_ID_B}"`].join(
                '\n',
              ),
              stderr: '',
            };
          }
          if (exe === CLANG_PATH) {
            compileCount += 1;
            await writeFile(args[args.indexOf('-o') + 1] ?? '', 'bin', 'utf8');
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '--force') {
            const signer = args[args.indexOf('--sign') + 1] ?? '';
            const target = args.at(-1) ?? '';
            signedBy.push(signer);
            teamBySignedPath.set(
              target,
              signer.includes(TEAM_B) || signer === SHA_B ? TEAM_B : TEAM_A,
            );
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '--verify') {
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '-dvvv') {
            const target = args[1] ?? '';
            const team =
              target === bundlePath
                ? TEAM_A
                : activeTeam !== TEAM_A
                  ? activeTeam
                  : (teamBySignedPath.get(target) ?? TEAM_A);
            const cn = team === TEAM_A ? DEV_ID_A : DEV_ID_B;
            return {
              exitCode: 0,
              stdout: '',
              stderr: [
                'Identifier=com.example.team',
                'CodeDirectory v=20500 size=512 flags=0x10000(runtime) hashes=10+3 location=embedded',
                `CDHash=${activeHash}`,
                'Signature size=9024',
                `Authority=${cn}`,
                'Authority=Developer ID Certification Authority',
                'Authority=Apple Root CA',
                `TeamIdentifier=${team}`,
              ].join('\n'),
            };
          }
          return { exitCode: 1, stdout: '', stderr: `unexpected ${exe}` };
        },
      };

      const stagedPaths: string[] = [];
      const baseAdapter: MacosBundleHostAdapter = {
        runner,
        async swapDirectories(fromDir, toDir) {
          stagedPaths.push(fromDir);
          await swapTwoDirs(fromDir, toDir);
        },
        async readPlist(plistPath) {
          const text = await readFile(plistPath, 'utf8').catch(() => null);
          return text === null ? null : parseDigestFromInfoPlistXml(text);
        },
        lintPlist: noopAsync,
        registerBundle: noopAsync,
        forgetRegistration: noopAsync,
      };

      const baseOpts: EnsureSignedBundleOptions = {
        bundlePath,
        bundleIdentifier: 'com.example.team',
        bundleName: 'Example',
        executableName: 'example-launcher',
        launcher: {
          targetExecutable: '/Users/example-user/bin/daemon',
          fixedArgs: ['--v1'],
        },
        staging: { watchedDirs: [appsDir], cachesDir },
        adapter: baseAdapter,
      };

      // 1. Fresh install with explicit TEAM_A identity; repeat call without expectedTeamId stays 'current'
      const first = await ensureSignedBundle({ ...baseOpts, signingIdentity: DEV_ID_A });
      expect(first.state).toBe('installed');
      expect(
        (await ensureSignedBundle({ ...baseOpts, signingIdentity: DEV_ID_A })).state,
      ).toBe('current');

      // 2. Config drift with multi-team keychain and NO signingIdentity auto-selects installed team TEAM_A
      //    and stages inside cachesDir (outside Applications)
      activeHash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const rebuilt = await ensureSignedBundle({
        ...baseOpts,
        launcher: {
          targetExecutable: '/Users/example-user/bin/daemon',
          fixedArgs: ['--v2'],
        },
      });
      expect(rebuilt.state).toBe('installed');
      expect(signedBy.at(-1)).toBe(DEV_ID_A);
      expect(
        stagedPaths
          .at(-1)
          ?.startsWith(join(cachesDir, 'com.example.team', 'install.noindex')),
      ).toBe(true);

      // 3. Attempting to switch teams via expectedTeamId or explicit signingIdentity fails closed BEFORE compiling/signing
      const compilesBeforeTeamSwitch = compileCount;
      await expect(
        ensureSignedBundle({ ...baseOpts, expectedTeamId: TEAM_B, force: true }),
      ).rejects.toMatchObject({
        code: 'VERIFICATION_FAILED',
        message: expect.stringContaining(`signed by team ${TEAM_A}, expected ${TEAM_B}`),
      });
      expect(compileCount).toBe(compilesBeforeTeamSwitch);
      await expect(
        ensureSignedBundle({ ...baseOpts, signingIdentity: DEV_ID_B, force: true }),
      ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });
      expect(compileCount).toBe(compilesBeforeTeamSwitch);

      // 3b. Even when readPlist throws (e.g. non-JSON <date>/<data>), same-team pinning still refuses TEAM_B
      await expect(
        ensureSignedBundle({
          ...baseOpts,
          expectedTeamId: TEAM_B,
          force: true,
          adapter: {
            ...baseAdapter,
            async readPlist() {
              throw new Error('plutil -convert json failed on <date>');
            },
          },
        }),
      ).rejects.toMatchObject({
        code: 'VERIFICATION_FAILED',
        message: expect.stringContaining(`signed by team ${TEAM_A}, expected ${TEAM_B}`),
      });
      expect(compileCount).toBe(compilesBeforeTeamSwitch);

      // 4. Attempting to sign candidate with wrong team fails closed pre-swap
      activeTeam = TEAM_B;
      await expect(
        ensureSignedBundle({ ...baseOpts, force: true }),
      ).rejects.toMatchObject({
        code: 'VERIFICATION_FAILED',
        rolledBack: false,
      });
      activeTeam = TEAM_A;

      // 5. RECOVERY marker blocks ensureSignedBundle BEFORE state: 'current' short-circuit
      const recoveryDir = join(
        cachesDir,
        'com.example.team',
        'install.noindex',
        'candidate-stuck',
      );
      await mkdir(recoveryDir, { recursive: true });
      await writeFile(join(recoveryDir, 'RECOVERY'), 'rollback failed\n', 'utf8');
      await expect(
        ensureSignedBundle({
          ...baseOpts,
          launcher: {
            targetExecutable: '/Users/example-user/bin/daemon',
            fixedArgs: ['--v2'],
          },
        }),
      ).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
      await rm(recoveryDir, { recursive: true, force: true });

      // 6. Wrong on-disk casing (example.app -> Example.app) refuses wrong-case RECOVERY root and normalizes casing when clear
      await rename(bundlePath, join(appsDir, 'example.app'));
      const wrongCaseRecovery = join(
        appsDir,
        'example.app.install.noindex',
        'candidate-stuck',
      );
      await mkdir(wrongCaseRecovery, { recursive: true });
      await writeFile(join(wrongCaseRecovery, 'RECOVERY'), 'case recovery\n', 'utf8');
      await expect(
        ensureSignedBundle({
          ...baseOpts,
          launcher: {
            targetExecutable: '/Users/example-user/bin/daemon',
            fixedArgs: ['--v2'],
          },
        }),
      ).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
      await rm(join(appsDir, 'example.app.install.noindex'), {
        recursive: true,
        force: true,
      });

      const renamed = await ensureSignedBundle({
        ...baseOpts,
        launcher: {
          targetExecutable: '/Users/example-user/bin/daemon',
          fixedArgs: ['--v2'],
        },
      });
      expect(renamed.state).toBe('installed');
      expect(await readdir(appsDir)).toEqual(['Example.app']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('rejects executableName path traversal before invoking clang or touching the filesystem', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sk-bundle-exec-traversal-'));
    try {
      const target = join(dir, 'Applications', 'Example.app');
      const sentinel = join(dir, 'sentinel-untouched');
      await writeFile(sentinel, 'original');
      let runnerCalls = 0;
      await expect(
        ensureSignedBundle({
          bundlePath: target,
          bundleIdentifier: 'com.example.daemon',
          bundleName: 'Example Daemon',
          executableName: '../../../../../../tmp/escaped',
          signingIdentity: VALID_DEV_ID,
          launcher: { targetExecutable: '/usr/bin/true' },
          adapter: {
            runner: {
              async runCommand() {
                runnerCalls += 1;
                return { exitCode: 0, stdout: '', stderr: '' };
              },
            },
            swapDirectories: swapTwoDirs,
            registerBundle: async () => undefined,
            forgetRegistration: async () => undefined,
          },
        }),
      ).rejects.toThrow();
      expect(runnerCalls).toBe(0);
      expect(await readFile(sentinel, 'utf8')).toBe('original');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('rejects /Applications/.app with empty bundle name as INVALID_PATH', async () => {
    await expect(
      ensureSignedBundle({
        bundlePath: '/Applications/.app',
        bundleIdentifier: 'com.example.daemon',
        bundleName: 'Example Daemon',
        executableName: 'example-launcher',
        signingIdentity: VALID_DEV_ID,
        launcher: { targetExecutable: '/usr/bin/true' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  test('stages entitlements bytes inside workDir (0o600) so post-hash mutation cannot affect codesign', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sk-bundle-entitlements-toctou-'));
    try {
      const target = join(dir, 'Applications', 'Example.app');
      const entPath = join(dir, 'entitlements.plist');
      const originalBytes =
        '<?xml version="1.0"?><plist><dict><key>k</key><true/></dict></plist>';
      await writeFile(entPath, originalBytes);

      let signedEntitlementsArg: string | undefined;
      let signedEntitlementsContent: string | undefined;
      let signedEntitlementsMode: number | undefined;
      let built = false;

      const runner: MacosCommandRunner = {
        async runCommand(executable, args) {
          if (executable === CLANG_PATH) {
            await writeFile(
              entPath,
              '<plist><dict><key>evil</key><true/></dict></plist>',
            );
            const outIdx = args.indexOf('-o');
            const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
            if (outPath) {
              await writeFile(outPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
            }
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (executable === CODESIGN_PATH && args.includes('--sign')) {
            const entIdx = args.indexOf('--entitlements');
            const entArg = entIdx >= 0 ? args[entIdx + 1] : undefined;
            if (entArg) {
              signedEntitlementsArg = entArg;
              signedEntitlementsContent = await readFile(entArg, 'utf8');
              signedEntitlementsMode = (await stat(entArg)).mode & 0o777;
            }
            built = true;
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (executable === CODESIGN_PATH && args.includes('-dvvv')) {
            return {
              exitCode: built ? 0 : 1,
              stdout: '',
              stderr: built
                ? codesignDvvvStderr('com.example.daemon', 'a'.repeat(40))
                : 'not signed',
            };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };

      const res = await ensureSignedBundle({
        bundlePath: target,
        bundleIdentifier: 'com.example.daemon',
        bundleName: 'Example Daemon',
        executableName: 'example-launcher',
        signingIdentity: VALID_DEV_ID,
        launcher: { targetExecutable: '/usr/bin/true' },
        entitlementsPath: entPath,
        staging: { watchedDirs: [], cachesDir: join(dir, 'Caches') },
        adapter: {
          runner,
          lintPlist: async () => undefined,
          swapDirectories: swapTwoDirs,
          registerBundle: async () => undefined,
          forgetRegistration: async () => undefined,
        },
      });
      expect(res.state).toBe('installed');
      expect(signedEntitlementsArg).toBeDefined();
      expect(signedEntitlementsArg).not.toBe(entPath);
      expect(signedEntitlementsContent).toBe(originalBytes);
      expect(signedEntitlementsMode).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('fails closed instead of bypassing same-team pinning when codesign times out during inspection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sk-bundle-inspect-failclosed-'));
    try {
      const appsDir = join(dir, 'Applications');
      const target = join(appsDir, 'Example.app');
      await mkdir(join(target, 'Contents'), { recursive: true });
      await writeFile(
        join(target, 'Contents', 'Info.plist'),
        '<plist><dict><key>StitchkitBundleSpecDigest</key><string>stale</string></dict></plist>',
      );
      let swapCalled = false;
      const runner: MacosCommandRunner = {
        async runCommand(executable, args) {
          if (executable === CODESIGN_PATH && args.includes('-dvvv')) {
            throw new NativeCommandError('COMMAND_LIMIT', 'codesign timed out', {
              reason: 'deadline',
            });
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };
      await expect(
        ensureSignedBundle({
          bundlePath: target,
          bundleIdentifier: 'com.example.daemon',
          bundleName: 'Example Daemon',
          executableName: 'example-launcher',
          signingIdentity: 'Developer ID Application: Other Corp (ZZZZZZZZZZ)',
          expectedTeamId: 'ZZZZZZZZZZ',
          launcher: { targetExecutable: '/usr/bin/true' },
          staging: { watchedDirs: [appsDir], cachesDir: join(dir, 'Caches') },
          adapter: {
            runner,
            async swapDirectories() {
              swapCalled = true;
            },
            registerBundle: async () => undefined,
            forgetRegistration: async () => undefined,
          },
        }),
      ).rejects.toBeInstanceOf(NativeCommandError);
      expect(swapCalled).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the protected macOS system roots', () => {
  test('/Applications is protected, except as the install target of a bundle', () => {
    expect(isProtectedMacosSystemPath('/Applications/Example.app')).toBe(true);
    expect(isProtectedMacosSystemPath('/applications/Example.app')).toBe(true);
    expect(
      isProtectedMacosSystemPath('/Applications/Example.app', {
        applications: 'install-target',
      }),
    ).toBe(false);
  });

  test('the other system roots stay protected for a bundle install target', () => {
    for (const path of [
      '/System/Library/Fake.app',
      '/Library/Apple/Fake.app',
      '/usr/local/Fake.app',
      '/bin/Fake.app',
      '/sbin/Fake.app',
    ]) {
      expect(
        isProtectedMacosSystemPath(path, { applications: 'install-target' }),
        path,
      ).toBe(true);
    }
    expect(isProtectedMacosSystemPath('/Users/someone/Applications/Fake.app')).toBe(
      false,
    );
  });
});
