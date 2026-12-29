import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BunPlugin } from 'bun';
import {
  type BuildBunProgramOptions,
  buildBunProgram,
} from '../src/entrypoints/service-host';

/** Code that starts the thread `name` and answers what it said. */
const starts = (name: string) => `
  export const ask = () => new Promise((answer) => {
    const thread = new Worker(new URL('${name}', import.meta.url));
    thread.onmessage = ({ data }) => { answer(data); thread.terminate(); };
    thread.onerror = ({ message }) => answer('failed: ' + message);
  });`;
const says = (word: string) =>
  `import { mark } from '#shared'; postMessage(mark + ' ${word}');`;

describe('the threads of a program compiled by Bun', () => {
  let root = '';
  let project = '';
  const path = (...names: string[]) => join(project, ...names);
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-threads-')));
    project = join(root, 'fake-home', 'alice', 'app');
    const files = {
      'package.json': '{ "name": "app", "imports": { "#shared": "./src/shared.ts" } }',
      'node_modules/.keep': '',
      'src/shared.ts': `export const mark = 'heard';`,
      'src/ears/worker.ts': says('ears'),
      'src/eyes/worker.ts': says('eyes'),
      // The address apart from the start, as a module with more than one start has it.
      'src/eyes/start.ts': `const EYES = new URL(
        './worker.ts',
        import.meta.url,
      );
      ${starts('./worker.ts').replace("new URL('./worker.ts', import.meta.url)", 'EYES')}`,
      'src/hands/start.ts': starts('../ears/worker.ts'),
      'src/ears/start.ts': starts('./worker.ts'),
      'src/chain/first.ts': `${starts('./second.ts')} postMessage('first, ' + await ask());`,
      'src/chain/second.ts': says('second'),
      'src/chain/start.ts': starts('./first.ts'),
      'src/main.ts': `
        import { ask as ears } from './ears/start';
        import { ask as eyes } from './eyes/start';
        import { ask as hands } from './hands/start';
        import { ask as chain } from './chain/start';
        ${starts('./ears/worker.ts')}
        console.log((await Promise.all([ask(), ears(), eyes(), hands(), chain()])).join(' | '));
        process.exit(0);`,
      'cli/main.ts': `
        import { ask } from '../src/eyes/start';
        console.log(await ask());
        process.exit(0);`,
    };
    for (const [name, code] of Object.entries(files)) {
      mkdirSync(dirname(path(name)), { recursive: true });
      writeFileSync(path(name), code);
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const build = (name: string, options: Partial<BuildBunProgramOptions> = {}) =>
    buildBunProgram({
      ...{ entry: path('src/main.ts'), outputPath: join(root, 'out', name) },
      ...options,
    });
  /** Away from the sources, which a thread must not need. */
  const said = (command: string[], cwd = '/') => {
    const { stdout, stderr } = Bun.spawnSync(command, { cwd, env: {}, timeout: 20_000 });
    return `${stdout}${stderr}`.trim();
  };
  const ALL = 'heard ears | heard ears | heard eyes | heard ears | first, heard second';

  test('answer from the program as they do from the sources', async () => {
    const seen = new Set<string>();
    const watcher = watch(project, (_, name) => {
      if (name?.endsWith('.bun-build')) seen.add(name);
    });
    const previous = process.cwd();
    try {
      expect(said([process.execPath, path('src/main.ts')], project)).toBe(ALL);
      process.chdir(project);
      const plain = await build('plain');
      const small = await build('small', {
        bytecode: true,
        splitting: true,
        minify: true,
      });
      for (const program of [plain, small]) {
        expect(said([program.path])).toBe(ALL);
        expect(readFileSync(program.path).includes('fake-home/alice')).toBe(false);
        expect(program.inputs).toContain(path('src/chain/second.ts'));
      }
      const again = await build('again/plain');
      expect(readFileSync(again.path).equals(readFileSync(plain.path))).toBe(true);
      expect([...seen]).toEqual([]);
    } finally {
      process.chdir(previous);
      watcher.close();
    }
  }, 60_000);

  test('may stand outside the folder of the entry', async () => {
    const { path: program } = await build('outside', { entry: path('cli/main.ts') });
    expect(said([program])).toBe('heard eyes');
    expect(readFileSync(program).includes('fake-home/alice')).toBe(false);
  }, 60_000);

  test('are refused when a plugin makes the code that starts one', async () => {
    const made: BunPlugin = {
      name: 'made',
      setup(builder) {
        builder.onLoad({ filter: /eyes\/start\.ts$/ }, ({ path: file }) => ({
          contents: readFileSync(file, 'utf8'),
          loader: 'ts',
        }));
      },
    };
    const refused = build('made', { plugins: [made] });
    await expect(refused).rejects.toMatchObject({ code: 'COMPILE_FAILED' });
    await expect(refused).rejects.toThrow(path('src/eyes/start.ts'));
  }, 60_000);
});
