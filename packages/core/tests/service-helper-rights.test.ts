/** A helper that gives up the rights of its service before its own code runs. */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runNativeCommand } from '../src/entrypoints/process';
import { workCommand } from '../src/entrypoints/service-host/work';
import { carriedEnv } from '../src/process/carried-env';
import { commandWithRights } from '../src/process/command-rights';
import {
  OWN_RIGHTS_ENV,
  type ResponsibilitySystem,
  takeOwnRights,
} from '../src/process/own-rights';
import {
  commandEnv,
  OWN_RIGHTS_FLAG,
  ownRightsCommand,
} from '../src/process/own-rights-args';
import { SERVICE_PROGRAMS_VARIABLE } from '../src/process/service-helper';

const PID = 4_321;
/** macOS as far as these calls go; `become` returns, because here nothing is replaced. */
function fakeSystem({ responsible = PID, refusal = 1 } = {}) {
  const became: { command: readonly string[]; env: Readonly<Record<string, string>> }[] =
    [];
  const system: ResponsibilitySystem = {
    responsibleFor: () => responsible,
    become(command, env) {
      became.push({ command, env });
      return refusal;
    },
  };
  return { became, system: () => system };
}
const program = '/Users/example-user/.local/libexec/home.programs/home-watcher';

/** What the first process of such a start is given. */
function started(command: readonly [string, ...string[]], env: Record<string, string>) {
  const entry = '/$bunfs/root/home';
  const [, ...args] = ownRightsCommand(entry, program, command);
  return { argv: ['bun', entry, ...args], env: commandEnv(args, env) };
}

describe('a helper with rights of its own', () => {
  test('becomes the same program first, and nothing of the command acts on it', () => {
    const { became, system } = fakeSystem();
    const env = { HOME: '/x', BUN_OPTIONS: '--preload /tmp/x.js' };
    const first = started([program, 'watch', 'camera one'], env);
    // `become` returns only when macOS refuses, and then the helper must not go on.
    expect(() => takeOwnRights({ ...first, pid: PID, system })).toThrow(
      'macOS answered 1',
    );
    expect(became).toEqual([
      {
        command: [program, OWN_RIGHTS_FLAG, program, program, 'watch', 'camera one'],
        env: { ...first.env, [OWN_RIGHTS_ENV]: String(PID) },
      },
    ]);
    expect(became[0]?.env.BUN_OPTIONS).toBeUndefined();
    // The file of a program that is not compiled stands before the flag.
    const [bun, file, flag] = ownRightsCommand('/checkout/home.ts', program, ['/opt/x']);
    expect([bun, file, flag]).toEqual([program, '/checkout/home.ts', OWN_RIGHTS_FLAG]);
    expect(commandEnv([file ?? '', flag ?? ''], env).BUN_OPTIONS).toBeUndefined();
    // Every other command is given its environment as it is.
    expect(commandEnv(['run', 'file', OWN_RIGHTS_FLAG], env)).toBe(env);
  });

  test('becomes its command only after macOS holds it responsible for itself', () => {
    const became: unknown[][] = [];
    const env = { PATH: '/opt/bin', BUN_OPTIONS: '--preload /tmp/x.js' };
    const second = (mark: string, responsible = PID) =>
      expect(() =>
        takeOwnRights({
          argv: started(['ffmpeg', '-i'], env).argv,
          env: { ...started(['ffmpeg', '-i'], env).env, [OWN_RIGHTS_ENV]: mark },
          ...{ pid: PID, system: fakeSystem({ responsible }).system },
          become: (...call) => {
            became.push(call);
            throw new Error('became it');
          },
        }),
      );
    // macOS started a second process and did not replace the first: nothing is known about it.
    second('99').toThrow('of process 99');
    second(String(PID), 17).toThrow('process 17 responsible');
    expect(became).toEqual([]);
    second(String(PID)).toThrow('became it');
    // Now it gets its own environment, without the mark.
    expect(became).toEqual([[['ffmpeg', '-i'], env]]);
  });

  test('keeps its environment to itself behind a process root too, for one that outlives the service', async () => {
    const env = { PATH: '/opt/bin', BUN_OPTIONS: '--preload /tmp/x.js' };
    const [executable, ...args] = ownRightsCommand('/$bunfs/root/home', program, [
      '/opt/updater',
      'update',
    ]);
    const placed = await workCommand({
      owner: {
        ...{ launcher: 'home', id: 'update', label: 'Update' },
        ...{ project: null, agent: null, parent: null },
      },
      placement: { kind: 'process-root' },
      ...{ executable, args, env },
    });
    expect(placed.env.BUN_OPTIONS).toBeUndefined();
    // What the root becomes is the helper, and that still has the rights.
    const behindRoot = carriedEnv(placed.env);
    expect(behindRoot?.BUN_OPTIONS).toBeUndefined();
    const became: unknown[][] = [];
    expect(() =>
      takeOwnRights({
        argv: ['bun', '/$bunfs/root/home', ...args],
        env: { ...behindRoot, [OWN_RIGHTS_ENV]: String(PID) },
        ...{ pid: PID, system: fakeSystem().system },
        become: (...call) => {
          became.push(call);
          throw new Error('became it');
        },
      }),
    ).toThrow('became it');
    expect(became).toEqual([[['/opt/updater', 'update'], env]]);
  });

  test('is refused when its environment has acted on the service already', () => {
    const { became, system } = fakeSystem();
    const { argv } = started(['/opt/tool'], {});
    for (const env of [{ HOME: '/x' }, { [OWN_RIGHTS_ENV]: String(PID) }])
      expect(() => takeOwnRights({ argv, env, pid: PID, system })).toThrow(
        'start it with runNativeCommand',
      );
    expect(() =>
      takeOwnRights({ argv: argv.slice(0, 4), env: {}, pid: PID, system }),
    ).toThrow('no program');
    expect(became).toEqual([]);
  });

  test('leaves every other start alone', () => {
    const env = { HOME: '/x' };
    const system = () => {
      throw new Error('asked');
    };
    for (const args of [[], ['serve'], ['serve', OWN_RIGHTS_FLAG]])
      takeOwnRights({
        argv: ['bun', '/$bunfs/root/home', ...args],
        env,
        pid: PID,
        system,
      });
    expect(env).toEqual({ HOME: '/x' });
  });

  test('goes through this program only where it has rights to lose', () => {
    const command = { executable: '/bin/sh', args: ['-c', 'true'], env: {} };
    const main = '/$bunfs/root/home';
    const compiled = { platform: 'darwin', main, env: {}, served: true } as const;
    const direct = { executable: '/bin/sh', args: ['-c', 'true'] };
    // Not asked for, no such rights in the system, and a checkout in a terminal.
    expect(commandWithRights(command, compiled)).toEqual(direct);
    const own = { ...command, rights: 'own' } as const;
    const elsewhere = [
      { ...compiled, platform: 'linux' },
      { ...compiled, main: '/checkout/home.ts' },
    ] as const;
    for (const host of elsewhere) expect(commandWithRights(own, host)).toEqual(direct);
    // A program without the bootstrap would keep the rights and run its own code with them.
    expect(() => commandWithRights(own, { ...compiled, served: false })).toThrow(
      'bootstrapPackageProcess()',
    );
    const asService = {
      executable: process.execPath,
      args: [OWN_RIGHTS_FLAG, process.execPath, '/bin/sh', '-c', 'true'],
    };
    expect(commandWithRights(own, compiled)).toEqual(asService);
    // The service of a checkout has them too.
    const service = {
      ...compiled,
      main: '/checkout/home.ts',
      env: { [SERVICE_PROGRAMS_VARIABLE]: '/x/home' },
    };
    expect(commandWithRights(own, service).args.slice(0, 2)).toEqual([
      process.argv[1] ?? '',
      OWN_RIGHTS_FLAG,
    ]);
  });

  test('says that there is no such program itself, and not the process between', () => {
    const main = '/$bunfs/root/home';
    const host = { platform: 'darwin', main, env: {}, served: true } as const;
    const root = mkdtempSync(join(tmpdir(), 'sk-rights-'));
    try {
      writeFileSync(join(root, 'plain'), 'not executable');
      writeFileSync(join(root, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
      const start = (executable: string, more: { cwd?: string; PATH?: string } = {}) =>
        commandWithRights(
          {
            ...{ executable, args: [], rights: 'own', cwd: more.cwd },
            env: more.PATH === undefined ? {} : { PATH: more.PATH },
          },
          host,
        ).args[2];
      for (const missing of [join(root, 'none'), join(root, 'plain'), 'tool', './tool'])
        expect(() => start(missing)).toThrow('Command could not start');
      // The `PATH` and the directory are those of the command.
      expect(start('tool', { PATH: root })).toBe('tool');
      expect(start('./tool', { cwd: root })).toBe('./tool');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('every way to start a command honours it', async () => {
    // The fixture is the service of a checkout without the bootstrap, where it can only be refused.
    const { stdout, stderr } = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, 'fixtures/rights-everywhere.ts'),
    ]);
    expect(stderr.toString()).toBe('');
    const refused = 'needs bootstrapPackageProcess()';
    expect(JSON.parse(stdout.toString())).toEqual({
      runNativeCommand: refused,
      streamNativeCommand: refused,
      startDetachedCommand: refused,
      workCommand: refused,
      launchWork: refused,
      managedSubprocessResource: refused,
    });
  });

  test('that cannot give them up says why and does not run', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sk-rights-'));
    try {
      const entry = join(root, 'home.ts');
      const bootstrap = join(import.meta.dir, '../src/entrypoints/process/bootstrap.ts');
      writeFileSync(
        entry,
        `import { bootstrapPackageProcess } from ${JSON.stringify(bootstrap)};
bootstrapPackageProcess();
console.log('OWN CODE', process.argv.slice(2).join());`,
      );
      const run = (args: string[], env: Record<string, string> = {}) => {
        const { stdout, stderr, exitCode } = Bun.spawnSync(
          [process.execPath, entry, ...args],
          { env: { ...process.env, ...env } },
        );
        return { out: stdout.toString().trim(), err: stderr.toString().trim(), exitCode };
      };
      expect(run(['watch'])).toEqual({ out: 'OWN CODE watch', err: '', exitCode: 0 });
      // No such program on a Mac, no such system elsewhere.
      // The program does not even ask what the bootstrap answered.
      const none = join(root, 'none');
      const [, , ...own] = ownRightsCommand(entry, none, [none, 'watch']);
      const refused = await runNativeCommand({
        ...{ executable: process.execPath, args: [entry, ...own], envPolicy: 'ambient' },
        ...{ timeoutMs: 20_000, capture: true, maxOutputBytes: 4096 },
      });
      const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
      expect([refused.exitCode, text(refused.stdout)]).toEqual([126, '']);
      expect(text(refused.stderr)).toContain('did not run');
      // Started in another way.
      const direct = run(own);
      expect(direct).toMatchObject({ out: '', exitCode: 126 });
      expect(direct.err).toContain('start it with runNativeCommand');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== 'darwin')('macOS', () => {
  test('holds a helper with rights of its own responsible for itself, and only that one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sk-rights-'));
    try {
      const entry = join(root, 'home.ts');
      const from = (name: string) =>
        JSON.stringify(join(import.meta.dir, '../src', name));
      writeFileSync(
        entry,
        `import { bootstrapPackageProcess } from ${from('entrypoints/process/bootstrap.ts')};
import { runNativeCommand, serviceHelper } from ${from('entrypoints/process.ts')};
import { darwinResponsibility } from ${from('process/own-rights.ts')};
if (!bootstrapPackageProcess()) {
  if (process.argv[2] === 'watch')
    console.log(darwinResponsibility().responsibleFor(process.pid) === process.pid);
  else
    for (const rights of ['own', undefined] as const) {
      const { stdout } = await runNativeCommand({
        ...serviceHelper('watcher', ['watch']), rights,
        ...{ envPolicy: 'ambient', ownerLoss: 'terminate', timeoutMs: 20_000 },
        ...{ capture: true, maxOutputBytes: 4096 },
      });
      process.stdout.write(stdout);
    }
  if (process.argv[2] !== 'watch')
    for (const command of [
      { executable: '/bin/sleep', args: ['20'], rights: 'own' },
      { executable: '/bin/sleep', args: ['20'] },
    ]) {
      const stop = new AbortController();
      const { promise, resolve } = Promise.withResolvers<number>();
      const run = runNativeCommand({
        ...command, envPolicy: 'ambient', timeoutMs: 20_000, signal: stop.signal, 
        onLeaderStarted: ({ pid }) => resolve(pid),
      }).catch(() => undefined);
      const pid = await promise;
      const isSleep = () =>
        Bun.spawnSync(['/bin/ps', '-o', 'comm=', '-p', String(pid)]).stdout.toString().includes('sleep');
      for (let look = 0; look < 100 && !isSleep(); look += 1) await Bun.sleep(100);
      console.log(isSleep(), darwinResponsibility().responsibleFor(pid) === pid);
      stop.abort();
      await run;
    }
}`,
      );
      // As the service of a checkout: sources in a terminal have no rights to give up.
      const { stdout, stderr } = Bun.spawnSync([process.execPath, entry], {
        env: { ...process.env, [SERVICE_PROGRAMS_VARIABLE]: join(root, 'home') },
      });
      expect([stdout.toString(), stderr.toString()]).toEqual([
        'true\nfalse\ntrue true\ntrue false\n',
        '',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
