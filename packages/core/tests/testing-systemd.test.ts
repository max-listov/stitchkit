/** The systemd of `stitchkit/testing/systemd` under the service, and beside the real one. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createDefaultSystemdHostAdapter,
  createSystemdService,
  renderSystemdServiceUnit,
  type SystemdHostAdapter,
} from '../src/entrypoints/service-host';
import { createTestSystemd } from '../src/entrypoints/testing/systemd';
import { refusalOf } from './support/refusal';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A computer with one possible service, whose builds are words. */
function computer({
  processes,
}: {
  processes?: { product: string; service: string };
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sk-test-systemd-'));
  homes.push(home);
  const path = join(home, 'bin', 'home');
  const built = join(home, 'built');
  mkdirSync(dirname(path));
  const systemd = createTestSystemd();
  /** The build that never answers. */
  const silent = new Set<string>();
  const service = createSystemdService({
    ...{ name: 'home', scope: 'user', homeDirectory: home, adapter: systemd.adapter },
    ...(processes && { processes }),
    program: {
      path,
      args: ['serve'],
      async install() {
        const next = readFileSync(built, 'utf8');
        if (existsSync(path) && readFileSync(path, 'utf8') === next)
          return { state: 'current' };
        copyFileSync(built, `${path}.next`);
        renameSync(`${path}.next`, path);
        return { state: 'updated' };
      },
    },
    unit: { description: 'Home' },
    readyTimeoutMs: 300,
    async ready() {
      const { program = '', pid = null } = systemd.unit ?? {};
      if (pid === null || silent.has(readFileSync(program, 'utf8')))
        throw new Error('nothing answers');
      return 'current';
    },
  });
  const build = (word: string) => writeFileSync(built, word);
  build('one');
  return { home, path, systemd, silent, service, build };
}

describe('a service on the systemd of a test', () => {
  test('is installed, left alone, updated, stopped and removed', async () => {
    const { build, path, service, systemd } = computer();
    expect(await service.install()).toMatchObject({
      ...{ action: 'installed', running: true, startsAtBoot: true, lastExit: null },
    });
    const { unitPath } = await service.status();
    expect(systemd.unit).toMatchObject({
      ...{ name: 'home.service', path: unitPath, program: path, args: ['serve'] },
      enabled: true,
    });
    const link = join(dirname(unitPath), 'default.target.wants', 'home.service');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    systemd.calls.length = 0;
    expect(await service.install()).toMatchObject({ action: 'unchanged' });
    expect(systemd.changes).toEqual([]);

    const before = systemd.unit?.pid;
    build('two');
    expect(await service.install()).toMatchObject({ action: 'updated', running: true });
    expect(systemd.unit?.pid).not.toBe(before);
    expect(systemd.starts).toEqual([path, path]);

    expect(await service.stop()).toMatchObject({ installed: true, running: false });
    expect(await service.uninstall()).toBe(true);
    expect([existsSync(link), existsSync(unitPath), systemd.units.size]).toEqual([
      ...[false, false, 0],
    ]);
  });

  test('a build that stays silent gives way to the one before it', async () => {
    const { build, path, service, silent, systemd } = computer();
    await service.install();
    silent.add('two');
    build('two');
    expect(await refusalOf(service.install())).toMatchObject({
      ...{ code: 'NOT_READY', rolledBack: true },
    });
    expect(readFileSync(path, 'utf8')).toBe('one');
    expect(systemd.unit?.pid).not.toBeNull();
  });

  test('sees a file that was replaced behind it, also under a name of its own', async () => {
    for (const processes of [undefined, { product: 'home', service: 'home-service' }]) {
      const { path, service } = computer({ ...(processes && { processes }) });
      await service.install();
      expect(await service.isCurrent()).toBe(true);
      writeFileSync(`${path}.next`, 'other');
      renameSync(`${path}.next`, path);
      expect(await service.isCurrent()).toBe(false);
    }
  });

  test('tells the hooks, takes an answer, and says how a program ended', async () => {
    const { path, service, systemd } = computer();
    const seen: string[] = [];
    systemd.started = ({ name }) => void seen.push(`started ${name}`);
    systemd.stopped = ({ name }) => void seen.push(`stopped ${name}`);
    systemd.answer = (tool) =>
      tool === 'loginctl' ? { exitCode: 1, stdout: '', stderr: 'no' } : undefined;
    expect(await service.install()).toMatchObject({ startsAtBoot: false });
    expect(systemd.lingers).toBe(false);
    if (systemd.unit) systemd.unit.pid = null;
    expect(await service.status()).toMatchObject({
      ...{ running: false, lastExit: 'exit-code 1' },
    });
    await service.restart();
    await service.stop();
    expect(seen).toEqual([
      ...['started home.service', 'started home.service', 'stopped home.service'],
    ]);
    rmSync(path);
    await systemd.adapter.runCommand('/usr/bin/systemctl', ['start', 'home.service']);
    expect(await service.status()).toMatchObject({ lastExit: 'exit-code 203' });
    expect(await refusalOf(service.restart())).toMatchObject({ code: 'NOT_READY' });
  });

  test('a timer that was started is active and has no process', async () => {
    const { home, systemd } = computer();
    const path = join(home, 'home.timer');
    writeFileSync(path, '[Timer]\nOnActiveSec=1h\n');
    await systemd.load(path);
    expect(systemd.unit).toMatchObject({ active: true, pid: null });
    await systemd.adapter.runCommand('/usr/bin/systemctl', ['stop', 'home.timer']);
    expect(systemd.unit?.active).toBe(false);
  });

  test('has what an earlier version of the program left', async () => {
    const { home, path, service, systemd } = computer();
    const unitPath = join(home, '.config/systemd/user/home.service');
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(path, 'old');
    const unit = { description: 'Old', execStart: [path] };
    writeFileSync(
      unitPath,
      renderSystemdServiceUnit({
        ...{ ...unit, scope: 'user', wantedBy: ['default.target'] },
      }),
    );
    await systemd.load(unitPath);
    expect(systemd.unit).toMatchObject({ enabled: true, args: [] });
    expect(await service.install()).toMatchObject({ action: 'updated' });
    expect(systemd.unit?.args).toEqual(['serve']);
  });
});

/** The scope this process can install a unit of its own in; `undefined` where it cannot. */
const scope = !existsSync('/run/systemd/system')
  ? undefined
  : userInfo().uid === 0
    ? 'system'
    : existsSync(join('/run/user', String(userInfo().uid), 'systemd'))
      ? 'user'
      : undefined;

describe.skipIf(scope === undefined)('beside the real systemd', () => {
  test('says the same at every step of one unit', async () => {
    const name = `stitchkit-test-${process.pid}-beside.service`;
    const directory =
      scope === 'system'
        ? '/run/systemd/system'
        : join(homedir(), '.config/systemd/user');
    const home = mkdtempSync(join(tmpdir(), 'sk-test-systemd-'));
    homes.push(home);
    mkdirSync(directory, { recursive: true });
    const real = createDefaultSystemdHostAdapter();
    const content = (text: string) =>
      renderSystemdServiceUnit({
        ...{ description: text, scope: scope ?? 'user', execStart: ['/bin/sleep', '60'] },
        wantedBy: ['default.target'],
      });

    async function steps(adapter: SystemdHostAdapter, path: string) {
      const scoped = scope === 'user' ? ['--user'] : [];
      const run = (...args: string[]) =>
        adapter.runCommand('/usr/bin/systemctl', [...scoped, ...args]);
      const properties =
        '--property=LoadState,FragmentPath,DropInPaths,ActiveState,SubState,UnitFileState,NeedDaemonReload,Result';
      const answers: unknown[] = [];
      const ask = async (step: string) => {
        const { stdout } = await run('show', '--no-pager', properties, '--', name);
        const pid = await run('show', '--property=MainPID', '--value', '--', name);
        const enabled = await run('is-enabled', '--', name);
        const active = await run('is-active', '--', name);
        answers.push([
          ...[step, stdout.replaceAll(path, '<unit>').trim().split('\n').toSorted()],
          ...[Number(pid.stdout) > 0, active.stdout.trim(), active.exitCode],
          enabled.stdout.trim(),
        ]);
      };
      const change = async (...args: string[]) =>
        answers.push([args[0], (await run(...args)).exitCode]);
      try {
        await change('start', '--', name);
        await adapter.writeFileAtomic(path, content('one'));
        await change('daemon-reload');
        await ask('written');
        await change('enable', '--', name);
        await change('restart', '--', name);
        await ask('started');
        await adapter.writeFileAtomic(path, content('two'));
        await ask('changed');
        await change('daemon-reload');
        await ask('read again');
        await change('stop', '--', name);
        await ask('stopped');
        await change('disable', '--now', '--', name);
        await ask('disabled');
      } finally {
        await run('disable', '--now', '--', name);
        await adapter.removeFile(path);
        await run('daemon-reload');
      }
      return answers;
    }
    const [made, found] = await Promise.all([
      steps(createTestSystemd().adapter, join(home, name)),
      steps(real, join(directory, name)),
    ]);
    expect(made).toEqual(found);
  }, 30_000);

  test('says the same of a timer, which runs without a process', async () => {
    const name = `stitchkit-test-${process.pid}-timer`;
    const directory =
      scope === 'system'
        ? '/run/systemd/system'
        : join(homedir(), '.config/systemd/user');
    const home = mkdtempSync(join(tmpdir(), 'sk-test-systemd-'));
    homes.push(home);
    async function steps(adapter: SystemdHostAdapter, where: string) {
      const run = (...args: string[]) =>
        adapter.runCommand('/usr/bin/systemctl', [
          ...(scope === 'user' ? ['--user'] : []),
          ...args,
        ]);
      const service = join(where, `${name}.service`);
      const timer = join(where, `${name}.timer`);
      const answers: string[] = [];
      const ask = async () => {
        const shown = '--property=ActiveState,SubState,UnitFileState';
        answers.push((await run('show', shown, '--', `${name}.timer`)).stdout);
        answers.push((await run('is-active', '--', `${name}.timer`)).stdout);
      };
      try {
        await adapter.writeFileAtomic(service, '[Service]\nExecStart=/bin/true\n');
        const install = '[Timer]\nOnActiveSec=1h\n[Install]\nWantedBy=timers.target\n';
        await adapter.writeFileAtomic(timer, install);
        await run('daemon-reload');
        await ask();
        await run('enable', '--now', '--', `${name}.timer`);
        await ask();
      } finally {
        await run('disable', '--now', '--', `${name}.timer`);
        await ask();
        await adapter.removeFile(timer);
        await adapter.removeFile(service);
        await run('daemon-reload');
      }
      return answers.map((answer) => answer.trim().split('\n').toSorted());
    }
    const systemd = createTestSystemd();
    const made = steps(systemd.adapter, home);
    expect(await made).toEqual(await steps(createDefaultSystemdHostAdapter(), directory));
    const [, , started] = await made;
    expect(started).toContain('SubState=waiting');
  }, 30_000);
});
