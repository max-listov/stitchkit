/** `--field@=FILE` takes a value from a file, on every command and in every projection of the parser. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  type CliConfig,
  createCli,
  defineCliCommand,
  extractCliGlobalOptions,
  parseCliArgs,
  scanCliInvocation,
} from '../src/entrypoints/cli';
import {
  ALL_OPERATION_ORIGINS,
  mountOperationOrigins,
  type OperationOrigin,
} from './support/operation-origins';
import { runCliSurface } from './support/operation-transports';

const input = z.object({
  source: z.string().optional(),
  tags: z.array(z.string()).optional(),
  limit: z.number().optional(),
  verbose: z.boolean().optional(),
  options: z
    .object({ note: z.string().optional(), deep: z.boolean().optional() })
    .optional(),
});

let folder: string;
let seen: unknown[] = [];
const file = (name: string, content: string | Uint8Array): string => {
  const path = join(folder, name);
  writeFileSync(path, content);
  return path;
};
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'stitchkit-cli-value-'));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));
beforeEach(() => {
  seen = [];
});

const page = defineCliCommand({
  name: 'page',
  description: 'Write a page',
  input,
  handler: ({ input: given }) => {
    seen.push(given);
  },
});

async function run(argv: string[], extra: Partial<CliConfig> = {}) {
  let out = '';
  let err = '';
  let code = -1;
  await createCli({
    name: 'ops',
    version: '1.0.0',
    commands: [page],
    access: { open: 'local-operator' },
    argv,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    exit: (value) => {
      code = value;
    },
    stdin: async () => null,
    ...extra,
  });
  return { out, err, code };
}

describe('a value from a file', () => {
  let mounted: Awaited<ReturnType<typeof mountOperationOrigins>>;
  beforeAll(async () => {
    mounted = await mountOperationOrigins({
      serviceName: 'values',
      specs: [
        {
          name: 'served',
          description: 'One operation of every origin',
          method: 'POST',
          input,
          output: z.object({ ok: z.boolean() }),
          handler: (given) => {
            seen.push(given);
            return { ok: true };
          },
        },
      ],
    });
  });
  afterAll(() => mounted.close());

  test.each(ALL_OPERATION_ORIGINS)(
    'origin %s gets the text of the file, all of it',
    async (origin: OperationOrigin) => {
      const surface = mounted.byOrigin.get(origin);
      if (!surface) throw new Error(`missing mounted origin ${origin}`);
      const command = surface.commandName('served');
      // An OpenAPI operation keeps its request body in a field of its own.
      const field = origin === 'discovered-openapi' ? 'body.' : '';
      const text = `\uFEFF<p class="a">'@' $HOME\\n</p>\r\n${'€'.repeat(300_000)}\n\n`;
      const options = file('options.json', '{"deep":true,"note":"007"}');
      const answer = await runCliSurface(surface, [
        command,
        `--${field}source@=${file('scene.html', text)}`,
        `--${field}options:@=${options}`,
      ]);
      expect(answer.err).toBe('');
      expect(answer.code).toBe(0);
      expect(seen).toEqual([{ source: text, options: { deep: true, note: '007' } }]);

      const help = await runCliSurface(surface, [command, '--help']);
      expect(help.out).toContain('--field@=FILE');
    },
  );

  test('the mark stands in the name, so a value that begins with @ is text', async () => {
    for (const argv of [['--source', '@anna'], ['--source=@anna'], ['--source', '@=x']])
      expect((await run(['page', ...argv])).code).toBe(0);
    expect(seen).toEqual([{ source: '@anna' }, { source: '@anna' }, { source: '@=x' }]);
  });

  test('an array element, a leaf of an object and a number', async () => {
    const answer = await run([
      'page',
      '--tags',
      'first',
      `--tags@=${file('tag', 'second')}`,
      `--options.note@=${file('note', '007')}`,
      `--limit@=${file('limit', '5')}`,
    ]);
    expect(answer.err).toBe('');
    expect(seen).toEqual([
      { tags: ['first', 'second'], options: { note: '007' }, limit: 5 },
    ]);
  });

  test('a declared name that ends in the mark keeps its literal meaning', () => {
    const literal = z.object({ 'at@': z.string().optional() });
    expect(parseCliArgs(['--at@=x'], literal).toolArgs).toEqual({ 'at@': 'x' });
  });

  test('nothing is read after --', () => {
    const line = ['--', '--source@=/nowhere'];
    expect(parseCliArgs(line, input).toolArgs).toEqual({ source: '--source@=/nowhere' });
  });

  test('a passthrough option and an option of the application take it too', async () => {
    const path = file('model', 'flux');
    const globalOptions = z.object({ profile: z.string().optional() });
    const lifted = extractCliGlobalOptions([`--profile@=${path}`, 'page'], globalOptions);
    expect(lifted).toMatchObject({ argv: ['page'], globals: { profile: 'flux' } });
    expect(
      scanCliInvocation([`--profile@=${path}`, 'page'], { appGlobals: globalOptions })
        .globals,
    ).toEqual({ profile: 'flux' });
    expect(
      parseCliArgs([`--x@=${path}`], input, { allowUnknown: true }).toolArgs,
    ).toEqual({
      x: 'flux',
    });
    expect(
      parseCliArgs([`--x.y@=${path}`], input, { allowUnknown: true }).toolArgs,
    ).toEqual({ x: { y: 'flux' } });
  });
});

describe('a line that cannot take its value runs nothing', () => {
  test.each<[string, () => string[], string]>([
    ['no such file', () => ['--source@=/nowhere/s3cret'], 'no such file'],
    ['an empty path', () => ['--source@='], '--source@= requires the path of a file'],
    [
      'a directory',
      () => [`--source@=${folder}`],
      '--source takes its value from a file',
    ],
    [
      'bytes that are not UTF-8',
      () => [`--source@=${file('bytes', new Uint8Array([0x61, 0xff]))}`],
      'is not UTF-8 text',
    ],
    [
      'text that is not JSON',
      () => [`--options:@=${file('broken', '{s3cret')}`],
      '--options expects valid JSON',
    ],
    [
      'text that is not a number',
      () => [`--limit@=${file('word', 's3cret')}`],
      '--limit expects number, and the text of its file is not one',
    ],
    [
      'a boolean',
      () => [`--verbose@=${file('yes', 'true')}`],
      '--verbose expects a boolean',
    ],
    ['an option of the framework', () => ['--json@=x'], '--json is a framework option'],
    [
      'two values for one option',
      () => ['--source', 'a', `--source@=${file('two', 'b')}`],
      '--source was passed 2 times',
    ],
  ])('%s', async (_what, options, message) => {
    const { out, err, code } = await run(['page', ...options()]);
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).toContain(message);
    expect(err.replace('/nowhere/s3cret', '')).not.toContain('s3cret');
    expect(seen).toEqual([]);
  });

  test('a file over the limit is refused by its size', async () => {
    const path = file('huge', '');
    truncateSync(path, 16 * 1024 * 1024 + 1);
    expect((await run(['page', `--source@=${path}`])).err).toContain('exceeds');
    expect(seen).toEqual([]);
  });

  test('a mistyped name is refused before its file is looked for', async () => {
    const { err } = await run(['page', '--sorce@=/nowhere']);
    expect(err).toContain('Unknown option "--sorce". Did you mean "--source"?');
  });

  test('help is answered without the file', async () => {
    const { code, out } = await run(['page', '--source@=/nowhere', '--help']);
    expect(code).toBe(0);
    expect(out).toContain('Usage: ops page');
  });

  test('a path from the home folder is found there, and `~` elsewhere is a name', () => {
    file('at-home.json', '{"note":"home"}');
    mkdirSync(join(folder, '~'));
    file('~/named', 'a folder of that name');
    file('a~', 'the end of a name');
    const cli = join(import.meta.dir, '../src/entrypoints/cli.ts');
    const { stdout, stderr } = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `import { parseCliArgs } from ${JSON.stringify(cli)};
import { z } from 'zod';
const options = z.object({ note: z.string() });
const input = z.object({ options, text: z.string(), named: z.string(), end: z.string() });
console.log(JSON.stringify(parseCliArgs(process.argv.slice(1), input).toolArgs));`,
        '--',
        ...['--options:@=~/at-home.json', '--text@=~/at-home.json'],
        ...['--named@=./~/named', '--end@=a~'],
      ],
      {
        cwd: folder,
        env: {
          ...process.env,
          HOME: folder,
          NODE_PATH: join(import.meta.dir, '../node_modules'),
        },
      },
    );
    expect(stderr.toString()).toBe('');
    expect(JSON.parse(stdout.toString())).toEqual({
      ...{ options: { note: 'home' }, text: '{"note":"home"}' },
      ...{ named: 'a folder of that name', end: 'the end of a name' },
    });
  });

  test('a path is relative to the folder the command runs in', async () => {
    mkdirSync(join(folder, 'inside'), { recursive: true });
    file('inside/a.txt', 'here');
    const child = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `const { parseCliArgs } = await import(${JSON.stringify(
          join(import.meta.dir, '../src/entrypoints/cli.ts'),
        )});
        const { z } = await import('zod');
        console.log(parseCliArgs(['--source@=a.txt'], z.object({ source: z.string() })).toolArgs.source)`,
      ],
      {
        cwd: join(folder, 'inside'),
        env: { ...process.env, NODE_PATH: join(import.meta.dir, '../node_modules') },
      },
    );
    expect(child.stdout.toString()).toBe('here\n');
  });
});

describe('--dry-run', () => {
  const Plan = z.object({ sent: z.array(z.string()), applied: z.boolean() });
  const answered = (applied: boolean) => ({ sent: ['a.html'], applied });
  const push = defineCliCommand({
    name: 'push',
    description: 'Send the pages',
    input: z.object({ folder: z.string() }),
    output: Plan,
    handler: () => {
      seen.push('handler');
      return answered(true);
    },
    dryRun: () => {
      seen.push('plan');
      return answered(false);
    },
    exitCode: ({ applied }) => (applied ? 0 : 3),
  });

  test('a command with a plan answers with it, by its own schema and exit code', async () => {
    const commands = [push];
    const plan = await run(['push', 'pages', '--dry-run', '--json'], { commands });
    expect(plan).toEqual({
      out: '{"sent":["a.html"],"applied":false}\n',
      err: '',
      code: 3,
    });
    expect(seen).toEqual(['plan']);
    expect((await run(['push', 'pages'], { commands })).code).toBe(0);
    expect(seen).toEqual(['plan', 'handler']);
    expect((await run(['push', '--help'], { commands })).out).toContain(
      '--dry-run answers with the plan of this command',
    );
  });

  test('a plan that fails is a failure, and the handler does not run instead', async () => {
    const broken = defineCliCommand({
      ...push,
      dryRun: () => {
        throw new Error('no connection');
      },
    });
    const answer = await run(['push', 'pages', '--dry-run'], { commands: [broken] });
    expect(answer.code).not.toBe(0);
    expect(answer.out).toBe('');
    expect(seen).toEqual([]);
  });

  test('a command that prints for itself prints its plan', async () => {
    const printing = defineCliCommand({
      name: 'clean',
      description: 'Delete old pages',
      input: z.object({}),
      handler: () => {
        seen.push('handler');
      },
      dryRun: ({ stdout }) => stdout('would delete 2\n'),
    });
    expect(await run(['clean', '--dry-run'], { commands: [printing] })).toEqual({
      out: 'would delete 2\n',
      err: '',
      code: 0,
    });
    expect(seen).toEqual([]);
  });

  test('without a plan it prints the arguments that were read, as before', async () => {
    const answer = await run(['page', '--source', 'a', '--dry-run']);
    expect(JSON.parse(answer.out)).toEqual({ command: 'page', args: { source: 'a' } });
    expect((await run(['page', '--help'])).out).not.toContain('plan of this command');
    expect(seen).toEqual([]);
  });
});
