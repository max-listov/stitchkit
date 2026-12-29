/** `buildBunProgram` compiles in a process of its own: it can be stopped, and the caller stays where it is. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BunPlugin } from 'bun';
import {
  type BuildBunProgramOptions,
  buildBunProgram,
} from '../src/entrypoints/service-host';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';
import { processAlive } from './support/process-state';

reapAfterEachTest();

/** The processes this one has started and that still run. */
const children = () =>
  Bun.spawnSync(['pgrep', '-P', String(process.pid), '-f', 'buildHere'])
    .stdout.toString()
    .split('\n')
    .filter(Boolean)
    .map(Number);

describe('the build of a program', () => {
  let root = '';
  const path = (...names: string[]) => join(root, ...names);
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-stop-')));
    mkdirSync(path('node_modules'));
    writeFileSync(
      path('main.ts'),
      `import word from './word';\nconsole.log(word, SAID);`,
    );
    writeFileSync(path('word.ts'), `export default 'written';`);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const build = (name: string, options: Partial<BuildBunProgramOptions> = {}) =>
    buildBunProgram({
      ...{ entry: path('main.ts'), outputPath: path('out', name) },
      ...{ define: { SAID: '"there"' }, ...options },
    });
  const said = (program: string) =>
    Bun.spawnSync([program], { env: {} }).stdout.toString().trim();
  /** Is called when the build is in the middle, and holds it there until `reached` lets it go. */
  const halfway = (reached: () => unknown): BunPlugin => ({
    name: 'halfway',
    setup(b) {
      b.onLoad({ filter: /word\.ts$/ }, async () => {
        await reached();
        return undefined;
      });
    },
  });
  const never = () => new Promise(() => undefined);
  /** What a build leaves beside the program and in its cache. */
  const left = () => [
    ...readdirSync(path('out')).filter((name) => name.startsWith('.')),
    ...readdirSync(path('node_modules', '.cache')),
  ];

  test('is stopped by a signal, and nothing of it stays', async () => {
    const before = await build('stopped');
    const bytes = readFileSync(before.path);
    const wish = new AbortController();
    let running: number[] = [];
    const stopped = build('stopped', {
      signal: wish.signal,
      define: { SAID: '"another"' },
      plugins: [
        halfway(() => {
          running = children();
          wish.abort(new Error('the window was closed'));
          return never();
        }),
      ],
    });
    await expect(stopped).rejects.toMatchObject({
      name: 'BunProgramError',
      code: 'CANCELLED',
      cause: { message: 'the window was closed' },
    });
    expect(running).toHaveLength(1);
    expect(children()).toEqual([]);
    expect(left()).toEqual([]);
    expect(readFileSync(before.path).equals(bytes)).toBe(true);

    const late = build('late', { signal: AbortSignal.abort() });
    await expect(late).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(readdirSync(path('out'))).toEqual(['stopped']);
  }, 60_000);

  test('that takes too long is refused, and the next one is built', async () => {
    const slow = build('slow', { timeoutMs: 500, plugins: [halfway(never)] });
    await expect(slow).rejects.toMatchObject({
      code: 'TIMEOUT',
      message: expect.stringContaining('500 ms'),
    });
    expect([children(), left()]).toEqual([[], []]);
    const next = await build('slow', { timeoutMs: 50_000 });
    expect(said(next.path)).toBe('written there');

    for (const timeoutMs of [0, -1, 1.5, Number.NaN])
      await expect(build('odd', { timeoutMs })).rejects.toThrow(
        'buildBunProgram timeoutMs must be',
      );
  }, 60_000);

  test('leaves the caller in its directory, and two run at the same time', async () => {
    const here = process.cwd();
    const seen: string[] = [];
    const both = Promise.withResolvers<void>();
    // Each waits for the other one, so builds in a queue would never end.
    const meets = halfway(() => {
      if (seen.push(process.cwd()) === 2) both.resolve();
      return both.promise;
    });
    const made = await Promise.all(
      ['one', 'two'].map((name) => build(name, { plugins: [meets], timeoutMs: 30_000 })),
    );
    expect(seen).toEqual([here, here]);
    expect(made.map((program) => said(program.path))).toEqual([
      'written there',
      'written there',
    ]);
    expect(made[0]?.inputs).toEqual([path('main.ts'), path('word.ts')]);
  }, 60_000);

  test('asks a plugin where it is, for all that a plugin of Bun does', async () => {
    const order: string[] = [];
    const plugin: BunPlugin = {
      name: 'busy',
      setup(b) {
        b.config.define = { ...b.config.define, SAID: '"from the plugin"' };
        b.onStart(() => {
          order.push('start');
        });
        b.onResolve({ filter: /^\.\/word$/ }, ({ importer }) => {
          order.push(`resolve from ${importer}`);
          return { path: 'word', namespace: 'made' };
        });
        b.onLoad({ filter: /.*/, namespace: 'made' }, async ({ defer }) => {
          await defer();
          order.push('load');
          return {
            contents: new TextEncoder().encode('export default "bytes"'),
            loader: 'js',
          };
        });
        b.onEnd(({ success, outputs }) => {
          order.push(`end ${success} ${outputs.map(({ kind }) => kind)}`);
        });
      },
    };
    const { path: program, inputs } = await build('busy', { plugins: [plugin] });
    expect(said(program)).toBe('bytes from the plugin');
    expect(inputs).toEqual([path('main.ts')]);
    expect(order).toEqual([
      ...['start', `resolve from ${path('main.ts')}`, 'load', 'end true entry-point'],
    ]);
  }, 60_000);

  test('says what it cannot ask a plugin', async () => {
    const native: BunPlugin = {
      name: 'native',
      setup(b) {
        b.onBeforeParse({ filter: /.*/ }, { napiModule: {}, symbol: 'parse' });
      },
    };
    await expect(build('native', { plugins: [native] })).rejects.toThrow(
      'the plugin native uses onBeforeParse of the builder',
    );
    const older: BunPlugin = {
      name: 'older',
      setup(b) {
        Reflect.get(b, 'initialOptions');
      },
    };
    await expect(build('older', { plugins: [older] })).rejects.toThrow(
      'uses initialOptions',
    );
  });

  test('that dies says how', async () => {
    const dies = halfway(() => {
      for (const pid of children()) process.kill(pid, 'SIGKILL');
      return never();
    });
    await expect(build('dies', { plugins: [dies] })).rejects.toMatchObject({
      code: 'COMPILE_FAILED',
      message: expect.stringContaining('the compiler ended with SIGKILL'),
    });
    expect(left()).toEqual([]);
  }, 60_000);

  test('ends with the process that wanted it', async () => {
    const script = path('caller.ts');
    writeFileSync(
      script,
      `import { buildBunProgram } from ${JSON.stringify(join(import.meta.dir, '../src/entrypoints/service-host.ts'))};
       const setup = (b) => b.onLoad({ filter: /word/ }, () => {
         const { stdout } = Bun.spawnSync(['pgrep', '-P', String(process.pid), '-f', 'buildHere']);
         console.log(stdout.toString().trim());
         return new Promise(() => {});
       });
       await buildBunProgram({
         entry: ${JSON.stringify(path('main.ts'))},
         outputPath: ${JSON.stringify(path('gone', 'program'))},
         plugins: [{ name: 'waits', setup }],
       });`,
    );
    const caller = Bun.spawn([process.execPath, script], { stdout: 'pipe', cwd: root });
    trackProcess(caller.pid);
    const { value } = await caller.stdout.getReader().read();
    const builder = Number(new TextDecoder().decode(value));
    trackProcess(builder);
    expect(builder).toBeGreaterThan(1);
    caller.kill('SIGKILL');
    await caller.exited;
    for (let turn = 0; turn < 400 && processAlive(builder); turn += 1)
      await Bun.sleep(50);
    expect(processAlive(builder)).toBe(false);
  }, 60_000);
});
