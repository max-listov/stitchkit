import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDefaultMacosBundleHostAdapter,
  createDefaultMacosBundleSwapAdapter,
  forgetBuildTree,
  forgetRegistration,
  forgetStaleRegistrations,
  isHostLaunchServicesDisabled,
  isPathWithinDirectory,
  KLS_APPLICATION_NOT_FOUND_ERR,
  LSREGISTER_PATH,
  MACOS_DISABLE_LSREGISTER_ENV,
  type MacosCommandRunner,
  normalizeMacosSyntheticPath,
  parseLsregisterDump,
  registerBundle,
  scanLsregisterDump,
} from '../src/entrypoints/service-host/macos';
import { NativeCommandError } from '../src/process/contract';

const SAMPLE_DUMP = [
  '--------------------------------------------------------------------------------',
  'bundle id:        100',
  'path:             /Users/example-user/Applications/Example.app (0x4f00)',
  'identifier:       com.example.daemon (0x80000001)',
  '--------------------------------------------------------------------------------',
  'bundle id:        101',
  'path:             /Users/example-user/old-build/Example.app (0x4f01)',
  'identifier:       com.example.daemon',
  '--------------------------------------------------------------------------------',
  'bundle id:        102',
  'path:             /Applications/Example.app',
  'identifier:       com.example.daemon',
  '--------------------------------------------------------------------------------',
  'bundle id:        103',
  'path:             /System/Library/CoreServices/Finder.app',
  'identifier:       com.example.daemon',
  '--------------------------------------------------------------------------------',
  'bundle id:        104',
  'path:             /private/var/folders/aa/build-dir/Example.app',
  'identifier:       com.example.helper',
  '--------------------------------------------------------------------------------',
  'bundle id:        105',
  'path:             /private/var/folders/aa/build-dir2/Other.app',
  'identifier:       com.example.helper',
].join('\n');

describe('service-host/macos LaunchServices (lsregister)', () => {
  test('registerBundle and forgetRegistration: accepts ONLY -10814 as not-registered and throws on -10815 or other errors', async () => {
    const calls: Array<{ exe: string; args: readonly string[] }> = [];
    let nextResult = { exitCode: 0, stdout: '', stderr: '' };
    const runner: MacosCommandRunner = {
      async runCommand(exe, args) {
        calls.push({ exe, args });
        return nextResult;
      },
    };

    await registerBundle({
      bundlePath: '/Users/example-user/Applications/Example.app',
      runner,
    });
    expect(calls[0]).toEqual({
      exe: LSREGISTER_PATH,
      args: ['-f', '/Users/example-user/Applications/Example.app'],
    });

    expect(
      await forgetRegistration({
        bundlePath: '/Users/example-user/Applications/Example.app',
        runner,
      }),
    ).toBe('unregistered');

    nextResult = {
      exitCode: 1,
      stdout: '',
      stderr: `LSRegisterURL failed with error ${KLS_APPLICATION_NOT_FOUND_ERR}`,
    };
    expect(
      await forgetRegistration({
        bundlePath: '/Users/example-user/Applications/Missing.app',
        runner,
      }),
    ).toBe('not-registered');

    // Non-10814 error (e.g. -10815) MUST throw COMMAND_FAILED!
    nextResult = {
      exitCode: 1,
      stdout: '',
      stderr: 'LSRegisterURL failed with error -10815',
    };
    await expect(
      forgetRegistration({
        bundlePath: '/Users/example-user/Applications/Broken.app',
        runner,
      }),
    ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    // Path containing "-10814" must NOT fake not-registered when another error occurs
    nextResult = {
      exitCode: 1,
      stdout: '',
      stderr:
        'LSRegisterURL failed for /Users/example-user/build-10814/App.app: permission denied (-50)',
    };
    await expect(
      forgetRegistration({
        bundlePath: '/Users/example-user/build-10814/App.app',
        runner,
      }),
    ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });

    // Path traversal inside isPathWithinDirectory is normalized away
    expect(
      isPathWithinDirectory('/tmp/build/../Applications/Foo.app', '/tmp/build'),
    ).toBe(false);
  });

  test('streams lsregister -dump in arbitrary UTF-8 chunks with O(1) parser, first-wins semantics, overlong line cap, and COMMAND_LIMIT translation', async () => {
    expect(parseLsregisterDump(SAMPLE_DUMP)).toEqual([
      {
        path: '/Users/example-user/Applications/Example.app',
        bundleIdentifier: 'com.example.daemon',
      },
      {
        path: '/Users/example-user/old-build/Example.app',
        bundleIdentifier: 'com.example.daemon',
      },
      { path: '/Applications/Example.app', bundleIdentifier: 'com.example.daemon' },
      {
        path: '/System/Library/CoreServices/Finder.app',
        bundleIdentifier: 'com.example.daemon',
      },
      {
        path: '/private/var/folders/aa/build-dir/Example.app',
        bundleIdentifier: 'com.example.helper',
      },
      {
        path: '/private/var/folders/aa/build-dir2/Other.app',
        bundleIdentifier: 'com.example.helper',
      },
    ]);

    const rawBytes = new TextEncoder().encode(SAMPLE_DUMP);
    const streamingRunner: MacosCommandRunner = {
      async runCommand(_exe, _args, opts) {
        if (opts?.onOutput) {
          // Deliver in tiny 19-byte chunks slicing across lines
          for (let offset = 0; offset < rawBytes.byteLength; offset += 19) {
            await opts.onOutput(rawBytes.subarray(offset, offset + 19), 'stdout');
          }
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };

    const records: string[] = [];
    const scanned = await scanLsregisterDump({
      runner: streamingRunner,
      onRecord(record) {
        records.push(record.path);
      },
    });
    expect(scanned.recordCount).toBe(6);
    expect(scanned.totalBytes).toBe(rawBytes.byteLength);
    expect(records).toHaveLength(6);

    await expect(
      scanLsregisterDump({
        runner: streamingRunner,
        maxDumpBytes: 64,
        onRecord: () => undefined,
      }),
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });

    // NativeCommandError('COMMAND_LIMIT') from runner is translated to LIMIT_EXCEEDED
    const limitRunner: MacosCommandRunner = {
      async runCommand() {
        throw new NativeCommandError('COMMAND_LIMIT', 'output budget exceeded', {
          reason: 'output-budget',
        });
      },
    };
    await expect(
      scanLsregisterDump({ runner: limitRunner, onRecord: () => undefined }),
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });

    // First-wins within a section, NUL path rejection, and >65536 char line skipping
    const trickyDump = [
      '--------------------------------------------------------------------------------',
      'path:        /Users/example-user/First.app (0x1)',
      'identifier:  com.example.first',
      'path:        /Users/example-user/NestedPlugin.appex (0x2)',
      'identifier:  com.example.nested',
      '--------------------------------------------------------------------------------',
      'path:        /Users/example-user/Bad\0Null.app',
      'identifier:  com.example.null',
      '--------------------------------------------------------------------------------',
      `notes:       ${'x'.repeat(70_000)}`,
      'path:        /Users/example-user/AfterLongLine.app',
      'identifier:  com.example.after',
    ].join('\n');
    expect(parseLsregisterDump(trickyDump)).toEqual([
      { path: '/Users/example-user/First.app', bundleIdentifier: 'com.example.first' },
      {
        path: '/Users/example-user/AfterLongLine.app',
        bundleIdentifier: 'com.example.after',
      },
    ]);
  });

  test('forgetStaleRegistrations is fail-closed without filter, protects system roots, honors keepPaths and maxUnregistrations', async () => {
    const unregisteredPaths: string[] = [];
    const seenTimeouts: Array<number | undefined> = [];
    const runner: MacosCommandRunner = {
      async runCommand(_exe, args, opts) {
        seenTimeouts.push(opts?.timeoutMs);
        if (args[0] === '-dump') return { exitCode: 0, stdout: SAMPLE_DUMP, stderr: '' };
        if (args[0] === '-u') {
          unregisteredPaths.push(args[1] ?? '');
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    };

    // Fail-closed without bundleId or bundleIdPrefix
    await expect(forgetStaleRegistrations({ runner })).rejects.toMatchObject({
      code: 'INVALID_OPTIONS',
    });
    await expect(
      forgetStaleRegistrations({ bundleIdPrefix: 'com.example.*', runner }),
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });

    const existing = new Set(['/Users/example-user/Applications/Example.app']);
    const result = await forgetStaleRegistrations({
      bundleId: 'com.example.daemon',
      keepPaths: ['/Users/example-user/Applications/Example.app'],
      timeoutMs: 7_500,
      pathExists: async (p) => existing.has(p),
      realpathFn: async (p) => p,
      runner,
    });

    expect(result.unregistered).toEqual(['/Users/example-user/old-build/Example.app']);
    expect(seenTimeouts.every((t) => t === 7_500)).toBe(true);
    expect(result.skippedProtected).toEqual([
      '/Applications/Example.app',
      '/System/Library/CoreServices/Finder.app',
    ]);
    expect(unregisteredPaths).toEqual(['/Users/example-user/old-build/Example.app']);

    // removeExistingOutsideKeep: true unregisters existing paths outside keepPaths
    const removedExisting = await forgetStaleRegistrations({
      bundleId: 'com.example.daemon',
      keepPaths: ['/Users/example-user/Applications/Example.app'],
      removeExistingOutsideKeep: true,
      pathExists: async () => true,
      realpathFn: async (p) => p,
      runner,
    });
    expect(removedExisting.unregistered).toEqual([
      '/Users/example-user/old-build/Example.app',
    ]);

    // Enforce maxUnregistrations BEFORE mutating
    unregisteredPaths.length = 0;
    await expect(
      forgetStaleRegistrations({
        bundleIdPrefix: 'com.example.',
        maxUnregistrations: 1,
        pathExists: async () => false,
        realpathFn: async (p) => p,
        runner,
      }),
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(unregisteredPaths).toEqual([]);
  });

  test('forgetBuildTree refuses root/system directories, canonicalizes /var <-> /private/var, and avoids sibling prefix collisions', async () => {
    const unregisteredPaths: string[] = [];
    const seenTimeouts: Array<number | undefined> = [];
    const runner: MacosCommandRunner = {
      async runCommand(_exe, args, opts) {
        seenTimeouts.push(opts?.timeoutMs);
        if (args[0] === '-dump') return { exitCode: 0, stdout: SAMPLE_DUMP, stderr: '' };
        if (args[0] === '-u') {
          unregisteredPaths.push(args[1] ?? '');
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    };

    for (const forbidden of [
      '/',
      '/System',
      '/Applications',
      '/Users',
      '//Users',
      '/Users/example-user',
      homedir(),
      '/Users/example-user/build/..',
      '/var',
      '/private/var',
      '/tmp',
    ]) {
      await expect(
        forgetBuildTree({ buildDir: forbidden, runner, realpathFn: async (p) => p }),
      ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    }

    // Symlink resolving into /Applications is protected and never unregistered
    unregisteredPaths.length = 0;
    const symlinkDump = [
      '--------------------------------------------------------------------------------',
      'path:        /Users/example-user/build/LinkToApp.app',
      'identifier:  com.example.daemon',
    ].join('\n');
    const symlinkRunner: MacosCommandRunner = {
      async runCommand(_exe, args) {
        if (args[0] === '-dump') return { exitCode: 0, stdout: symlinkDump, stderr: '' };
        unregisteredPaths.push(args[1] ?? '');
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    const symlinkRes = await forgetStaleRegistrations({
      bundleId: 'com.example.daemon',
      pathExists: async () => false,
      realpathFn: async (p) =>
        p === '/Users/example-user/build/LinkToApp.app' ? '/Applications/Real.app' : p,
      runner: symlinkRunner,
    });
    expect(symlinkRes.unregistered).toEqual([]);
    expect(symlinkRes.skippedProtected).toEqual([
      '/Users/example-user/build/LinkToApp.app',
    ]);
    expect(unregisteredPaths).toEqual([]);

    const res = await forgetBuildTree({
      buildDir: '/var/folders/aa/build-dir',
      timeoutMs: 6_500,
      runner,
      realpathFn: async (p) => p,
    });
    expect(res.unregistered).toEqual(['/private/var/folders/aa/build-dir/Example.app']);
    expect(unregisteredPaths).toEqual(['/private/var/folders/aa/build-dir/Example.app']);
  });

  test('APFS case-insensitivity protects lowercase/mixed-case system roots, home roots, keepPaths, and synthetic prefixes', async () => {
    expect(normalizeMacosSyntheticPath('/VAR/folders/aa')).toBe(
      '/private/VAR/folders/aa',
    );
    expect(normalizeMacosSyntheticPath('/Tmp/work')).toBe('/private/Tmp/work');
    expect(normalizeMacosSyntheticPath('/ETC/hosts')).toBe('/private/ETC/hosts');
    expect(
      isPathWithinDirectory(
        '/Private/Var/Folders/AA/Build-Dir/Example.app',
        '/var/folders/aa/build-dir',
      ),
    ).toBe(true);
    expect(
      isPathWithinDirectory(
        '/Private/Var/Folders/AA/Build-Dir2/Other.app',
        '/var/folders/aa/build-dir',
      ),
    ).toBe(false);

    const mixedCaseDump = [
      '--------------------------------------------------------------------------------',
      'path:        /system/Library/CoreServices/Finder.app',
      'identifier:  com.example.daemon',
      '--------------------------------------------------------------------------------',
      'path:        /applications/Example.app',
      'identifier:  com.example.daemon',
      '--------------------------------------------------------------------------------',
      'path:        /users/example-user/applications/example.app',
      'identifier:  com.example.daemon',
      '--------------------------------------------------------------------------------',
      'path:        /Users/example-user/stale-build/Example.app',
      'identifier:  com.example.daemon',
    ].join('\n');

    const unregistered: string[] = [];
    const runner: MacosCommandRunner = {
      async runCommand(_exe, args) {
        if (args[0] === '-dump')
          return { exitCode: 0, stdout: mixedCaseDump, stderr: '' };
        if (args[0] === '-u') {
          unregistered.push(args[1] ?? '');
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    };

    const stale = await forgetStaleRegistrations({
      bundleId: 'com.example.daemon',
      keepPaths: ['/Users/example-user/Applications/Example.app'],
      pathExists: async () => false,
      realpathFn: async (p) => p,
      runner,
    });
    expect(stale.skippedProtected).toEqual([
      '/system/Library/CoreServices/Finder.app',
      '/applications/Example.app',
    ]);
    expect(stale.unregistered).toEqual(['/Users/example-user/stale-build/Example.app']);
    expect(unregistered).toEqual(['/Users/example-user/stale-build/Example.app']);

    for (const forbidden of [
      '/system',
      '/SYSTEM/Library',
      '/applications',
      '/APPLICATIONS/Foo',
      '/library',
      '/users',
      '/users/example-user',
      '/USERS/Example-User',
      '/private/USERS/example-user',
      '/VAR',
      '/PRIVATE/VAR',
      '/TMP',
      '/ETC',
      homedir().toUpperCase(),
    ]) {
      await expect(
        forgetBuildTree({ buildDir: forbidden, runner, realpathFn: async (p) => p }),
      ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    }
  });

  test('STITCHKIT_DISABLE_HOST_LSREGISTER isolates default host lsregister without affecting injected runners or path validation', async () => {
    expect(isHostLaunchServicesDisabled({ [MACOS_DISABLE_LSREGISTER_ENV]: '1' })).toBe(
      true,
    );
    expect(
      isHostLaunchServicesDisabled({ [MACOS_DISABLE_LSREGISTER_ENV]: ' true ' }),
    ).toBe(true);
    expect(isHostLaunchServicesDisabled({ [MACOS_DISABLE_LSREGISTER_ENV]: 'YES' })).toBe(
      true,
    );
    expect(isHostLaunchServicesDisabled({ [MACOS_DISABLE_LSREGISTER_ENV]: '0' })).toBe(
      false,
    );
    expect(
      isHostLaunchServicesDisabled({ [MACOS_DISABLE_LSREGISTER_ENV]: 'false' }),
    ).toBe(false);
    expect(isHostLaunchServicesDisabled({})).toBe(false);

    const saved = process.env[MACOS_DISABLE_LSREGISTER_ENV];
    try {
      process.env[MACOS_DISABLE_LSREGISTER_ENV] = '1';

      // Default host calls no-op cleanly without spawning /System/.../lsregister
      await expect(
        registerBundle({ bundlePath: '/Users/example-user/Applications/Isolated.app' }),
      ).resolves.toBeUndefined();
      await expect(
        forgetRegistration({
          bundlePath: '/Users/example-user/Applications/Isolated.app',
        }),
      ).resolves.toBe('not-registered');

      // Default bundle adapters honor the env guard when no custom runner/LS callback is supplied
      const swapAdapter = createDefaultMacosBundleSwapAdapter();
      const hostAdapter = createDefaultMacosBundleHostAdapter();
      await expect(
        swapAdapter.registerBundle('/Users/example-user/Applications/Isolated.app'),
      ).resolves.toBeUndefined();
      await expect(
        hostAdapter.registerBundle('/Users/example-user/Applications/Isolated.app'),
      ).resolves.toBeUndefined();
      await expect(
        hostAdapter.forgetRegistration('/Users/example-user/Applications/Isolated.app'),
      ).resolves.toBeUndefined();

      // Path validation still fails closed while disabled
      await expect(
        registerBundle({ bundlePath: 'relative/Bad.app' }),
      ).rejects.toMatchObject({
        code: 'INVALID_OPTIONS',
      });
      await expect(
        forgetRegistration({ bundlePath: 'relative/Bad.app' }),
      ).rejects.toMatchObject({
        code: 'INVALID_OPTIONS',
      });

      // Explicit injected runner still executes
      const calls: string[] = [];
      const mockRunner: MacosCommandRunner = {
        async runCommand(exe, args) {
          calls.push(`${exe} ${args.join(' ')}`);
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };
      await registerBundle({
        bundlePath: '/Users/example-user/Applications/Mocked.app',
        runner: mockRunner,
      });
      expect(
        await forgetRegistration({
          bundlePath: '/Users/example-user/Applications/Mocked.app',
          runner: mockRunner,
        }),
      ).toBe('unregistered');
      expect(calls).toEqual([
        `${LSREGISTER_PATH} -f /Users/example-user/Applications/Mocked.app`,
        `${LSREGISTER_PATH} -u /Users/example-user/Applications/Mocked.app`,
      ]);

      const staleDisabled = await forgetStaleRegistrations({
        bundleId: 'com.example.disabled',
      });
      expect(staleDisabled).toEqual({
        scanned: 0,
        unregistered: [],
        skippedProtected: [],
        alreadyAbsent: [],
      });
      const treeDisabled = await forgetBuildTree({
        buildDir: '/tmp/stitchkit-disabled-build-tree',
      });
      expect(treeDisabled).toEqual({
        scanned: 0,
        unregistered: [],
        skippedProtected: [],
        alreadyAbsent: [],
      });
    } finally {
      if (saved === undefined) delete process.env[MACOS_DISABLE_LSREGISTER_ENV];
      else process.env[MACOS_DISABLE_LSREGISTER_ENV] = saved;
    }
  });

  test('ancestor-walking canonicalization matches deleted records under symlinked buildDir and protects symlinked /Applications leaves', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sk-ls-symlink-canon-'));
    try {
      const realTarget = join(dir, 'target.noindex');
      await mkdir(realTarget, { recursive: true });
      const symlinkTarget = join(dir, 'target');
      await symlink(realTarget, symlinkTarget);

      const linkApps = join(dir, 'link-apps');
      await symlink('/Applications', linkApps);

      const deletedBuildApp = join(symlinkTarget, 'release', 'bundle', 'App.app');
      const nonExistentSystemLeaf = join(linkApps, 'Missing.app');
      const dump = [
        '--------------------------------------------------------------------------------',
        `path:             ${deletedBuildApp}`,
        'identifier:       com.example.build',
        '--------------------------------------------------------------------------------',
        `path:             ${nonExistentSystemLeaf}`,
        'identifier:       com.example.build',
        '--------------------------------------------------------------------------------',
      ].join('\n');

      const unregisteredCalls: string[] = [];
      const runner: MacosCommandRunner = {
        async runCommand(_exe, args) {
          if (args[0] === '-dump') return { exitCode: 0, stdout: dump, stderr: '' };
          if (args[0] === '-u' && args[1]) {
            unregisteredCalls.push(args[1]);
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };

      const treeRes = await forgetBuildTree({
        buildDir: symlinkTarget,
        runner,
      });
      expect(treeRes.unregistered).toEqual([deletedBuildApp]);
      expect(unregisteredCalls).toEqual([deletedBuildApp]);

      const staleRes = await forgetStaleRegistrations({
        bundleId: 'com.example.build',
        runner,
      });
      expect(staleRes.skippedProtected).toEqual([nonExistentSystemLeaf]);
      expect(staleRes.unregistered).toEqual([deletedBuildApp]);

      await expect(
        forgetBuildTree({
          buildDir: join(linkApps, 'SubDir'),
          runner,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('forgetRegistration strips /private and URI-encoded path variants before checking -10814', async () => {
    const bundlePath = '/tmp/build-10814/My App.app';
    const runner: MacosCommandRunner = {
      async runCommand() {
        return {
          exitCode: 1,
          stdout: '',
          stderr:
            'Unable to unregister file:///private/tmp/build-10814/My%20App.app (error -50)',
        };
      },
    };
    await expect(forgetRegistration({ bundlePath, runner })).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
    });
  });
});
