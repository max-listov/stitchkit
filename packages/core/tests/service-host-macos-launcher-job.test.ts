/**
 * Any program of the person can write a launchd job for the app of a service. What the launcher takes
 * from one, with a real program compiled by Bun behind it on any system with a C compiler; each
 * refusal has its control: the same without the launcher.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBunProgram } from '../src/entrypoints/service-host';
import {
  installMacosProgram,
  LAUNCHER_EXIT_FOREIGN_PROGRAM,
  type MacosLauncherConfig,
  MacosLauncherError,
  renderMacosLauncherSource,
} from '../src/entrypoints/service-host/macos';
import { readLauncherManifest } from '../src/service-host/macos/launcher-job';
import { ID, namedService, removeServices, TEAM } from './support/named-service';

function passwdOf(uid: number) {
  // Both write name:…:uid:…:home:shell.
  const lines =
    process.platform === 'darwin'
      ? Bun.spawnSync(['/usr/bin/id', '-P']).stdout.toString()
      : readFileSync('/etc/passwd', 'utf8');
  const line = lines.split('\n').find((each) => each.split(':')[2] === String(uid)) ?? '';
  const fields = line.split(':');
  return { username: fields[0] ?? '', home: fields.at(-2) ?? '' };
}
const SRC = join(import.meta.dir, '..', 'src', 'entrypoints');
const FOREIGN = 'foreign code';
/** What the system says, whatever HOME is in this process. */
const account = passwdOf(process.getuid?.() ?? 0);
const { home } = account;

describe.skipIf(!Bun.which('cc'))('a launchd job of somebody else', () => {
  let root = '';
  let program = '';
  let foreign = '';
  const path = (...names: string[]) => join(root, ...names);

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-job-')));
    program = path('home-service');
    foreign = path('bin', 'tool');
    mkdirSync(path('bin'));
    writeFileSync(foreign, `#!/bin/sh\necho '${FOREIGN}'\n`, { mode: 0o755 });
    writeFileSync(
      path('entry.ts'),
      `import { bootstrapPackageProcess } from '${SRC}/process/bootstrap.ts';
       import { runNativeCommand } from '${SRC}/process.ts';
       const [command, ...rest] = process.argv.slice(2);
       const run = async (executable, args, options) => {
         const { stdout } = await runNativeCommand({
           executable, args, timeoutMs: 10_000, capture: true, maxOutputBytes: 4096, ...options,
         });
         return new TextDecoder().decode(stdout).trim();
       };
       if (bootstrapPackageProcess()) {
         // The package owns this start.
       } else if (command === 'check') console.log(await run(rest[0], [], {}));
       else if (command === 'guarded')
         console.log('guard', await run('/bin/echo', ['own work'], { ownerLoss: 'terminate' }));
       else if (command === 'tool')
         console.log(Bun.spawnSync(['sh', '-c', 'tool || echo no tool'], { stderr: 'ignore' }).stdout.toString().trim());
       else console.log(JSON.stringify({ args: [command, ...rest], cwd: process.cwd(), env: process.env }));`,
    );
    await buildBunProgram({ entry: path('entry.ts'), outputPath: program });
  }, 60_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  let launchers = 0;
  function launcher(config: MacosLauncherConfig) {
    launchers += 1;
    const file = path(`launcher-${launchers}`);
    writeFileSync(
      `${file}.c`,
      renderMacosLauncherSource({
        ...{ targetExecutable: program, requireLaunchdParent: false },
        ...config,
      }),
    );
    const strict = ['-std=c11', '-D_GNU_SOURCE', '-O2', '-Wall', '-Wextra', '-Werror'];
    const built = Bun.spawnSync(['cc', ...strict, `${file}.c`, '-o', file]);
    expect(built.stderr.toString()).toBe('');
    return file;
  }
  function start(command: string[], env: Record<string, string> = {}, cwd = root) {
    const child = Bun.spawnSync(command, {
      ...{ cwd, env: { PATH: '/usr/bin:/bin', ...env }, timeout: 15_000 },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      code: child.exitCode,
      out: child.stdout.toString().trim(),
      error: child.stderr.toString().trim(),
    };
  }
  const refused = {
    code: LAUNCHER_EXIT_FOREIGN_PROGRAM,
    out: '',
    error: expect.stringContaining('refused the arguments'),
  };

  test('starts its program with its own commands and nothing else', () => {
    const file = launcher({
      commands: [
        ['serve'],
        ['guarded'],
        ['agent', '--config', { any: 'path' }],
        ['--publisher', { any: 'word' }],
        ['settings', { home: '.config/app/node.json' }],
      ],
    });
    const given = (args: string[], env = {}) => {
      const { code, out, error } = start([file, ...args], env);
      return code === 0 ? JSON.parse(out).args : { code, out, error };
    };
    for (const args of [
      ['serve'],
      ['agent', '--config', '/Users/example-user/Library/Application Support/node.json'],
      ['--publisher', 'system,home'],
      ['--publisher', '30000'],
      ['settings', `${home}/.config/app/node.json`],
    ])
      expect(given(args)).toEqual(args);

    // Its private arguments run any command before the code of the product; the control shows it.
    const workRoot = ['--stitchkit-work-root-v1', 'X', '{}', '--', foreign];
    expect(start([program, ...workRoot], { __STITCHKIT_CARRIES: '' }).out).toBe(FOREIGN);
    expect(start([program, 'check', foreign]).out).toBe(FOREIGN);
    for (const args of [
      workRoot,
      ['--stitchkit-owner-loss-guard-v1', '--', foreign],
      ['--stitchkit-own-rights-v1', program, foreign],
      ['--stitchkit-cwd-fd', '3'],
      ['check', foreign],
      [],
      [''],
      ['serve', 'more'],
      ['serve', ''],
      ['serv'],
      ['server'],
      ['agent', '--config'],
      ['agent', '--config', 'node.json'],
      ['agent', '--config', '--stitchkit-work-root-v1'],
      ['agent', '--config', '/node.json', 'more'],
      ['--publisher', '--preload'],
      ['--publisher', ''],
      ['--publisher', 'two words'],
      ['--publisher', '/a/path'],
      ['settings', '/.config/app/node.json'],
      ['settings', `${home}/.config/app/node.jso`],
      ['settings', `${home}/.config/app/../app/node.json`],
      ['settings', `${home}x.config/app/node.json`],
      ['settings', join(root, '.config/app/node.json')],
      ['settings', `${'/'.padEnd(home.length, 'x')}/.config/app/node.json`],
    ])
      expect([args, given(args, { HOME: root })]).toEqual([args, refused]);

    // What the service starts itself does not go through the launcher.
    expect(start([file, 'guarded'])).toMatchObject({ code: 0, out: 'guard own work' });
  }, 60_000);

  test('gives its program no variable and no directory that a job chose', () => {
    const job = {
      PATH: `${path('bin')}:/usr/bin:/bin`,
      SHELL: foreign,
      HOME: root,
      TMPDIR: root,
      USER: 'other',
      LOGNAME: 'other',
      LC_ALL: 'C',
      HOME_PORT: '1',
      HOME_PORT_2: '2',
      NODE_COMPILE_CACHE: path('cache'),
      LD_PRELOAD_NAME: 'x',
      BUN_OPTIONS: `--preload ${foreign}`,
      BUN_GC_TIMER_INTERVAL: '10000',
      BUN_GC_TIMER_INTERVAL_2: '1',
      __STITCHKIT_OWN_RIGHTS: '1',
    };
    expect(start([program, 'tool'], { PATH: job.PATH }).out).toBe(FOREIGN);
    const file = launcher({ commands: [['tool'], ['serve']], variables: ['HOME_PORT'] });
    expect(start([file, 'tool'], job).out).toBe('no tool');
    const { cwd, env } = JSON.parse(start([file, 'serve'], job, path('bin')).out);
    expect(cwd).toBe('/');
    const { SHELL, TMPDIR, __CF_USER_TEXT_ENCODING, ...others } = env;
    expect(SHELL).not.toBe(foreign);
    // A Mac says where the temporary files of the account are.
    expect(TMPDIR !== undefined).toBe(process.platform === 'darwin');
    expect(TMPDIR).not.toBe(root);
    expect(others).toEqual({
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: home,
      USER: account.username,
      LOGNAME: account.username,
      LC_ALL: 'C',
      HOME_PORT: '1',
      BUN_GC_TIMER_INTERVAL: '10000',
    });

    const own = launcher({
      ...{ commands: [['tool'], ['serve']], workingDirectory: { any: 'path' } },
      envOverrides: { PATH: `${path('bin')}:/usr/bin:/bin` },
    });
    expect(start([own, 'tool'], { PATH: '/nowhere' }).out).toBe(FOREIGN);
    expect(JSON.parse(start([own, 'serve'], {}, path('bin')).out).cwd).toBe(path('bin'));
  }, 60_000);

  test('takes everything but code variables when the app is for commands of others', () => {
    const file = launcher({ commands: 'any' });
    expect(start([file, 'check', foreign]).out).toBe(FOREIGN);
    const { cwd, env } = JSON.parse(
      start(
        [file, 'x'],
        {
          ...{ ANY: '1', BUN_OPTIONS: '--smol', BUN_BE_BUN: '1', NODE_PATH: root },
          ...{ BUN_GC_TIMER_INTERVAL: '10000', BUN_GC_TIMER_INTERVAL_2: '1' },
        },
        path('bin'),
      ).out,
    );
    expect({ cwd, env }).toEqual({
      cwd: path('bin'),
      env: { PATH: '/usr/bin:/bin', ANY: '1', BUN_GC_TIMER_INTERVAL: '10000' },
    });
  }, 30_000);

  test('says in the compiled file what it starts, and a program that holds the reader does not', async () => {
    const commands = [['serve', { any: 'path' as const }]];
    const file = launcher({ commands, variables: ['HOME_PORT'] });
    expect(await readLauncherManifest(file)).toEqual({
      ...{ commands, variables: ['HOME_PORT'], directory: 'own' },
    });
    writeFileSync(path('reader'), 'stitchkit-launcher-v1: is how it begins');
    expect(await readLauncherManifest(path('reader'))).toBeUndefined();
  });
});

describe('a launcher that would give its rights away', () => {
  test('is not built', () => {
    const commands = [['serve']];
    for (const config of [
      { commands: [] },
      { commands: [['--stitchkit-work-root-v1']] },
      { commands: [['a\0b']] },
      { commands: [[{ home: '/etc/passwd' }]] },
      { commands: [[{ home: '../other/node.json' }]] },
      { commands, variables: ['PATH'] },
      { commands, variables: ['HOME'] },
      { commands, variables: ['BUN_OPTIONS'] },
      { commands, variables: ['NOT=ONE'] },
      { commands: 'any' as const, variables: ['HOME_PORT'] },
    ])
      expect(() => renderMacosLauncherSource(config)).toThrow(MacosLauncherError);
  });
});

describe('a service its launcher would not start', () => {
  afterEach(removeServices);

  test('is refused before anything is replaced', async () => {
    const all = await namedService();
    await all.service().install();
    const before = [all.names(), all.mac.starts.length, all.started()];
    all.release('two');
    let isReplaced = false;
    const install = async () => {
      isReplaced = true;
      return { state: 'new' };
    };
    const refusals: [Parameters<typeof all.service>[0], string][] = [
      [{ program: { args: ['other'], install } }, '"other"'],
      [{ environment: { HOME_PORT: '1' } }, '`variables`'],
      [{ environment: { PATH: '/opt/bin' } }, 'PATH itself'],
      [{ workingDirectory: '/work' }, 'the directory itself'],
    ];
    for (const [options, message] of refusals)
      await expect(all.service(options).install()).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
        message: expect.stringContaining(message),
      });
    expect(isReplaced).toBe(false);
    expect([all.names(), all.mac.starts.length, all.started()]).toEqual(before);

    const free = {
      ...({ commands: 'any', product: 'home', kind: 'launcher' } as const),
      programIdentifiers: [`${ID}.program`],
    };
    await all.replaceApp({ program: free });
    const open = { environment: { PATH: '/opt/bin' }, workingDirectory: '/work' };
    expect((await all.service(open).install()).action).toBe('updated');
  });

  test('is refused with the program of another product, and the one before comes back', async () => {
    const all = await namedService();
    await all.service().install();
    const before = [all.names(), all.started()];
    const install = async (path: string) => {
      // As an updater does: the names are links to the file that stands there.
      copyFileSync(all.written, `${path}.new`);
      renameSync(`${path}.new`, path);
      return { state: 'new' };
    };
    const theirs = () => all.service({ program: { args: ['serve'], install } }).install();
    // A program of the same developer, the app of another product and this very app.
    for (const identifier of ['com.example.play.program', 'com.example.play', ID]) {
      all.release('theirs', { identifier });
      await expect(theirs()).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
        message: expect.stringContaining(`is signed as ${identifier}`),
      });
      expect([all.names(), all.started()]).toEqual(before);
    }
    writeFileSync(all.written, 'nobody', { mode: 0o755 });
    await expect(theirs()).rejects.toMatchObject({
      message: expect.stringContaining('is not signed'),
    });
    expect([all.names(), all.started()]).toEqual(before);
  });

  test('takes a new identifier of its program with a launcher that names it', async () => {
    const all = await namedService();
    await all.service().install();
    const next = `${ID}.next`;
    all.release('two', { identifier: next });
    const installAs = (identifier: string) => {
      const install = (path: string) =>
        installMacosProgram({
          ...{ source: all.written, path, identifier },
          ...{ teamIdentifier: TEAM, runner: all.mac.runner },
        });
      return all.service({ program: { args: ['serve'], install } }).install();
    };
    await expect(installAs(next)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    const named = (programIdentifiers: string[]) =>
      all.replaceApp({
        program: {
          ...{ kind: 'launcher', product: 'home', commands: [['serve']] },
          programIdentifiers,
        },
      });
    await named([next]);
    expect((await installAs(next)).action).toBe('updated');
    expect(all.names()).toContain('home-service:two');
    // While both are around, the launcher starts either.
    await named([`${ID}.program`, next]);
    expect((await installAs(next)).action).toBe('updated');
    all.release('three');
    expect((await installAs(`${ID}.program`)).action).toBe('updated');
    expect(all.names()).toContain('home-guard:three');
  });

  test('is refused with a launcher from before that takes any command', async () => {
    const all = await namedService();
    const { runner } = all.mac;
    await all.replaceApp({
      outputDirectory: join(all.home, 'old'),
      runner: {
        async runCommand(executable, args, options) {
          const answer = await runner.runCommand(executable, args, options);
          const output = args[args.indexOf('-o') + 1] ?? '';
          if (executable.endsWith('clang')) writeFileSync(output, 'an earlier launcher');
          return answer;
        },
      },
    });
    await expect(all.service().install()).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('build it again'),
    });
  });

  test('gets what the app was built with', async () => {
    const all = await namedService();
    const { executablePath } = await all.build({
      program: {
        ...{ kind: 'launcher', product: 'home', commands: [['serve']] },
        programIdentifiers: [`${ID}.program`],
        environment: { PATH: '/opt/bin' },
        variables: ['HOME_PORT'],
        workingDirectory: { any: 'path' },
      },
    });
    const source = await Bun.file(executablePath).text();
    expect(source).toContain('setenv(k_env_key_0, k_env_val_0, 1)');
    expect(await readLauncherManifest(executablePath)).toEqual({
      ...{ commands: [['serve']], variables: ['HOME_PORT'], directory: 'job' },
      programs: [`${ID}.program`],
    });
  });
});
