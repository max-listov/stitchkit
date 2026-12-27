/** An update of a service that does not answer: the build from before is in its place again. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  createMacosService,
  type MacosServiceOptions,
} from '../src/entrypoints/service-host/macos';
import { ID, LABEL, namedService, removeServices } from './support/named-service';
import { until } from './support/until';

afterEach(removeServices);

/** A running service, its next build ready to be installed, and everything it consists of. */
async function running(options: Partial<MacosServiceOptions> = {}) {
  const all = await namedService();
  await all.service(options).install();
  const launcher = all.inApp('home-launcher');
  const state = () => ({
    names: all.names(),
    launcher: readFileSync(launcher, 'utf8'),
    definition: readFileSync(all.plistPath, 'utf8'),
    beside: readdirSync(dirname(all.placedAt)).sort(),
    inPrograms: readdirSync(all.programs).sort(),
  });
  async function nextBuild() {
    all.release('two');
    await all.replaceApp({
      program: {
        ...{
          kind: 'launcher',
          product: 'home',
          commands: [['serve']],
          programIdentifiers: [`${ID}.program`],
          variables: ['MODE'],
        },
        otherTeams: ['Z9Y8X7W6V5'],
      },
    });
  }
  return { ...all, launcher, state, nextBuild };
}

const back = {
  code: 'NOT_READY',
  message: expect.stringContaining('The earlier service is in its place again.'),
  earlierIsBack: true,
};

describe('an installation that was killed', () => {
  test('leaves nothing behind once the next one succeeds, or the service is removed', async () => {
    const all = await running();
    const before = all.state();
    const killed = Bun.spawnSync(['/bin/sh', '-c', 'exit 0']).pid;
    const copy = join(dirname(all.placedAt), `.before-${LABEL}`);
    const staging = `${all.placedAt}.install.noindex`;
    const leave = () => {
      mkdirSync(join(copy, basename(all.placedAt)), { recursive: true });
      mkdirSync(join(staging, `candidate-${killed}-abc123`), { recursive: true });
    };
    leave();
    expect((await all.service().install()).action).toBe('unchanged');
    expect(all.state().beside).toEqual(before.beside);
    leave();
    await all.nextBuild();
    expect((await all.service().install()).action).toBe('updated');
    expect(all.state().beside).toEqual(before.beside);
    leave();
    await all.service().uninstall();
    expect(existsSync(copy)).toBe(false);
  });
});

describe('an installation that has nothing to do', () => {
  test('leaves the file of the program as it is for whoever reads it', async () => {
    const all = await running();
    const path = join(all.home, 'placed');
    writeFileSync(path, 'one', { mode: 0o755 });
    all.signProgram(path);
    // An installer puts the program there, and the service only gives it its names.
    const service = () => all.service({ program: { path, args: ['serve'] } });
    await service().install();
    const changed = () => statSync(path, { bigint: true }).ctimeNs;
    const before = changed();
    expect((await service().install()).action).toBe('unchanged');
    expect(changed()).toBe(before);
  });
});

describe('an update of a service that was stopped', () => {
  test('leaves it stopped with `keepStopped`, and the next start is the new build', async () => {
    const all = await running();
    await all.service().stop();
    const starts = all.mac.starts.length;
    await all.nextBuild();
    // Nobody asks it: the answer of a service that is down says nothing about the build.
    all.answer.ready = false;
    const next = all.service({ environment: { MODE: 'new' } });
    const update = () => next.install({ keepStopped: true });
    const down = { installed: true, running: false, unfinished: false };
    expect(await update()).toMatchObject({ action: 'updated', ...down });
    expect(await update()).toMatchObject({ action: 'unchanged', ...down });
    expect(all.mac.job).toBeUndefined();
    expect(all.mac.starts).toHaveLength(starts);
    expect(all.names()).toContain('home-service:two');
    expect(readFileSync(all.plistPath, 'utf8')).toContain('<string>new</string>');
    all.answer.ready = true;
    await next.restart();
    expect(all.mac.job?.pid).toBeGreaterThan(0);
  });

  test('is an ordinary update of one that runs', async () => {
    const all = await running();
    await all.nextBuild();
    const updated = await all.service().install({ keepStopped: true });
    expect(updated).toMatchObject({ action: 'updated', running: true });
  });
});

describe('an update that does not answer', () => {
  test('is replaced by the app, the program, the names and the definition from before', async () => {
    const all = await running();
    const before = all.state();
    await all.nextBuild();
    all.answer.ready = false;
    const next = all.service({
      processes: { product: 'home', helpers: ['camera'] },
      environment: { MODE: 'new' },
    });
    await expect(next.install()).rejects.toMatchObject(back);
    expect(all.state()).toEqual(before);
    expect(all.mac.job?.pid).toBeGreaterThan(0);
    all.answer.ready = true;
    expect((await next.install()).action).toBe('updated');
    expect(all.names()).toEqual([
      'home-camera:two',
      'home-guard:two',
      'home-service:two',
    ]);
    expect(all.state().beside).toEqual(before.beside);
  });

  test('waits until the one from before answers again, and says when it does not', async () => {
    const all = await running();
    await all.nextBuild();
    let refusals = 0;
    const next = (readyTimeoutMs: number) =>
      all.service({
        readyTimeoutMs,
        ready: async () => {
          if (all.names().includes('home-service:two')) throw new Error('not listening');
          // The port of the service from before opens at its third question.
          refusals += 1;
          if (refusals < 3) throw new Error('not listening');
          return 'outdated';
        },
      });
    await expect(next(1_000).install({ force: true })).rejects.toMatchObject(back);
    expect(refusals).toBe(3);
    refusals = Number.NEGATIVE_INFINITY;
    await expect(next(30).install({ force: true })).rejects.toMatchObject({
      ...back,
      message: expect.stringMatching(
        /earlier service is in its place again and does not answer yet: .*not listening/,
      ),
    });
    expect(all.mac.job?.pid).toBeGreaterThan(0);
  });

  test('comes back at once when the process ends while it is asked', async () => {
    const all = await running();
    const before = all.state();
    await all.nextBuild();
    let asked = 0;
    const next = all.service({
      // It hangs in its first question, and launchd starts the next one as often as this one ends.
      readyTimeoutMs: 60_000,
      ready: async (signal) => {
        if (!all.names().includes('home-service:two')) return 'current';
        asked += 1;
        const { job } = all.mac;
        if (job) setTimeout(() => all.mac.load(job.path), 50);
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('stopped'))),
        );
      },
    });
    const began = performance.now();
    await expect(next.install()).rejects.toMatchObject({
      ...back,
      message: expect.stringMatching(/its process \d+ ended before it answered/),
    });
    expect(performance.now() - began).toBeLessThan(5_000);
    expect(asked).toBe(1);
    expect(all.state()).toEqual(before);
  });

  test('is not started twice when nothing was replaced', async () => {
    const all = await running();
    const before = all.state();
    const { ino } = statSync(all.launcher);
    all.answer.ready = false;
    await expect(all.service().install({ force: true })).rejects.toMatchObject({
      code: 'NOT_READY',
      message: expect.stringMatching(/started but is not ready/),
      earlierIsBack: undefined,
    });
    expect(all.mac.starts.length).toBe(2);
    expect(all.state()).toEqual(before);
    expect(statSync(all.launcher).ino).toBe(ino);
  });

  test('leaves a service that was stopped stopped', async () => {
    const all = await running();
    await all.service().stop();
    const before = all.state();
    await all.nextBuild();
    all.answer.ready = false;
    const next = all.service({ environment: { MODE: 'new' } });
    await expect(next.install()).rejects.toMatchObject(back);
    expect(all.state()).toEqual(before);
    expect(all.mac.job).toBeUndefined();
  });

  test('stays when the one before did not run either', async () => {
    const all = await running();
    if (all.mac.job) all.mac.job.pid = null;
    await all.nextBuild();
    all.answer.ready = false;
    await expect(all.service().install()).rejects.toMatchObject({
      code: 'NOT_READY',
      message: expect.stringMatching(/did not run either.*home\.log/),
      earlierIsBack: false,
    });
    expect(all.names()).toEqual([
      'home-guard:two',
      'home-service:two',
      'home-watcher:two',
    ]);
    expect(all.state().beside).toEqual([basename(all.placedAt), basename(all.programs)]);
    expect(all.mac.job?.pid).toBeGreaterThan(0);
  });

  test('says so when nothing ran before and the program ends as soon as it starts', async () => {
    for (const looks of [0, 2]) {
      const all = await namedService();
      all.mac.started = () => {
        const { job } = all.mac;
        if (job && looks === 0) job.pid = null;
      };
      const { sleep } = all.mac.launchd;
      let slept = 0;
      const adapter: typeof all.mac.launchd = {
        ...all.mac.launchd,
        async sleep(ms) {
          slept += 1;
          if (slept === looks && all.mac.job) all.mac.job.pid = null;
          await sleep(ms);
        },
      };
      await expect(all.service({ adapter }).install()).rejects.toMatchObject({
        code: 'NOT_READY',
        message: expect.stringMatching(/does not stay running.*home\.log/),
        cause: { code: looks === 0 ? 'START_TIMEOUT' : 'UNSTABLE_CANDIDATE' },
        earlierIsBack: undefined,
      });
    }
  });

  test('is replaced too when launchd does not start it at all', async () => {
    const all = await running();
    const before = all.state();
    await all.nextBuild();
    all.mac.started = () => {
      if (all.names().includes('home-service:two') && all.mac.job) all.mac.job.pid = null;
    };
    await expect(all.service().install()).rejects.toMatchObject(back);
    expect(all.state()).toEqual(before);
    expect(all.mac.job?.pid).toBeGreaterThan(0);
  });

  test('changes nothing when its program is refused after its app was accepted', async () => {
    const all = await running();
    const before = all.state();
    await all.nextBuild();
    all.release('two', { team: 'Z9Y8X7W6V5' });
    await expect(all.service().install()).rejects.toThrow('TeamIdentifier mismatch');
    expect(all.state()).toEqual(before);
    expect(all.mac.starts.length).toBe(1);
  });
});

describe('a service that is down', () => {
  test('is unfinished when its installation was cut off, and not when it was stopped', async () => {
    const all = await running();
    const { runCommand } = all.mac.launchd;
    // The installer is gone once the old service is down.
    const cut = Promise.withResolvers<void>();
    const adapter: typeof all.mac.launchd = {
      ...all.mac.launchd,
      runCommand(executable, args, options) {
        if (args[0] !== 'bootstrap') return runCommand(executable, args, options);
        cut.resolve();
        return new Promise(() => undefined);
      },
    };
    await all.nextBuild();
    void all.service({ adapter }).install();
    await cut.promise;
    const unfinished = async () => (await all.service().status()).unfinished;
    const down = { installed: true, running: false };
    expect(await all.service().status()).toMatchObject({ ...down, unfinished: true });
    // It is still at work, or its number belongs to a process that started later.
    all.mac.processes.set(process.pid, { command: 'installer', elapsed: '1-02:03:04' });
    expect(await unfinished()).toBe(false);
    const now = () => Date.now() + 60_000;
    const later = all.service({ adapter: { ...all.mac.launchd, now } });
    all.mac.processes.set(process.pid, { command: 'another', elapsed: '00:05' });
    expect((await later.status()).unfinished).toBe(true);
    all.mac.processes.delete(process.pid);

    // Its owner wants it stopped now.
    expect(await all.service().stop()).toMatchObject({ ...down, unfinished: false });
    expect(await unfinished()).toBe(false);
    void all.service({ adapter }).install({ force: true });
    await until(unfinished, 'the second one to be cut off');
    expect((await all.service().install()).action).toBe('updated');
    expect(await all.service().status()).toMatchObject({
      ...{ installed: true, running: true, unfinished: false },
    });
    expect(readdirSync(dirname(all.plistPath))).toEqual([basename(all.plistPath)]);
    expect(all.state().beside).toEqual([basename(all.placedAt), basename(all.programs)]);
  });

  test('is unfinished when nothing could be put back, and stopped when it was before', async () => {
    const all = await running();
    await all.nextBuild();
    const { runCommand } = all.mac.launchd;
    const adapter: typeof all.mac.launchd = {
      ...all.mac.launchd,
      runCommand: async (executable, args, options) =>
        args[0] === 'bootstrap'
          ? { stdout: '', stderr: 'Input/output error', exitCode: 5 }
          : runCommand(executable, args, options),
    };
    await expect(all.service({ adapter }).install()).rejects.toThrow('Input/output');
    expect(await all.service().status()).toMatchObject({
      ...{ installed: true, running: false, unfinished: true },
    });
    await expect(all.service({ adapter }).install()).rejects.toThrow('Input/output');
    expect((await all.service().status()).unfinished).toBe(true);
    await all.service().install();
    await all.service().stop();
    await expect(all.service({ adapter }).install({ force: true })).rejects.toThrow(
      'Input/output',
    );
    expect((await all.service().status()).unfinished).toBe(false);
  });
});

describe('a program with a place of its own', () => {
  /** Puts a build at `path` as an updater does: a new file in the place of the old one. */
  function updater({ home, signProgram }: Awaited<ReturnType<typeof namedService>>) {
    const path = join(home, '.local', 'bin', 'home');
    mkdirSync(dirname(path), { recursive: true });
    return async (content: string) => {
      const isThere = existsSync(path) && readFileSync(path, 'utf8') === content;
      if (isThere) return { state: 'current' };
      writeFileSync(`${path}.new`, content, { mode: 0o755 });
      signProgram(`${path}.new`);
      renameSync(`${path}.new`, path);
      return { state: 'updated' };
    };
  }

  test('is put back with its names, or without an app', async () => {
    const all = await namedService();
    const path = join(all.home, '.local', 'bin', 'home');
    const put = updater(all);
    const build = { content: 'one' };
    const program = { path, args: ['serve'], install: () => put(build.content) };
    const alone = createMacosService({
      ...{ label: `${LABEL}.alone`, program, logPath: join(all.home, 'alone.log') },
      ready: () =>
        readFileSync(path, 'utf8') === 'one'
          ? Promise.resolve('current')
          : new Promise(() => undefined),
      ...{ readyTimeoutMs: 30, homeDirectory: all.home, adapter: all.mac.launchd },
    });
    for (const service of [alone, all.service({ program })]) {
      build.content = 'one';
      all.answer.ready = true;
      all.mac.jobs.clear();
      await service.install();
      build.content = 'two';
      all.answer.ready = false;
      await expect(service.install()).rejects.toMatchObject(back);
      expect(readFileSync(path, 'utf8')).toBe('one');
      expect(readdirSync(dirname(path))).toEqual(['home']);
    }
    expect(all.names()).toEqual([
      'home-guard:one',
      'home-service:one',
      'home-watcher:one',
    ]);
  });

  test('comes back with a service that had no names yet, when `install` replaced it', async () => {
    const all = await namedService();
    const path = join(all.home, '.local', 'bin', 'home');
    const put = updater(all);
    await put('one');
    // The second build ends as soon as it starts, whichever launcher starts it.
    all.mac.started = () => {
      if (readFileSync(path, 'utf8') === 'two' && all.mac.job) all.mac.job.pid = null;
    };
    await all.replaceApp({
      program: {
        kind: 'launcher',
        commands: [['serve']],
        programIdentifiers: [`${ID}.program`],
      },
    });
    await all
      .service({ processes: undefined, program: { path, args: ['serve'] } })
      .install();
    const earlier = all.mac.job?.program;
    const definition = readFileSync(all.plistPath, 'utf8');
    await all.replaceApp({ outputDirectory: join(all.home, 'named') });

    // Replaced before the call, the earlier launcher has only the new build to start.
    await put('two');
    await expect(
      all.service({ program: { path, args: ['serve'] } }).install(),
    ).rejects.toMatchObject({
      code: 'NOT_READY',
      message: expect.stringContaining('could not be put back'),
    });
    await put('one');
    await all
      .service({ processes: undefined, program: { path, args: ['serve'] } })
      .restart();

    const program = { path, args: ['serve'], install: () => put('two') };
    await expect(all.service({ program }).install()).rejects.toMatchObject(back);
    expect(readFileSync(path, 'utf8')).toBe('one');
    expect(readFileSync(all.plistPath, 'utf8')).toBe(definition);
    expect(all.mac.job).toMatchObject({ program: earlier });
    expect(all.mac.job?.pid).toBeGreaterThan(0);
    expect(existsSync(all.programs)).toBe(false);
  });

  test('that does not answer after a restart leaves the names with the one before', async () => {
    const all = await namedService();
    const path = join(all.home, '.local', 'bin', 'home');
    const put = updater(all);
    await put('one');
    const service = all.service({ program: { path, args: ['serve'] } });
    await service.install();
    const before = all.names();
    await put('two');
    all.answer.ready = false;
    await expect(service.restart()).rejects.toMatchObject(back);
    expect(all.names()).toEqual(before);
    expect(readdirSync(all.programs)).toHaveLength(3);
    expect(all.mac.job?.pid).toBeGreaterThan(0);
    all.answer.ready = true;
    await service.restart();
    expect(all.names()).toContain('home-service:two');
  });
});

describe('a service with the mark of an earlier installation', () => {
  test('is taken over only when the mark is named, and loses it', async () => {
    const all = await running({ installation: '/checkouts/one' });
    const marked = () =>
      readFileSync(all.plistPath, 'utf8').includes('STITCHKIT_SERVICE_INSTALLATION');
    expect(marked()).toBe(true);
    const foreign = { code: 'FOREIGN_OWNER', owner: '/checkouts/one' };
    for (const options of [{}, { earlierInstallations: ['/checkouts/two'] }])
      await expect(all.service(options).install()).rejects.toMatchObject(foreign);
    for (const earlierInstallations of [['/checkouts/one'], 'any'] as const) {
      const next = all.service({ earlierInstallations });
      expect((await next.status()).running).toBe(true);
      expect((await next.install()).action).toBe('updated');
      expect(marked()).toBe(false);
      expect((await next.install()).action).toBe('unchanged');
      await all.service({ installation: '/checkouts/one' }).install();
      expect(marked()).toBe(true);
    }
  });
});
