/** `createSystemdService` on a real systemd, and what it asks of one that is not there. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  buildBunProgram,
  createDefaultSystemdHostAdapter,
  createSystemdService,
  installProgram,
  type SystemdHostAdapter,
  type SystemdServiceOptions,
} from '../src/entrypoints/service-host';
import { probeWorkBoundary } from '../src/entrypoints/service-host/work';
import { sessionEnv } from '../src/service-host/host-adapter';
import { createFakeSystemdAdapter } from './support/fake-systemd-host';
import { refusalOf } from './support/refusal';
import { removeLeftTestServices, trackTestService } from './support/test-services';
import { until } from './support/until';

const managers = await Promise.all(
  (['user', 'system'] as const).map(async (manager) => {
    const placement = { kind: 'transient-scope', manager, slice: 'app.slice' } as const;
    return (await probeWorkBoundary(placement)).state === 'available' ? [manager] : [];
  }),
);
const [scope] = managers.flat();

const real = createDefaultSystemdHostAdapter();
// The test does not decide what this machine keeps running after a logout.
const adapter: SystemdHostAdapter = {
  ...real,
  runCommand: async (executable, args, options) =>
    executable.endsWith('loginctl')
      ? { exitCode: 1, stdout: '', stderr: 'not asked' }
      : real.runCommand(executable, args, options),
};

/**
 * A question starts `systemctl`, which takes most of a second on a busy machine. Only what never answers
 * is waited for to the end.
 */
const answerWithin = (word: string) =>
  word === 'mute' || word === 'ends' ? 4_000 : 20_000;

test('another home directory has no service, and none is installed there', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sk-home-'));
  try {
    const service = createSystemdService({
      ...{ name: `stitchkit-test-${process.pid}-elsewhere`, scope: 'user' },
      ...{ homeDirectory: home, program: { path: join(home, 'program') } },
      unit: { description: 'StitchKit test' },
      ready: async () => 'current',
    });
    expect(await service.status()).toMatchObject({
      ...{ installed: false, running: false, pid: null, startsAtBoot: false },
    });
    expect([await service.isCurrent(), await service.owns(process.pid)]).toEqual([
      false,
      false,
    ]);
    expect(await service.uninstall()).toBe(false);
    const foreign = { code: 'FOREIGN_HOME' };
    for (const call of [service.install, service.restart, service.stop])
      expect(await refusalOf(call())).toMatchObject(foreign);
    const { unitPath } = await service.status();
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(unitPath, '');
    expect(await refusalOf(service.status())).toMatchObject(foreign);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

describe.skipIf(scope === undefined)('a service on this machine', () => {
  beforeAll(() => scope && removeLeftTestServices(scope, adapter), 30_000);
  const removals: (() => Promise<unknown>)[] = [];
  afterAll(() => Promise.all(removals.map((remove) => remove())));

  /** A service of its own for each test: systemd takes seconds to call one stable. */
  function describeService(of: string) {
    // A folder may have such a name, and systemd reads it in two ways.
    const root = mkdtempSync(join(tmpdir(), 'sk-$HOME-systemd-'));
    const at = (file: string) => join(root, file);
    const name = `stitchkit-test-${process.pid}-${of}`;
    if (scope) trackTestService(name, scope);
    // Says which unit started it, and stays.
    writeFileSync(
      at('program'),
      '#!/bin/sh\n[ "$WORD" = ends ] && exit 3\necho "$WORD $$" > "$1"\nsleep 600 & wait\n',
      { mode: 0o755 },
    );
    const service = (word: string, options: Partial<SystemdServiceOptions> = {}) =>
      createSystemdService({
        ...{ name, scope, adapter },
        readyTimeoutMs: answerWithin(word),
        unit: { description: 'StitchKit test', environment: { WORD: word } },
        program: { path: at('program'), args: [at('said')] },
        async ready(_signal, { owns }) {
          const [answer, by] = said().split(' ');
          if (answer === 'mute') return new Promise(() => undefined);
          return answer === word && (await owns(Number(by))) ? 'current' : 'outdated';
        },
        ...options,
      });

    removals.push(async () => {
      // Every service here has this file in its command line.
      await service('one', { movedFrom: [at('said')] }).uninstall();
      rmSync(root, { recursive: true, force: true });
    });
    const said = () => readFileSync(at('said'), 'utf8').trim();
    return { service, said, at };
  }

  test.concurrent('that a killed run left is removed by the next one', async () => {
    // Each run has its own temporary directory, so this is one that `tmpdir()` does not name.
    const root = mkdtempSync('/tmp/sk-killed-run-');
    const { pid } = Bun.spawnSync(['true']);
    const name = `stitchkit-test-${pid}-left`;
    const path = join(root, 'program');
    writeFileSync(path, '#!/bin/sh\nsleep 600 & wait\n', { mode: 0o755 });
    const left = createSystemdService({
      ...{ name, scope, adapter, program: { path } },
      unit: { description: 'StitchKit test' },
      ready: async () => 'current',
    });
    try {
      expect(await left.install()).toMatchObject({ running: true });
      rmSync(root, { recursive: true });
      if (scope) await removeLeftTestServices(scope, adapter);
      expect(await left.status()).toMatchObject({ installed: false, running: false });
    } finally {
      await left.uninstall();
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);

  test.concurrent('is installed, updated only when something changed, stopped, started and removed', async () => {
    const { service } = describeService('whole');
    const one = service('one');
    expect(await one.status()).toMatchObject({ installed: false, running: false });
    expect(await refusalOf(one.restart())).toMatchObject({ code: 'NOT_INSTALLED' });
    const first = await one.install();
    expect(first).toMatchObject({
      ...{ action: 'installed', installed: true, running: true },
      ...{ lastExit: null, unfinished: false },
    });
    expect(await one.owns(first.pid ?? 0)).toBe(true);
    expect(await one.owns(process.pid)).toBe(false);
    expect(await one.install()).toMatchObject({ action: 'unchanged', pid: first.pid });

    const two = await service('two').install();
    expect(two.action).toBe('updated');
    expect(two.pid).not.toBe(first.pid);

    const stopped = { installed: true, running: false, pid: null, unfinished: false };
    expect(await service('two').stop()).toMatchObject(stopped);
    expect(await service('two').restart()).toMatchObject({ running: true });
    expect(await service('two').uninstall()).toBe(true);
    expect(await service('two').uninstall()).toBe(false);
    expect((await one.status()).installed).toBe(false);
  }, 40_000);

  test.concurrent.each([
    ['does not answer', 'mute'],
    ['does not stay', 'ends'],
  ])(
    'that %s leaves the one from before',
    async (_, word) => {
      const { service, said } = describeService(word);
      await service('one').install();
      const back = { code: 'NOT_READY', rolledBack: true };
      expect(await refusalOf(service(word).install())).toMatchObject({
        ...back,
        message: expect.stringContaining('The earlier service is in its place again.'),
      });
      // It answers already when the call fails.
      expect(said()).toStartWith('one ');
      expect((await service('one').install()).action).toBe('unchanged');
    },
    40_000,
  );

  test.concurrent('takes over the program it is told of, and one that is gone', async () => {
    const { service, at } = describeService('moved');
    await service('one').install();
    expect(await service('one').isCurrent()).toBe(true);
    expect(await service('two').isCurrent()).toBe(false);
    copyFileSync('/bin/sh', at('newer'));
    const newer = {
      program: { path: at('newer'), args: [at('program'), at('said')] },
    };
    expect(await refusalOf(service('two', newer).install())).toMatchObject({
      code: 'FOREIGN_OWNER',
    });
    const told = service('two', { ...newer, movedFrom: [at('program')] });
    expect(await told.install()).toMatchObject({ action: 'updated' });
    // The file is replaced at its path, and then removed.
    copyFileSync('/bin/sh', at('next'));
    renameSync(at('next'), at('newer'));
    expect(await told.isCurrent()).toBe(false);
    rmSync(at('newer'));
    expect(await service('one').install()).toMatchObject({ action: 'updated' });
  }, 40_000);

  test.concurrent('refuses the service of another program', async () => {
    const { service } = describeService('stranger');
    await service('one').install();
    const stranger = service('one', {
      program: { path: '/bin/sleep', args: ['600'] },
    });
    expect(await refusalOf(stranger.install())).toMatchObject({ code: 'FOREIGN_OWNER' });
  }, 40_000);

  test.concurrent('that comes back to a unit whose program returns later leaves that unit to systemd', async () => {
    const { service, said, at } = describeService('later');
    const unit = { description: 'StitchKit test', restartSec: 1 };
    // The service from before starts a script, and what installs the next one has replaced it.
    copyFileSync(at('program'), at('script'));
    const before = service('one', {
      unit: { ...unit, environment: { WORD: 'one' } },
      program: { path: '/bin/sh', args: [at('script'), at('said')] },
    });
    const { unitPath } = await before.install();
    const standing = readFileSync(unitPath, 'utf8');
    writeFileSync(at('script'), 'exit 3\n');
    const refusal = await refusalOf(
      service('mute', { movedFrom: [at('script')] }).install(),
    );
    expect(refusal).toMatchObject({
      ...{ code: 'NOT_READY', rolledBack: true, rollbackError: { code: 'NOT_READY' } },
      message: expect.stringContaining('is in its place again and does not run yet'),
    });
    expect(readFileSync(unitPath, 'utf8')).toBe(standing);
    // Nobody starts it: the program is there again, and systemd goes on as the unit says.
    copyFileSync(at('program'), at('script'));
    await until(() => said().startsWith('one '), 'the service from before');
    expect(await before.status()).toMatchObject({ running: true, unfinished: false });
  }, 60_000);

  test.concurrent('that was stopped is updated and stays stopped', async () => {
    const { service, said } = describeService('stopped');
    await service('one').install();
    await service('one').stop();
    const quiet = {
      running: false,
      unfinished: false,
      startsAtBoot: expect.any(Boolean),
    };
    const two = service('two');
    const update = () => two.install({ keepStopped: true });
    expect(await update()).toMatchObject({ action: 'updated', ...quiet });
    expect(await update()).toMatchObject({ action: 'unchanged', ...quiet });
    expect(said()).toStartWith('one ');
    await two.restart();
    expect(said()).toStartWith('two ');
    // One that runs is updated as always.
    const three = await service('three').install({ keepStopped: true });
    expect(three).toMatchObject({ action: 'updated', running: true });
    expect(said()).toStartWith('three ');
  }, 40_000);

  test.concurrent('goes on with what the owner of the machine set beside its unit', async () => {
    const { service } = describeService('beside');
    const { unitPath } = await service('one').install();
    const beside = `${unitPath}.d`;
    const reload = () =>
      real.runCommand('/usr/bin/systemctl', [
        ...(scope === 'user' ? ['--user'] : []),
        'daemon-reload',
      ]);
    try {
      mkdirSync(beside);
      writeFileSync(join(beside, '50-fleet.conf'), '[Service]\nOOMScoreAdjust=500\n');
      await reload();
      const updated = await service('two').install();
      expect(updated).toMatchObject({ action: 'updated', running: true });
      expect(readFileSync(`/proc/${updated.pid}/oom_score_adj`, 'utf8').trim()).toBe(
        '500',
      );
      expect(await service('two').isCurrent()).toBe(true);
      expect((await service('two').install()).action).toBe('unchanged');

      const other = join(beside, '60-other.conf');
      writeFileSync(other, '[Service]\nExecStart=\nExecStart=/bin/sleep 600\n');
      expect(await refusalOf(service('two').install())).toMatchObject({
        ...{ code: 'FOREIGN_DROP_IN', foreignDropIns: [other] },
      });
    } finally {
      rmSync(beside, { recursive: true, force: true });
      await reload();
    }
  }, 40_000);

  test.concurrent('that was cut off is unfinished, and finished by the next installation', async () => {
    const { service } = describeService('cut');
    await service('one').install();
    await service('one').stop();
    const cut = Promise.withResolvers<void>();
    const runCommand: SystemdHostAdapter['runCommand'] = (executable, args, options) => {
      if (args.includes('restart')) {
        cut.resolve();
        return new Promise(() => undefined);
      }
      // The installer is this process, and is gone for whoever asks.
      return args.includes('etime=')
        ? Promise.resolve({ exitCode: 1, stdout: '', stderr: '' })
        : adapter.runCommand(executable, args, options);
    };
    const killed = service('two', { adapter: { ...adapter, runCommand } });
    void killed.install();
    await cut.promise;
    expect(await killed.status()).toMatchObject({ running: false, unfinished: true });
    expect((await service('two').status()).unfinished).toBe(false);
    expect(await service('two').install()).toMatchObject({
      ...{ action: 'updated', running: true, unfinished: false },
    });
  }, 40_000);
});

describe.skipIf(scope === undefined)('a service that is one compiled file', () => {
  let root = '';
  const at = (file: string) => join(root, file);
  const name = `stitchkit-test-${process.pid}-compiled`;
  const versions = ['one', 'two', 'mute', 'ends'] as const;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'sk-compiled-'));
    if (scope) trackTestService(name, scope);
    writeFileSync(
      at('entry.ts'),
      `import { writeFileSync, readFileSync } from 'node:fs';
import where from './where.cjs';
import { runNativeCommand, serviceHelper } from '${join(import.meta.dir, '../src/entrypoints/process.ts')}';
const nameOf = (pid) => readFileSync(\`/proc/\${pid}/comm\`, 'utf8').trim();
const [, , role, said] = process.argv;
if (role === 'where') console.log(JSON.stringify(where));
else if (role === 'watch') {
  writeFileSync(said, JSON.stringify([VERSION, process.ppid, nameOf(process.ppid), nameOf(process.pid)]));
  setInterval(() => {}, 1_000);
} else {
  if (VERSION === 'ends') process.exit(3);
  if (VERSION === 'mute') { writeFileSync(said, '["mute"]'); setInterval(() => {}, 1_000); }
  else await runNativeCommand({ ...serviceHelper('watcher', ['watch', said]), timeoutMs: 600_000 });
}`,
    );
    writeFileSync(at('where.cjs'), 'module.exports = [__dirname, __filename];');
    await Promise.all(
      versions.map((version) =>
        buildBunProgram({
          entry: at('entry.ts'),
          outputPath: at(version),
          define: { VERSION: JSON.stringify(version) },
        }),
      ),
    );
  }, 60_000);

  const said = () =>
    z
      .array(z.union([z.string(), z.number()]))
      .parse(JSON.parse(readFileSync(at('said'), 'utf8')));
  const describeBuild = (
    version: (typeof versions)[number],
    isNamed = true,
    installs = true,
  ) =>
    createSystemdService({
      ...{ name, scope, adapter, readyTimeoutMs: answerWithin(version) },
      unit: { description: 'StitchKit test' },
      program: {
        path: at('bin/home'),
        args: ['serve', at('said')],
        ...(installs && {
          install: (path: string) => installProgram({ source: at(version), path }),
        }),
      },
      ...(isNamed && { processes: { product: 'home', helpers: ['watcher'] } }),
      async ready(_signal, { owns }) {
        const [running, parent] = said();
        if (running === 'mute') throw new Error('It does not answer');
        return running === version && (await owns(Number(parent)))
          ? 'current'
          : 'outdated';
      },
    });

  afterAll(async () => {
    await describeBuild('one').uninstall();
    rmSync(root, { recursive: true, force: true });
  });

  test('says nothing of the machine that built it', async () => {
    const { stdout } = Bun.spawnSync([at('one'), 'where']);
    expect(JSON.parse(stdout.toString())).toEqual(['/$bunfs/root', '/$bunfs/root/one']);
    expect(readFileSync(at('one')).includes(`"${root}`)).toBe(false);
  });

  test('has its names, and comes back as it was when the next build fails', async () => {
    const one = describeBuild('one');
    const first = await one.install();
    expect(first.action).toBe('installed');
    expect(said()).toEqual(['one', first.pid ?? 0, 'home-service', 'home-watcher']);
    expect(await one.install()).toMatchObject({ action: 'unchanged', pid: first.pid });
    // Another process may read the program at this moment, and a change of the file would fail it.
    const changed = () => statSync(at('bin/home'), { bigint: true }).ctimeNs;
    const untouched = changed();
    const placed = await describeBuild('one', true, false).install();
    expect([placed.action, changed()]).toEqual(['unchanged', untouched]);
    const digestOf = (path: string) => Bun.hash(readFileSync(path));
    const digest = () => digestOf(at('bin/home'));
    const before = digest();

    for (const broken of ['ends', 'mute'] as const) {
      expect(await refusalOf(describeBuild(broken).install())).toMatchObject({
        ...{ code: 'NOT_READY', rolledBack: true },
      });
      expect(digest()).toBe(before);
      expect(await one.isCurrent()).toBe(true);
      expect(readdirSync(at('bin')).sort()).toEqual(['home', `${name}.programs`]);
    }

    // Something else updates the program: the running one is the earlier until a restart.
    await installProgram({ source: at('two'), path: at('bin/home') });
    const two = describeBuild('two');
    expect([await one.isCurrent(), await two.isCurrent()]).toEqual([false, false]);
    await two.restart();
    expect(said()[0]).toBe('two');
    expect(await two.isCurrent()).toBe(true);

    // A name that is no longer the program is made again, and so is a program that was damaged.
    const named = at(`bin/${name}.programs/home-watcher`);
    for (const damaged of [named, at('bin/home')]) {
      rmSync(damaged);
      writeFileSync(damaged, 'damaged', { mode: 0o755 });
      expect(await two.isCurrent()).toBe(false);
      expect((await two.install()).action).toBe('updated');
      expect([damaged, digestOf(damaged)]).toEqual([damaged, digestOf(at('two'))]);
      expect(said()).toEqual(['two', expect.any(Number), 'home-service', 'home-watcher']);
    }

    // Without names it is the same service, and with them again.
    expect((await describeBuild('two', false).install()).action).toBe('updated');
    expect(said()[2]).toBe('home');
    expect(readdirSync(at('bin'))).toEqual(['home']);
    expect((await two.install()).action).toBe('updated');
    expect(said()[2]).toBe('home-service');
    expect(await two.uninstall()).toBe(true);
    expect(readdirSync(at('bin'))).toEqual(['home']);
  }, 90_000);
});

describe('installProgram', () => {
  test('replaces another build in one step and leaves the same one alone', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sk-program-'));
    try {
      const [source, path] = [join(root, 'new'), join(root, 'bin/home')];
      const install = (bytes: string) => {
        writeFileSync(source, bytes, { mode: 0o600 });
        return installProgram({ source, path });
      };
      expect(await install('one')).toEqual({ state: 'installed', path });
      expect(statSync(path).mode & 0o777).toBe(0o755);
      const { ino } = statSync(path);
      expect(await install('one')).toEqual({ state: 'current', path });
      expect(statSync(path).ino).toBe(ino);
      expect(await install('two')).toEqual({ state: 'updated', path });
      expect([statSync(path).ino === ino, readFileSync(path, 'utf8')]).toEqual([
        false,
        'two',
      ]);
      await expect(installProgram({ source: join(root, 'none'), path })).rejects.toThrow(
        'ENOENT',
      );
      await expect(installProgram({ source, path: 'home' })).rejects.toThrow('absolute');
      expect([readFileSync(path, 'utf8'), readdirSync(join(root, 'bin'))]).toEqual([
        'two',
        ['home'],
      ]);
    } finally {
      rmSync(root, { recursive: true });
    }
  });
});

describe('the manager of a user', () => {
  const linger = `/var/lib/systemd/linger/${userInfo().username}`;
  const managerOf = (answers: { linger: boolean; manager: boolean }) => {
    const { adapter, state } = createFakeSystemdAdapter((executable, args) => {
      if (executable.endsWith('loginctl') && answers.linger) {
        state.files.set(linger, '');
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      const isUp = answers.manager || state.files.has(linger);
      return isUp && args.includes('--property=Version')
        ? { exitCode: 0, stdout: 'Version=259', stderr: '' }
        : { exitCode: 1, stdout: '', stderr: 'No medium found' };
    });
    const service = createSystemdService({
      ...{ name: 'home', scope: 'user', homeDirectory: '/home/example', adapter },
      unit: { description: 'Home' },
      program: { path: '/usr/bin/home' },
      ready: async () => 'current',
    });
    return { service, state };
  };
  const asked = (state: ReturnType<typeof managerOf>['state']) =>
    state.commands.filter(({ executable }) => executable.endsWith('loginctl')).length;

  test('is asked for by an installation and never by a look', async () => {
    const none = managerOf({ linger: true, manager: true });
    await expect(none.service.status()).rejects.toMatchObject({
      code: 'MANAGER_UNREACHABLE',
      message: 'systemd does not run this machine',
    });
    const { service, state } = managerOf({ linger: false, manager: false });
    state.files.set('/run/systemd/system', '');
    await expect(service.status()).rejects.toThrow('sudo loginctl enable-linger');
    expect([asked(state), state.timeMs]).toEqual([0, 1_000]);
    await expect(service.install()).rejects.toMatchObject({
      code: 'MANAGER_UNREACHABLE',
      message: expect.stringContaining('No medium found'),
    });
    expect(asked(state)).toBe(1);
    expect(state.timeMs).toBeGreaterThanOrEqual(16_000);
  });

  test('is found from a shell that names none or that of somebody else', () => {
    const owners = new Map([
      ['/run/user/0', 0],
      ['/run/user/7', 7],
    ]);
    const env = (from: Record<string, string>, uid = 7) => {
      const { PATH, ...rest } = sessionEnv(from, uid, (path) => owners.get(path));
      return rest;
    };
    const mine = { XDG_RUNTIME_DIR: '/run/user/7' };
    expect(env({ HOME: '/home/example' })).toEqual({ HOME: '/home/example', ...mine });
    expect(env({ ...mine, DBUS_SESSION_BUS_ADDRESS: 'unix:x' })).toEqual({
      ...mine,
      DBUS_SESSION_BUS_ADDRESS: 'unix:x',
    });
    expect(
      env({ XDG_RUNTIME_DIR: '/run/user/0', DBUS_SESSION_BUS_ADDRESS: 'unix:y' }),
    ).toEqual(mine);
    expect(env({ XDG_RUNTIME_DIR: '/run/other' })).toEqual({
      XDG_RUNTIME_DIR: '/run/other',
    });
    expect(env({}, 9)).toEqual({});
  });
});
