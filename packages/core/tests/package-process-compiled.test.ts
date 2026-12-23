import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createNativePackaging } from '../src/entrypoints/files/packaging';
import { runNativeCommand } from '../src/entrypoints/process';
import { WORK_ORIGIN_ENV, WorkOriginSchema } from '../src/entrypoints/service-host/work';
import { nativePlugin } from '../src/files/native-packaging-plugin';
import {
  OWNER_LOSS_GUARD_FLAG,
  ownerLossGuardCommand,
  parseOwnerLossGuardArgs,
  prepareOwnerLossGuardLaunch,
} from '../src/process/owner-loss-protocol';
import {
  BUN_BE_BUN_CARRIER_ENV,
  isBunVirtualEntry,
  isPackageSelfInvocation,
  packageSelfCommand,
  packageSelfEntry,
  preparePackageSelfEnv,
  RESTORE_BUN_BE_BUN_FLAG,
  restorePackageSelfEnv,
} from '../src/process/package-entry';
import { parseWorkRootArgs, WORK_ROOT_FLAG } from '../src/process/work-root';
import {
  reapAfterEachTest,
  trackGroupLeader,
  trackPidFile,
  trackProcess,
} from './support/process-reaper';
import { processAlive } from './support/process-state';
import { observe, until } from './support/until';

const PACKAGE_ROOT = join(import.meta.dir, '..');
const SRC = join(PACKAGE_ROOT, 'src/entrypoints');

function darwinEmbeddedPlugins(): Bun.BunPlugin[] {
  if (process.platform !== 'darwin') return [];
  const architecture = process.arch;
  const manifestPath = join(PACKAGE_ROOT, 'native-assets.json');
  let missingCode = 'NATIVE_ASSET_MISSING';
  if (existsSync(manifestPath)) {
    const packaged = createNativePackaging({
      platform: 'darwin',
      architecture,
      delivery: 'embedded',
    });
    if (packaged.state === 'ready') return [packaged.plugin];
    if (packaged.state === 'unsupported') {
      throw new Error(
        `Darwin native target unsupported (${packaged.code}): ${packaged.architecture}`,
      );
    }
    if (packaged.state === 'mismatch') {
      throw new Error(
        `Darwin native asset digest mismatch (${packaged.code}): expected ${JSON.stringify(packaged.expected)}, actual ${JSON.stringify(packaged.actual)}`,
      );
    }
    missingCode = packaged.code;
  }
  const rawLayout: unknown = JSON.parse(
    readFileSync(join(PACKAGE_ROOT, 'native-layout.json'), 'utf8'),
  );
  const loaderName =
    typeof rawLayout === 'object' &&
    rawLayout !== null &&
    'loader' in rawLayout &&
    typeof rawLayout.loader === 'string'
      ? rawLayout.loader
      : undefined;
  const assets =
    typeof rawLayout === 'object' &&
    rawLayout !== null &&
    'assets' in rawLayout &&
    typeof rawLayout.assets === 'object' &&
    rawLayout.assets !== null
      ? rawLayout.assets
      : undefined;
  const assetEntry =
    assets !== undefined && architecture in assets
      ? Reflect.get(assets, architecture)
      : undefined;
  if (!loaderName || typeof assetEntry !== 'string') {
    throw new Error(
      `Unsupported Darwin architecture in native-layout.json: ${architecture}`,
    );
  }
  const addonPath = join(PACKAGE_ROOT, assetEntry);
  if (!existsSync(addonPath)) {
    throw new Error(
      `Darwin native addon missing for compiled test (${missingCode}): run bun --filter stitchkit build:native-contained-files`,
    );
  }
  return [
    nativePlugin(
      {
        root: PACKAGE_ROOT,
        version: '0.0.0-source',
        loaderPath: join(PACKAGE_ROOT, loaderName),
        loaderName,
      },
      { [architecture]: addonPath },
      new Map([[addonPath, new Uint8Array(readFileSync(addonPath))]]),
      undefined,
    ),
  ];
}
const POSIX = process.platform === 'linux' || process.platform === 'darwin';
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe('package-entry self-invocation helpers', () => {
  test('isBunVirtualEntry matches only root-anchored POSIX and Windows virtual Bun paths', () => {
    expect(isBunVirtualEntry('/$bunfs/root/app')).toBe(true);
    expect(isBunVirtualEntry('/$bunfs/')).toBe(true);
    expect(isBunVirtualEntry('B:\\~BUN\\root\\app.exe')).toBe(true);
    expect(isBunVirtualEntry('c:/~bun/root/app.exe')).toBe(true);

    expect(isBunVirtualEntry(undefined)).toBe(false);
    expect(isBunVirtualEntry('')).toBe(false);
    expect(isBunVirtualEntry('/$bunfs')).toBe(false);
    expect(isBunVirtualEntry('/tmp/$bunfs/root/app')).toBe(false);
    expect(isBunVirtualEntry('C:\\tmp\\~BUN\\root\\app.exe')).toBe(false);
    expect(isBunVirtualEntry('/opt/app/entry.ts')).toBe(false);
  });

  test('packageSelfEntry prefers virtual Bun.main over moduleUrl and falls back to fileURLToPath', () => {
    const buildUrl = pathToFileURL('/build/src/entry.ts').href;
    expect(packageSelfEntry(buildUrl, { bunMain: '/$bunfs/root/app' })).toBe(
      '/$bunfs/root/app',
    );
    expect(packageSelfEntry(buildUrl, { bunMain: '/real/main.ts' })).toBe(
      '/build/src/entry.ts',
    );
    expect(packageSelfEntry(buildUrl, { bunMain: undefined })).toBe(
      '/build/src/entry.ts',
    );
  });

  test('packageSelfCommand omits virtual entries and keeps filesystem entries', () => {
    expect(
      packageSelfCommand(
        '/$bunfs/root/app',
        [OWNER_LOSS_GUARD_FLAG, 'group', '/bin/echo'],
        '/bin/app',
      ),
    ).toEqual(['/bin/app', OWNER_LOSS_GUARD_FLAG, 'group', '/bin/echo']);

    expect(
      packageSelfCommand(
        '/opt/app/guard.js',
        [OWNER_LOSS_GUARD_FLAG, 'group', '/bin/echo'],
        '/usr/bin/bun',
      ),
    ).toEqual([
      '/usr/bin/bun',
      '/opt/app/guard.js',
      OWNER_LOSS_GUARD_FLAG,
      'group',
      '/bin/echo',
    ]);

    expect(
      ownerLossGuardCommand(
        {
          entry: '/$bunfs/root/app',
          signalTarget: 'group',
          cwdDescriptor: 4,
          restoreBunBeBun: true,
        },
        '/bin/echo',
        ['ok'],
      ),
    ).toEqual([
      process.execPath,
      OWNER_LOSS_GUARD_FLAG,
      'group',
      '--stitchkit-cwd-fd',
      '4',
      RESTORE_BUN_BE_BUN_FLAG,
      '/bin/echo',
      'ok',
    ]);
  });

  test('isPackageSelfInvocation checks argv[2] before inspecting moduleUrl and matches virtual Bun.main', () => {
    // Non-matching flag exits before fileURLToPath: invalid URL must not throw.
    expect(
      isPackageSelfInvocation('not-a-file-url', OWNER_LOSS_GUARD_FLAG, [
        'bun',
        '/app.ts',
        'serve',
      ]),
    ).toBe(false);

    const buildUrl = pathToFileURL('/build/src/entry.ts').href;
    expect(
      isPackageSelfInvocation(
        buildUrl,
        OWNER_LOSS_GUARD_FLAG,
        ['bun', '/$bunfs/root/app', OWNER_LOSS_GUARD_FLAG, 'group'],
        { bunMain: '/$bunfs/root/app' },
      ),
    ).toBe(true);
    expect(
      isPackageSelfInvocation(
        buildUrl,
        OWNER_LOSS_GUARD_FLAG,
        ['bun', '/$bunfs/root/other', OWNER_LOSS_GUARD_FLAG, 'group'],
        { bunMain: '/$bunfs/root/app' },
      ),
    ).toBe(false);
    expect(
      isPackageSelfInvocation(
        buildUrl,
        WORK_ROOT_FLAG,
        ['bun', '/build/src/entry.ts', WORK_ROOT_FLAG],
        { bunMain: undefined },
      ),
    ).toBe(true);
    expect(
      isPackageSelfInvocation(buildUrl, WORK_ROOT_FLAG, ['bun'], {
        bunMain: '/$bunfs/root/app',
      }),
    ).toBe(false);
  });

  test('preparePackageSelfEnv and restorePackageSelfEnv carry BUN_BE_BUN losslessly for virtual entries only', () => {
    const plainEnv = { PATH: '/usr/bin', BUN_BE_BUN: '1' };
    expect(preparePackageSelfEnv('/real/entry.ts', plainEnv)).toEqual({
      env: plainEnv,
      restoreBunBeBun: false,
    });
    expect(preparePackageSelfEnv('/$bunfs/root/app', undefined)).toEqual({
      env: undefined,
      restoreBunBeBun: false,
    });
    const withoutFlag = { PATH: '/usr/bin' };
    expect(preparePackageSelfEnv('/$bunfs/root/app', withoutFlag)).toEqual({
      env: withoutFlag,
      restoreBunBeBun: false,
    });

    const stashed = preparePackageSelfEnv('/$bunfs/root/app', plainEnv);
    expect(stashed.restoreBunBeBun).toBe(true);
    expect(stashed.env.BUN_BE_BUN).toBeUndefined();
    expect(stashed.env[BUN_BE_BUN_CARRIER_ENV]).toBe(JSON.stringify({ value: '1' }));
    expect(plainEnv.BUN_BE_BUN).toBe('1');
    expect(restorePackageSelfEnv(stashed.env, true)).toEqual(plainEnv);

    const nestedEnv = {
      PATH: '/usr/bin',
      BUN_BE_BUN: '1',
      [BUN_BE_BUN_CARRIER_ENV]: 'outer-carrier',
    };
    const stashedNested = preparePackageSelfEnv('/$bunfs/root/app', nestedEnv);
    expect(stashedNested.restoreBunBeBun).toBe(true);
    expect(stashedNested.env.BUN_BE_BUN).toBeUndefined();
    expect(restorePackageSelfEnv(stashedNested.env, true)).toEqual(nestedEnv);

    // Edge values: empty string, '0', explicit undefined, and empty previous carrier.
    for (const value of ['', '0']) {
      const edgeEnv = { PATH: '/usr/bin', BUN_BE_BUN: value };
      const edgeStashed = preparePackageSelfEnv('/$bunfs/root/app', edgeEnv);
      expect(edgeStashed.restoreBunBeBun).toBe(true);
      expect(edgeStashed.env.BUN_BE_BUN).toBeUndefined();
      expect(restorePackageSelfEnv(edgeStashed.env, true)).toEqual(edgeEnv);
    }
    const undefinedValueEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      BUN_BE_BUN: undefined,
    };
    expect(preparePackageSelfEnv('/$bunfs/root/app', undefinedValueEnv)).toEqual({
      env: undefinedValueEnv,
      restoreBunBeBun: false,
    });
    const emptyPreviousEnv = {
      PATH: '/usr/bin',
      BUN_BE_BUN: '1',
      [BUN_BE_BUN_CARRIER_ENV]: '',
    };
    const stashedEmptyPrev = preparePackageSelfEnv('/$bunfs/root/app', emptyPreviousEnv);
    expect(stashedEmptyPrev.restoreBunBeBun).toBe(true);
    expect(restorePackageSelfEnv(stashedEmptyPrev.env, true)).toEqual(emptyPreviousEnv);

    // When env is undefined under a virtual entry, ambient process.env.BUN_BE_BUN is materialized.
    const hadBunBeBun = Object.hasOwn(process.env, 'BUN_BE_BUN');
    const savedBunBeBun = process.env.BUN_BE_BUN;
    const hadCarrier = Object.hasOwn(process.env, BUN_BE_BUN_CARRIER_ENV);
    const savedCarrier = process.env[BUN_BE_BUN_CARRIER_ENV];
    try {
      process.env.BUN_BE_BUN = '1';
      process.env[BUN_BE_BUN_CARRIER_ENV] = 'ambient-prev';
      const ambientPrepared = preparePackageSelfEnv('/$bunfs/root/app', undefined);
      expect(ambientPrepared.restoreBunBeBun).toBe(true);
      expect(ambientPrepared.env).toBeDefined();
      expect(ambientPrepared.env?.BUN_BE_BUN).toBeUndefined();
      const restoredAmbient = restorePackageSelfEnv(ambientPrepared.env ?? {}, true);
      expect(restoredAmbient.BUN_BE_BUN).toBe('1');
      expect(restoredAmbient[BUN_BE_BUN_CARRIER_ENV]).toBe('ambient-prev');

      // Explicit env without BUN_BE_BUN does not inherit ambient process.env.BUN_BE_BUN.
      expect(preparePackageSelfEnv('/$bunfs/root/app', withoutFlag)).toEqual({
        env: withoutFlag,
        restoreBunBeBun: false,
      });
    } finally {
      if (hadBunBeBun && savedBunBeBun !== undefined)
        process.env.BUN_BE_BUN = savedBunBeBun;
      else delete process.env.BUN_BE_BUN;
      if (hadCarrier && savedCarrier !== undefined)
        process.env[BUN_BE_BUN_CARRIER_ENV] = savedCarrier;
      else delete process.env[BUN_BE_BUN_CARRIER_ENV];
    }

    expect(restorePackageSelfEnv(stashed.env, false)).toBe(stashed.env);
    expect(() => restorePackageSelfEnv({ PATH: '/usr/bin' }, true)).toThrow(
      'missing its BUN_BE_BUN carrier',
    );
    expect(() =>
      restorePackageSelfEnv({ [BUN_BE_BUN_CARRIER_ENV]: '{bad' }, true),
    ).toThrow('unreadable BUN_BE_BUN carrier');
    expect(() =>
      restorePackageSelfEnv(
        { [BUN_BE_BUN_CARRIER_ENV]: JSON.stringify({ value: 1 }) },
        true,
      ),
    ).toThrow('invalid BUN_BE_BUN carrier');

    const launch = prepareOwnerLossGuardLaunch(
      { entry: '/$bunfs/root/app', signalTarget: 'group' },
      '/bin/echo',
      ['ok'],
      { BUN_BE_BUN: '1' },
    );
    expect(launch.command).toEqual([
      process.execPath,
      OWNER_LOSS_GUARD_FLAG,
      'group',
      RESTORE_BUN_BE_BUN_FLAG,
      '/bin/echo',
      'ok',
    ]);
    expect(launch.env?.BUN_BE_BUN).toBeUndefined();

    // A stale restoreBunBeBun: true on the invocation is cleared when BUN_BE_BUN is absent.
    const clearedLaunch = prepareOwnerLossGuardLaunch(
      { entry: '/$bunfs/root/app', signalTarget: 'group', restoreBunBeBun: true },
      '/bin/echo',
      ['ok'],
      { PATH: '/usr/bin' },
    );
    expect(clearedLaunch.command).toEqual([
      process.execPath,
      OWNER_LOSS_GUARD_FLAG,
      'group',
      '/bin/echo',
      'ok',
    ]);
  });

  test('cursor option parsers accept owner-loss and work-root options in any order', () => {
    const cwdFirst = parseOwnerLossGuardArgs([
      'group',
      '--stitchkit-cwd-fd',
      '4',
      RESTORE_BUN_BE_BUN_FLAG,
      '/bin/echo',
      'ok',
    ]);
    const restoreFirst = parseOwnerLossGuardArgs([
      'group',
      RESTORE_BUN_BE_BUN_FLAG,
      '--stitchkit-cwd-fd',
      '4',
      '/bin/echo',
      'ok',
    ]);
    expect(cwdFirst).toEqual({
      signalTarget: 'group',
      cwdDescriptor: 4,
      restoreBunBeBun: true,
      executable: '/bin/echo',
      args: ['ok'],
    });
    expect(restoreFirst).toEqual(cwdFirst);
    expect(() =>
      parseOwnerLossGuardArgs(['group', '--stitchkit-cwd-fd', '9', '/bin/echo']),
    ).toThrow('Invalid command directory descriptor');

    expect(
      parseWorkRootArgs([
        WORK_ORIGIN_ENV,
        '{"v":1}',
        RESTORE_BUN_BE_BUN_FLAG,
        '--',
        '/bin/echo',
        'hi',
      ]),
    ).toEqual({
      variable: WORK_ORIGIN_ENV,
      origin: '{"v":1}',
      restoreBunBeBun: true,
      executable: '/bin/echo',
      args: ['hi'],
    });
    expect(parseWorkRootArgs([WORK_ORIGIN_ENV, '{"v":1}', '--', '/bin/echo'])).toEqual({
      variable: WORK_ORIGIN_ENV,
      origin: '{"v":1}',
      restoreBunBeBun: false,
      executable: '/bin/echo',
      args: [],
    });
    expect(() =>
      parseWorkRootArgs([WORK_ORIGIN_ENV, '{"v":1}', '--unknown', '--', '/bin/echo']),
    ).toThrow('Work root received an invalid invocation');
    expect(() => parseWorkRootArgs([WORK_ORIGIN_ENV, '{"v":1}', '/bin/echo'])).toThrow(
      'Work root received an invalid invocation',
    );
  });
});

describe.skipIf(!POSIX)('bun build --compile package process integration', () => {
  let root: string;
  reapAfterEachTest();
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'stitchkit-compiled-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function compileApp(
    name: string,
    source: string,
    options?: { readonly bytecode?: boolean },
  ): Promise<string> {
    const entry = join(root, `${name}.ts`);
    const outfile = join(root, name);
    await writeFile(entry, source);
    if (process.platform === 'darwin') {
      const built = await Bun.build({
        entrypoints: [entry],
        target: 'bun',
        plugins: darwinEmbeddedPlugins(),
        compile: { outfile },
        ...(options?.bytecode ? { bytecode: true } : {}),
      });
      if (!built.success) {
        throw new Error(`Bun.build compile failed: ${JSON.stringify(built.logs)}`);
      }
      return outfile;
    }
    const compiled = await runNativeCommand({
      executable: process.execPath,
      args: [
        'build',
        '--compile',
        ...(options?.bytecode ? ['--bytecode'] : []),
        entry,
        '--outfile',
        outfile,
      ],
      envPolicy: 'ambient',
      timeoutMs: 60_000,
      capture: true,
      maxOutputBytes: 1024 * 1024,
      onLeaderStarted: trackGroupLeader,
    });
    if (compiled.exitCode !== 0) {
      throw new Error(
        `bun build --compile failed (${compiled.exitCode}): ${decode(compiled.stderr)}`,
      );
    }
    return outfile;
  }

  function runBinary(
    binary: string,
    args: readonly string[] = [],
    env: Record<string, string> = { PATH: '/usr/bin:/bin' },
  ) {
    return runNativeCommand({
      executable: binary,
      args: [...args],
      env,
      capture: true,
      maxOutputBytes: 1024 * 1024,
      timeoutMs: 30_000,
      onLeaderStarted: trackGroupLeader,
    });
  }

  function multiModeAppSource(): string {
    return `
import { bootstrapPackageProcess } from ${JSON.stringify(join(SRC, 'process/bootstrap.ts'))};
import { runNativeCommand, streamNativeCommand } from ${JSON.stringify(join(SRC, 'process.ts'))};
import { launchWork, workCommand } from ${JSON.stringify(join(SRC, 'service-host/work.ts'))};

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const makeOwner = (id: string) => ({
  launcher: 'stitchkit-test',
  id: id + '-' + process.pid,
  label: 'Compiled integration test',
  project: null,
  agent: null,
  parent: null,
});

async function main() {
  const mode = process.argv[2] ?? 'echo';
  if (mode === 'echo') {
    const res = await runNativeCommand({
      executable: '/bin/echo',
      args: ['ok'],
      ownerLoss: 'terminate',
      timeoutMs: 10_000,
      capture: true,
      maxOutputBytes: 1024,
    });
    console.log(decode(res.stdout).trim());
    return;
  }
  if (mode === 'bun-be-bun-guard') {
    const previousCarrier = process.argv[3];
    const res = await runNativeCommand({
      executable: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_SELF_BUN_BE_BUN ?? null }))',
      ],
      env: {
        PATH: '/usr/bin:/bin',
        BUN_BE_BUN: '1',
        ...(previousCarrier !== undefined ? { __STITCHKIT_SELF_BUN_BE_BUN: previousCarrier } : {}),
      },
      ownerLoss: 'terminate',
      timeoutMs: 15_000,
      capture: true,
      maxOutputBytes: 16_384,
    });
    console.log(decode(res.stdout).trim());
    return;
  }
  if (mode === 'work-place') {
    const placed = await workCommand({
      owner: makeOwner('place'),
      placement: { kind: 'process-root' },
      executable: '/bin/sh',
      args: ['-c', 'printf "%s\\\\n%s" "$$" "$${WORK_ORIGIN_ENV}"'],
      env: { PATH: '/usr/bin:/bin' },
    });
    console.log(JSON.stringify(placed));
    return;
  }
  if (mode === 'work-launch') {
    const launch = await launchWork({
      owner: makeOwner('launch'),
      placement: { kind: 'process-root' },
      command: {
        executable: '/bin/sh',
        args: ['-c', 'printf "%s\\\\n%s" "$$" "$${WORK_ORIGIN_ENV}"'],
        env: { PATH: '/usr/bin:/bin' },
        capture: true,
        maxOutputBytes: 16_384,
        timeoutMs: 15_000,
      },
    });
    const result = await launch.result;
    console.log(JSON.stringify({ root: launch.root, origin: launch.origin, stdout: decode(result.stdout) }));
    return;
  }
  if (mode === 'work-bun-be-bun') {
    const previousCarrier = process.argv[3];
    const placed = await workCommand({
      owner: makeOwner('bebun'),
      placement: { kind: 'process-root' },
      executable: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ pid: process.pid, bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_SELF_BUN_BE_BUN ?? null, origin: process.env.STITCHKIT_WORK_ORIGIN ?? null }))',
      ],
      env: {
        PATH: '/usr/bin:/bin',
        BUN_BE_BUN: '1',
        ...(previousCarrier !== undefined ? { __STITCHKIT_SELF_BUN_BE_BUN: previousCarrier } : {}),
      },
    });
    const ran = await runNativeCommand({
      executable: placed.executable,
      args: placed.args,
      env: placed.env,
      capture: true,
      maxOutputBytes: 16_384,
      timeoutMs: 15_000,
    });
    console.log(JSON.stringify({ placed, exitCode: ran.exitCode, stdout: decode(ran.stdout).trim(), stderr: decode(ran.stderr) }));
    return;
  }
  if (mode === 'bun-be-bun-inherit') {
    const res = await runNativeCommand({
      executable: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_SELF_BUN_BE_BUN ?? null }))',
      ],
      env: { PATH: '/usr/bin:/bin', BUN_BE_BUN: '1' },
      ownerLoss: 'terminate',
      stdio: 'inherit',
      timeoutMs: 15_000,
    });
    if (res.exitCode !== 0) process.exitCode = res.exitCode ?? 1;
    return;
  }
  if (mode === 'bun-be-bun-stream') {
    const stream = streamNativeCommand({
      executable: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_SELF_BUN_BE_BUN ?? null }))',
      ],
      env: { PATH: '/usr/bin:/bin', BUN_BE_BUN: '1' },
      ownerLoss: 'terminate',
      timeoutMs: 15_000,
    });
    const [stdoutText, _stderrText, res] = await Promise.all([
      new Response(stream.stdout).text(),
      new Response(stream.stderr).text(),
      stream.result,
    ]);
    if (res.exitCode !== 0) process.exitCode = res.exitCode ?? 1;
    console.log(stdoutText.trim());
    return;
  }
  if (mode === 'ambient-guard-bun-be-bun') {
    process.env.BUN_BE_BUN = '1';
    process.env.__STITCHKIT_SELF_BUN_BE_BUN = 'ambient-guard-val';
    process.env.STITCHKIT_AMBIENT_MARKER = 'guard-present';
    const res = await runNativeCommand({
      executable: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_SELF_BUN_BE_BUN ?? null, marker: process.env.STITCHKIT_AMBIENT_MARKER ?? null }))',
      ],
      envPolicy: 'ambient',
      ownerLoss: 'terminate',
      timeoutMs: 15_000,
      capture: true,
      maxOutputBytes: 16_384,
    });
    console.log(decode(res.stdout).trim());
    return;
  }
  if (mode === 'work-launch-ambient-bun-be-bun') {
    process.env.BUN_BE_BUN = '1';
    process.env.__STITCHKIT_SELF_BUN_BE_BUN = 'caller-val';
    process.env.STITCHKIT_AMBIENT_MARKER = 'work-present';
    const launch = await launchWork({
      owner: makeOwner('ambient-bebun'),
      placement: { kind: 'process-root' },
      command: {
        executable: process.execPath,
        args: [
          '-e',
          'console.log(JSON.stringify({ pid: process.pid, bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_SELF_BUN_BE_BUN ?? null, marker: process.env.STITCHKIT_AMBIENT_MARKER ?? null, origin: process.env.STITCHKIT_WORK_ORIGIN ?? null }))',
        ],
        envPolicy: 'ambient',
        capture: true,
        maxOutputBytes: 16_384,
        timeoutMs: 15_000,
      },
    });
    const result = await launch.result;
    console.log(JSON.stringify({ root: launch.root, origin: launch.origin, exitCode: result.exitCode, stdout: decode(result.stdout).trim() }));
    return;
  }
  console.error('unknown mode: ' + mode);
  process.exitCode = 64;
}

if (!bootstrapPackageProcess()) {
  void main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
`;
  }

  test('repro: compiled binary with bootstrapPackageProcess runs ownerLoss terminate cleanly', async () => {
    const binary = await compileApp(
      'repro-echo',
      `
import { bootstrapPackageProcess } from ${JSON.stringify(join(SRC, 'process/bootstrap.ts'))};
import { runNativeCommand } from ${JSON.stringify(join(SRC, 'process.ts'))};

if (!bootstrapPackageProcess()) {
  const res = await runNativeCommand({
    executable: '/bin/echo',
    args: ['ok'],
    ownerLoss: 'terminate',
    timeoutMs: 10_000,
    capture: true,
    maxOutputBytes: 1024,
  });
  console.log(new TextDecoder().decode(res.stdout).trim());
}
`,
    );
    const result = await runBinary(binary);
    expect(result.exitCode).toBe(0);
    expect(decode(result.stdout).trim()).toBe('ok');
  }, 120_000);

  test('negative control: compiled binary without bootstrapPackageProcess refuses ownerLoss start', async () => {
    const binary = await compileApp(
      'no-bootstrap-owner-loss',
      `
async function main() {
  if (process.argv[2] !== 'run') {
    console.error('unknown application command');
    process.exitCode = 64;
    return;
  }
  // Keep stitchkit/process behind a dynamic import so the inner guard call hits the dispatcher
  // cleanly without recursing.
  const { runNativeCommand } = await import(${JSON.stringify(join(SRC, 'process.ts'))});
  try {
    await runNativeCommand({
      executable: '/bin/echo',
      args: ['ok'],
      ownerLoss: 'terminate',
      timeoutMs: 10_000,
      capture: true,
      maxOutputBytes: 1024,
    });
    console.log('unexpected-success');
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'UNKNOWN';
    console.log(JSON.stringify({ code }));
    process.exitCode = 1;
  }
}
await main();
`,
    );
    const result = await runBinary(binary, ['run']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(decode(result.stdout).trim())).toEqual({
      code: 'COMMAND_UNAVAILABLE',
    });

    const direct = await runBinary(binary, [OWNER_LOSS_GUARD_FLAG]);
    expect(direct.exitCode).toBe(64);
    expect(decode(direct.stderr)).toBe('unknown application command\n');
  }, 120_000);

  test('SIGKILL of compiled owner terminates guard, target shell, and grandchild while neighbor survives', async () => {
    const binary = await compileApp(
      'sigkill-owner',
      `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootstrapPackageProcess } from ${JSON.stringify(join(SRC, 'process/bootstrap.ts'))};
import { runNativeCommand } from ${JSON.stringify(join(SRC, 'process.ts'))};

if (!bootstrapPackageProcess()) {
  const dir = process.argv[2];
  if (!dir) process.exit(2);
  await runNativeCommand({
    executable: '/bin/sh',
    args: ['-c', 'echo $$ > "$1/target.pid"; sleep 300 >/dev/null 2>&1 & echo $! > "$1/member.pid"; wait', 'sh', dir],
    env: { PATH: '/usr/bin:/bin' },
    ownerLoss: 'terminate',
    timeoutMs: 60_000,
    onLeaderStarted: ({ pid }) => {
      writeFileSync(join(dir, 'leader.pid'), String(pid));
    },
  });
}
`,
    );

    const neighbor = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    if (neighbor.pid === undefined) throw new Error('neighbor started without a pid');
    trackGroupLeader({ pid: neighbor.pid });

    // Register all PID files BEFORE spawning the owner so any failure reaps every child.
    trackPidFile(join(root, 'leader.pid'));
    trackPidFile(join(root, 'target.pid'));
    trackPidFile(join(root, 'member.pid'));

    const owner = spawn(binary, [root], { stdio: ['ignore', 'pipe', 'pipe'] });
    trackProcess(owner.pid);
    if (owner.pid === undefined) throw new Error('compiled owner started without a pid');
    const ownerPid = owner.pid;
    let ownerExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let ownerOutput = '';
    const keep = (chunk: string) => {
      ownerOutput = (ownerOutput + chunk).slice(-4096);
    };
    owner.stdout.setEncoding('utf8').on('data', keep);
    owner.stderr.setEncoding('utf8').on('data', keep);
    owner.once('exit', (code, signal) => {
      ownerExit = { code, signal };
    });

    const readPid = (name: string) => async () => {
      let text: string;
      try {
        text = await readFile(join(root, name), 'utf8');
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
          if (ownerExit !== undefined)
            throw new Error(
              `Compiled owner exited code=${ownerExit.code} signal=${ownerExit.signal}: ${ownerOutput.trim() || 'no output'}`,
            );
          return undefined;
        }
        throw error;
      }
      const value = Number(text.trim());
      return Number.isSafeInteger(value) && value > 0 ? value : undefined;
    };

    const leader = await observe(
      readPid('leader.pid'),
      'compiled guard leader pid',
      15_000,
    );
    const target = await observe(
      readPid('target.pid'),
      'compiled target shell pid',
      15_000,
    );
    const member = await observe(
      readPid('member.pid'),
      'compiled grandchild sleep pid',
      15_000,
    );
    trackGroupLeader({ pid: leader });

    expect(leader).not.toBe(target);
    expect(target).not.toBe(member);
    expect(processAlive(leader)).toBe(true);
    expect(processAlive(target)).toBe(true);
    expect(processAlive(member)).toBe(true);

    process.kill(ownerPid, 'SIGKILL');
    await until(
      () =>
        !processAlive(ownerPid) &&
        !processAlive(leader) &&
        !processAlive(target) &&
        !processAlive(member),
      'compiled owner-loss group termination',
      15_000,
    );
    expect(processAlive(neighbor.pid)).toBe(true);
  }, 120_000);

  test('renamed compiled binary with space in filename supports ownerLoss and work-root', async () => {
    const built = await compileApp('original-binary', multiModeAppSource());
    const renamed = join(root, 'renamed app');
    await rename(built, renamed);

    const echoed = await runBinary(renamed, ['echo']);
    expect(echoed.exitCode).toBe(0);
    expect(decode(echoed.stdout).trim()).toBe('ok');

    const launched = await runBinary(renamed, ['work-launch']);
    expect(launched.exitCode).toBe(0);
    const payload = JSON.parse(decode(launched.stdout).trim());
    const [pid, originText] = String(payload.stdout).split('\n');
    const origin = WorkOriginSchema.parse(JSON.parse(originText ?? ''));
    expect(Number(pid)).toBe(payload.root.pid);
    expect(origin).toEqual(payload.origin);
  }, 120_000);

  test('compiled binary carries BUN_BE_BUN=1 cleanly across ownerLoss and workCommand process-root', async () => {
    const binary = await compileApp('bebun-app', multiModeAppSource());

    const guarded = await runBinary(binary, ['bun-be-bun-guard']);
    expect(guarded.exitCode).toBe(0);
    expect(JSON.parse(decode(guarded.stdout).trim())).toEqual({
      bunBeBun: '1',
      carrier: null,
    });

    const guardedNested = await runBinary(binary, ['bun-be-bun-guard', 'caller-token']);
    expect(guardedNested.exitCode).toBe(0);
    expect(JSON.parse(decode(guardedNested.stdout).trim())).toEqual({
      bunBeBun: '1',
      carrier: 'caller-token',
    });

    const workRun = await runBinary(binary, ['work-bun-be-bun']);
    expect(workRun.exitCode).toBe(0);
    const workData = JSON.parse(decode(workRun.stdout).trim());
    expect(workData.exitCode).toBe(0);
    expect(workData.placed.args[0]).toBe(WORK_ROOT_FLAG);
    expect(workData.placed.args).toContain(RESTORE_BUN_BE_BUN_FLAG);
    expect(workData.placed.env.BUN_BE_BUN).toBeUndefined();
    const inner = JSON.parse(workData.stdout);
    expect(inner.bunBeBun).toBe('1');
    expect(inner.carrier).toBeNull();
    const origin = WorkOriginSchema.parse(JSON.parse(inner.origin));
    expect(origin.boundary).toMatchObject({
      kind: 'process-root',
      root: { pid: inner.pid },
    });

    const workNested = await runBinary(binary, ['work-bun-be-bun', 'nested-token']);
    expect(workNested.exitCode).toBe(0);
    const nestedInner = JSON.parse(JSON.parse(decode(workNested.stdout).trim()).stdout);
    expect(nestedInner.bunBeBun).toBe('1');
    expect(nestedInner.carrier).toBe('nested-token');

    const inherited = await runBinary(binary, ['bun-be-bun-inherit']);
    expect(inherited.exitCode).toBe(0);
    expect(JSON.parse(decode(inherited.stdout).trim())).toEqual({
      bunBeBun: '1',
      carrier: null,
    });

    const streamed = await runBinary(binary, ['bun-be-bun-stream']);
    expect(streamed.exitCode).toBe(0);
    expect(JSON.parse(decode(streamed.stdout).trim())).toEqual({
      bunBeBun: '1',
      carrier: null,
    });

    const ambientGuard = await runBinary(binary, ['ambient-guard-bun-be-bun']);
    expect(ambientGuard.exitCode).toBe(0);
    expect(JSON.parse(decode(ambientGuard.stdout).trim())).toEqual({
      bunBeBun: '1',
      carrier: 'ambient-guard-val',
      marker: 'guard-present',
    });

    const ambientWork = await runBinary(binary, ['work-launch-ambient-bun-be-bun']);
    expect(ambientWork.exitCode).toBe(0);
    const ambientWorkPayload = JSON.parse(decode(ambientWork.stdout).trim());
    expect(ambientWorkPayload.exitCode).toBe(0);
    const ambientWorkInner = JSON.parse(ambientWorkPayload.stdout);
    expect(ambientWorkInner.pid).toBe(ambientWorkPayload.root.pid);
    expect(ambientWorkInner.bunBeBun).toBe('1');
    expect(ambientWorkInner.carrier).toBe('caller-val');
    expect(ambientWorkInner.marker).toBe('work-present');
    expect(WorkOriginSchema.parse(JSON.parse(ambientWorkInner.origin))).toEqual(
      ambientWorkPayload.origin,
    );
  }, 120_000);

  test('bun build --compile --bytecode supports ownerLoss, BUN_BE_BUN, and process-root workCommand', async () => {
    const binary = await compileApp('bytecode-app', multiModeAppSource(), {
      bytecode: true,
    });

    const echoed = await runBinary(binary, ['echo']);
    expect(echoed.exitCode).toBe(0);
    expect(decode(echoed.stdout).trim()).toBe('ok');

    const guardedBeBun = await runBinary(binary, ['bun-be-bun-guard']);
    expect(guardedBeBun.exitCode).toBe(0);
    expect(JSON.parse(decode(guardedBeBun.stdout).trim())).toEqual({
      bunBeBun: '1',
      carrier: null,
    });

    const placedRes = await runBinary(binary, ['work-place']);
    expect(placedRes.exitCode).toBe(0);
    const placed = JSON.parse(decode(placedRes.stdout).trim());
    expect(placed.executable).toBe(binary);
    expect(placed.args[0]).toBe(WORK_ROOT_FLAG);

    const ranPlaced = await runBinary(placed.executable, placed.args, placed.env);
    expect(ranPlaced.exitCode).toBe(0);
    const [pid, originText] = decode(ranPlaced.stdout).split('\n');
    const origin = WorkOriginSchema.parse(JSON.parse(originText ?? ''));
    expect(origin.boundary).toMatchObject({
      kind: 'process-root',
      root: { pid: Number(pid) },
    });
  }, 120_000);

  test('compiled workCommand and launchWork process-root succeed with bootstrap and route to dispatcher without it', async () => {
    const withBootstrap = await compileApp('work-with-bootstrap', multiModeAppSource());

    const placedRes = await runBinary(withBootstrap, ['work-place']);
    expect(placedRes.exitCode).toBe(0);
    const placed = JSON.parse(decode(placedRes.stdout).trim());
    expect(placed.executable).toBe(withBootstrap);
    expect(placed.args[0]).toBe(WORK_ROOT_FLAG);

    const rooted = await runBinary(placed.executable, placed.args, placed.env);
    expect(rooted.exitCode).toBe(0);
    const [pid, originText] = decode(rooted.stdout).split('\n');
    const origin = WorkOriginSchema.parse(JSON.parse(originText ?? ''));
    expect(origin.boundary).toMatchObject({
      kind: 'process-root',
      root: { pid: Number(pid) },
    });

    const launched = await runBinary(withBootstrap, ['work-launch']);
    expect(launched.exitCode).toBe(0);
    const launchData = JSON.parse(decode(launched.stdout).trim());
    const [launchPid, launchOriginText] = String(launchData.stdout).split('\n');
    expect(Number(launchPid)).toBe(launchData.root.pid);
    expect(WorkOriginSchema.parse(JSON.parse(launchOriginText ?? ''))).toEqual(
      launchData.origin,
    );

    const withoutBootstrap = await compileApp(
      'work-without-bootstrap',
      `
async function main() {
  if (process.argv[2] !== 'place') {
    console.error('unknown application command');
    process.exitCode = 64;
    return;
  }
  const { workCommand } = await import(${JSON.stringify(join(SRC, 'service-host/work.ts'))});
  const placed = await workCommand({
    owner: { launcher: 'stitchkit-test', id: 'no-bs-' + process.pid, label: 'No bootstrap', project: null, agent: null, parent: null },
    placement: { kind: 'process-root' },
    executable: '/bin/echo',
    args: ['should-not-run'],
    env: { PATH: '/usr/bin:/bin' },
  });
  console.log(JSON.stringify(placed));
}
await main();
`,
    );
    const unbootstrappedPlacedRes = await runBinary(withoutBootstrap, ['place']);
    expect(unbootstrappedPlacedRes.exitCode).toBe(0);
    const unbootstrappedPlaced = JSON.parse(
      decode(unbootstrappedPlacedRes.stdout).trim(),
    );
    expect(unbootstrappedPlaced.args[0]).toBe(WORK_ROOT_FLAG);

    const unrooted = await runBinary(
      unbootstrappedPlaced.executable,
      unbootstrappedPlaced.args,
      unbootstrappedPlaced.env,
    );
    expect(unrooted.exitCode).toBe(64);
    expect(decode(unrooted.stderr)).toBe('unknown application command\n');
    expect(decode(unrooted.stdout)).toBe('');
  }, 120_000);
});
