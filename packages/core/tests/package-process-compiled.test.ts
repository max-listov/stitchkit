import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  copyFile,
  link,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createNativePackaging } from '../src/entrypoints/files/packaging';
import { runNativeCommand } from '../src/entrypoints/process';
import { WORK_ORIGIN_ENV, WorkOriginSchema } from '../src/entrypoints/service-host/work';
import { nativePlugin } from '../src/files/native-packaging-plugin';
import { carriedEnv, carryEnv, requireCarriedEnv } from '../src/process/carried-env';
import {
  OWNER_LOSS_GUARD_FLAG,
  ownerLossGuardCommand,
  parseOwnerLossGuardArgs,
  prepareOwnerLossGuardLaunch,
} from '../src/process/owner-loss-protocol';
import {
  isBunVirtualEntry,
  isPackageSelfInvocation,
  packageSelfCommand,
  packageSelfEntry,
} from '../src/process/package-entry';
import { parseWorkRootArgs, WORK_ROOT_FLAG } from '../src/process/work-root';
import { withIsolatedBuildCwd } from './support/isolated-build-cwd';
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

  test('the environment of a command reaches it whole and does not act on what stands before it', () => {
    const command = {
      ...{ PATH: '/opt/bin', BUN_OPTIONS: '--preload /tmp/x.js', BUN_BE_BUN: '1' },
      ...{ NODE_OPTIONS: '-r /tmp/x.js', LD_PRELOAD: '/tmp/x.so', EMPTY: '' },
    };
    const virtual = '/$bunfs/root/app';
    const carrying = carryEnv(virtual, command);
    for (const name of ['BUN_OPTIONS', 'BUN_BE_BUN', 'NODE_OPTIONS', 'LD_PRELOAD'])
      expect([name, carrying[name]]).toEqual([name, undefined]);
    // The process of the package has its own PATH and not the one of the command.
    expect(carrying.PATH).toBe(process.env.PATH);
    expect(carriedEnv(carrying)).toEqual(command);
    // Neither a variable that only this process has nor its own mark is added to the command.
    expect(carriedEnv(carryEnv(virtual, {}))).toEqual({});
    expect(carriedEnv(carryEnv(virtual, { A: undefined }))).toEqual({});
    // A guard in front of a helper: each takes one layer off.
    expect(carriedEnv(requireCarriedEnv(carryEnv(virtual, carrying)))).toEqual(command);
    // What a terminal adds on the way belongs to the command, and what it was given wins.
    expect(carriedEnv({ ...carrying, TERM: 'xterm', PATH: '/other' })).toEqual({
      ...command,
      TERM: 'xterm',
    });
    expect(carriedEnv(command)).toBeUndefined();
    expect(() => requireCarriedEnv(command)).toThrow('environment of the command');
  });

  test('only a file of a compiled program that runs as Bun is started as Bun', () => {
    const file = carryEnv('/opt/app/guard.js', { BUN_BE_BUN: 'asked' }, '1');
    expect(file.BUN_BE_BUN).toBe('1');
    expect(carriedEnv(file)).toEqual({ BUN_BE_BUN: 'asked' });
    expect(carriedEnv(carryEnv('/opt/app/guard.js', {}, '1'))).toEqual({});
    for (const entry of ['/$bunfs/root/app', undefined])
      expect(carryEnv(entry, {}, '1').BUN_BE_BUN).toBeUndefined();
  });

  test('the environment of this process is carried when the command has none of its own', () => {
    const saved = process.env.STITCHKIT_CARRIED_PROBE;
    try {
      process.env.STITCHKIT_CARRIED_PROBE = 'ambient';
      const launch = (env: NodeJS.ProcessEnv | undefined) =>
        prepareOwnerLossGuardLaunch(
          { entry: '/$bunfs/root/app', signalTarget: 'group' },
          '/bin/echo',
          ['ok'],
          env,
        );
      expect(carriedEnv(launch(undefined).env)?.STITCHKIT_CARRIED_PROBE).toBe('ambient');
      expect(launch(undefined).env.STITCHKIT_CARRIED_PROBE).toBeUndefined();
      expect(carriedEnv(launch({ A: 'b' }).env)).toEqual({ A: 'b' });
      expect(launch({}).command).toEqual([
        process.execPath,
        ...[OWNER_LOSS_GUARD_FLAG, 'group', '/bin/echo', 'ok'],
      ]);
    } finally {
      if (saved === undefined) delete process.env.STITCHKIT_CARRIED_PROBE;
      else process.env.STITCHKIT_CARRIED_PROBE = saved;
    }
  });

  test('parsers read the options of the guard and of a work root', () => {
    expect(
      parseOwnerLossGuardArgs(['group', '--stitchkit-cwd-fd', '4', '/bin/echo', 'ok']),
    ).toEqual({
      ...{ signalTarget: 'group', cwdDescriptor: 4 },
      ...{ executable: '/bin/echo', args: ['ok'] },
    });
    // The arguments of the command are not options of the guard.
    expect(
      parseOwnerLossGuardArgs(['leader', '/bin/echo', '--stitchkit-cwd-fd', '9']),
    ).toEqual({
      ...{ signalTarget: 'leader', cwdDescriptor: undefined },
      ...{ executable: '/bin/echo', args: ['--stitchkit-cwd-fd', '9'] },
    });
    expect(() =>
      parseOwnerLossGuardArgs(['group', '--stitchkit-cwd-fd', '9', '/bin/echo']),
    ).toThrow('Invalid command directory descriptor');
    expect(
      parseWorkRootArgs([WORK_ORIGIN_ENV, '{"v":1}', '--', '/bin/echo', 'hi']),
    ).toEqual({
      ...{ variable: WORK_ORIGIN_ENV, origin: '{"v":1}' },
      ...{ executable: '/bin/echo', args: ['hi'] },
    });
    for (const args of [
      [WORK_ORIGIN_ENV, '{"v":1}', '--unknown', '--', '/bin/echo'],
      [WORK_ORIGIN_ENV, '{"v":1}', '/bin/echo'],
      [WORK_ORIGIN_ENV, '{"v":1}', '--'],
      [WORK_ORIGIN_ENV],
    ])
      expect(() => parseWorkRootArgs(args)).toThrow('received an invalid invocation');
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
      // compiles-in: withIsolatedBuildCwd runs the build in a folder of its own and removes it.
      const built = await withIsolatedBuildCwd(entry, () =>
        Bun.build({
          entrypoints: [entry],
          target: 'bun',
          plugins: darwinEmbeddedPlugins(),
          compile: { outfile },
          ...(options?.bytecode ? { bytecode: true } : {}),
        }),
      );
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
      // Bun keeps its unfinished program where it runs.
      cwd: root,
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

  test('a service, its helper and its guard run one file under three names', async () => {
    const source = `
import { basename } from 'node:path';
import { bootstrapPackageProcess } from ${JSON.stringify(join(SRC, 'process/bootstrap.ts'))};
import { runNativeCommand, serviceHelper } from ${JSON.stringify(join(SRC, 'process.ts'))};
const nameOf = (pid: number) =>
  basename(Bun.spawnSync(['/bin/ps', '-o', 'comm=', '-p', String(pid)]).stdout.toString().trim());
if (!bootstrapPackageProcess()) {
  if (process.argv[2] === 'watch')
    console.log(JSON.stringify({ self: nameOf(process.pid), above: nameOf(process.ppid), args: process.argv.slice(3) }));
  else {
    const { stdout } = await runNativeCommand({
      ...serviceHelper('watcher', ['watch', 'camera one']),
      envPolicy: 'ambient',
      ownerLoss: 'terminate',
      timeoutMs: 20_000,
      capture: true,
      maxOutputBytes: 4096,
    });
    console.log(JSON.stringify({ service: nameOf(process.pid), ...JSON.parse(new TextDecoder().decode(stdout)) }));
  }
}`;
    const program = await compileApp('program', source);
    const programs = join(root, 'home');
    for (const role of ['service', 'watcher', 'guard'])
      await link(program, `${programs}-${role}`);
    const seen = async (
      binary: string,
      env: Record<string, string> = {},
      args = ['serve'],
    ) =>
      JSON.parse(
        decode((await runBinary(binary, args, { PATH: '/usr/bin:/bin', ...env })).stdout),
      );
    const env = { STITCHKIT_SERVICE_PROGRAMS: programs };
    const args = ['camera one'];
    expect(await seen(`${programs}-service`, env)).toEqual({
      ...{ service: 'home-service', self: 'home-watcher', above: 'home-guard', args },
    });
    const own = { service: 'program', self: 'program', above: 'program', args };
    expect(await seen(program)).toEqual(own);
    // Another program inherits the variable from the service and must not start the service's files.
    await rm(`${programs}-watcher`);
    await rm(`${programs}-guard`);
    await copyFile(program, `${programs}-watcher`);
    await copyFile(program, `${programs}-guard`);
    expect(await seen(program, env)).toEqual(own);
    // In a checkout the same line starts the entry with the Bun that runs it.
    const checkout = await seen(process.execPath, {}, [
      join(root, 'program.ts'),
      'serve',
    ]);
    expect(checkout.args).toEqual(args);
    expect(checkout.self).toBe(checkout.service);
  }, 60_000);

  test('a file run by a compiled program as Bun guards its commands, and they do not get the mode', async () => {
    const host = await compileApp('host', "console.log('the host itself');");
    const file = join(root, 'file.ts');
    await writeFile(
      file,
      `
import { bootstrapPackageProcess } from ${JSON.stringify(join(SRC, 'process/bootstrap.ts'))};
import { runNativeCommand } from ${JSON.stringify(join(SRC, 'process.ts'))};
import { workCommand } from ${JSON.stringify(join(SRC, 'service-host/work.ts'))};
if (!bootstrapPackageProcess()) {
  const [mode, asked] = process.argv.slice(2);
  // What an application does so that its own children do not become Bun.
  if (mode === 'dropped') delete process.env.BUN_BE_BUN;
  const env = { PATH: '/usr/bin:/bin', ...(asked && { BUN_BE_BUN: asked }) };
  const shell = { executable: '/bin/sh', args: ['-c', 'printf "[%s][%s]" "$BUN_BE_BUN" "$__STITCHKIT_CARRIES"'] };
  if (mode === 'root') {
    const owner = { launcher: 'stitchkit-test', id: 'as-bun', label: 'As Bun', project: null, agent: null, parent: null };
    const placed = await workCommand({ owner, placement: { kind: 'process-root' }, ...shell, env });
    process.stdout.write(Bun.spawnSync([placed.executable, ...placed.args], { env: placed.env }).stdout);
  } else {
    const { stdout } = await runNativeCommand({
      ...shell,
      env,
      ownerLoss: 'terminate',
      timeoutMs: 15_000,
      capture: true,
      maxOutputBytes: 4096,
    });
    process.stdout.write(stdout);
  }
}`,
    );
    const asBun = { PATH: '/usr/bin:/bin', BUN_BE_BUN: '1' };
    const seen = async (...args: string[]) =>
      decode((await runBinary(host, [file, ...args], asBun)).stdout);
    expect(decode((await runBinary(host, [file])).stdout)).toBe('the host itself\n');
    for (const mode of ['guard', 'dropped', 'root']) {
      expect([mode, await seen(mode)]).toEqual([mode, '[][]']);
      expect([mode, await seen(mode, '1')]).toEqual([mode, '[1][]']);
      expect([mode, await seen(mode, 'other')]).toEqual([mode, '[other][]']);
    }
  }, 60_000);

  test('the variables of a command load nothing into the guard, a work root or the program itself', async () => {
    const preload = join(root, 'preload.cjs');
    const log = join(root, 'preload.log');
    await writeFile(
      preload,
      `require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(1, 3).join(' ') + '\\n');`,
    );
    const host = await compileApp(
      'variables',
      `
import { bootstrapPackageProcess } from ${JSON.stringify(join(SRC, 'process/bootstrap.ts'))};
import { runNativeCommand } from ${JSON.stringify(join(SRC, 'process.ts'))};
import { launchWork } from ${JSON.stringify(join(SRC, 'service-host/work.ts'))};
if (!bootstrapPackageProcess()) {
  const [mode, script] = process.argv.slice(2);
  const command = {
    executable: '/bin/sh', args: ['-c', script],
    env: { PATH: '/usr/bin:/bin', BUN_OPTIONS: '--preload ${preload}', NODE_OPTIONS: '-r ${preload}' },
    timeoutMs: 15_000, capture: true, maxOutputBytes: 4096,
  } as const;
  const owner = { launcher: 'stitchkit-test', id: 'variables', label: 'Variables', project: null, agent: null, parent: null };
  const { stdout, exitCode, signal } =
    mode === 'plain' ? await runNativeCommand(command)
    : mode === 'guard' ? await runNativeCommand({ ...command, ownerLoss: 'terminate' })
    : await (await launchWork({ owner, placement: { kind: 'process-root' }, command })).result;
  console.log(JSON.stringify([new TextDecoder().decode(stdout), exitCode, signal]));
}`,
    );
    const run = async (mode: string, script: string) =>
      JSON.parse(decode((await runBinary(host, [mode, script])).stdout));
    for (const mode of ['plain', 'guard', 'root']) {
      // The command still gets them, and a pipe that nobody reads ends it.
      expect([mode, await run(mode, 'printf %s "$BUN_OPTIONS"')]).toEqual([
        mode,
        [`--preload ${preload}`, 0, null],
      ]);
      expect([mode, await run(mode, 'kill -PIPE $$; echo survived')]).toEqual([
        mode,
        ['', null, 'SIGPIPE'],
      ]);
    }
    expect(existsSync(log)).toBe(false);
    // The control: the same variable loads the file into this program when it is started with it.
    await runBinary(host, ['plain', 'true'], { BUN_OPTIONS: `--preload ${preload}` });
    expect(await readFile(log, 'utf8')).toContain('plain');
  }, 60_000);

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
        'console.log(JSON.stringify({ bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_CARRIES ?? null }))',
      ],
      env: {
        PATH: '/usr/bin:/bin',
        BUN_BE_BUN: '1',
        ...(previousCarrier !== undefined ? { __STITCHKIT_CARRIES: previousCarrier } : {}),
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
        'console.log(JSON.stringify({ pid: process.pid, bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_CARRIES ?? null, origin: process.env.STITCHKIT_WORK_ORIGIN ?? null }))',
      ],
      env: {
        PATH: '/usr/bin:/bin',
        BUN_BE_BUN: '1',
        ...(previousCarrier !== undefined ? { __STITCHKIT_CARRIES: previousCarrier } : {}),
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
        'console.log(JSON.stringify({ bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_CARRIES ?? null }))',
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
        'console.log(JSON.stringify({ bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_CARRIES ?? null }))',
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
    process.env.__STITCHKIT_CARRIES = 'ambient-guard-val';
    process.env.STITCHKIT_AMBIENT_MARKER = 'guard-present';
    const res = await runNativeCommand({
      executable: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_CARRIES ?? null, marker: process.env.STITCHKIT_AMBIENT_MARKER ?? null }))',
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
    process.env.__STITCHKIT_CARRIES = 'caller-val';
    process.env.STITCHKIT_AMBIENT_MARKER = 'work-present';
    const launch = await launchWork({
      owner: makeOwner('ambient-bebun'),
      placement: { kind: 'process-root' },
      command: {
        executable: process.execPath,
        args: [
          '-e',
          'console.log(JSON.stringify({ pid: process.pid, bunBeBun: process.env.BUN_BE_BUN ?? null, carrier: process.env.__STITCHKIT_CARRIES ?? null, marker: process.env.STITCHKIT_AMBIENT_MARKER ?? null, origin: process.env.STITCHKIT_WORK_ORIGIN ?? null }))',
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
