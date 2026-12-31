import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ToolShown } from '../src/contract/tool-shown';
import {
  type CliCommandDefinition,
  createCli,
  defineCliCommand,
  type RuntimeToolDefinition,
  startCliStep,
} from '../src/entrypoints/cli';
import { AppError, defineContract } from '../src/entrypoints/contract';
import {
  defineMcpClientConnection,
  type McpConnectionCatalogEntry,
  mountConnections,
} from '../src/entrypoints/tools/connections';
import { MCP_SHOWN_META_KEY } from '../src/entrypoints/tools/mcp';
import { createImplement } from '../src/server/implement';
import { createMcpHandler } from '../src/tools/mcp/handler';
import { shaped } from './support/narrow';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';
import { listenToSteps, STEPS_ENV } from './support/steps-listener';

reapAfterEachTest();

const StepLine = z.looseObject({
  id: z.string(),
  at: z.iso.datetime(),
  state: z.enum(['running', 'succeeded', 'refused', 'failed']),
});

let dir: string;
let file: string;
let restore: () => void;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'steps-'));
  file = join(dir, 'steps.jsonl');
  restore = listenToSteps(file);
});
afterEach(() => {
  restore();
  rmSync(dir, { recursive: true, force: true });
});

const told = (path = file) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => shaped(JSON.parse(line), StepLine));

/** One command in this process: its answer, its exit code and the steps it told. */
async function run(
  given:
    | { commands: readonly CliCommandDefinition[] }
    | { runtimeTools: readonly RuntimeToolDefinition[] },
  argv: string[],
) {
  const out = { stdout: '', stderr: '', code: -1 };
  await createCli({
    name: 'shop-bot',
    title: 'Shop bot',
    version: '1.0.0',
    ...('commands' in given ? given : { ...given, access: { open: 'remote' as const } }),
    argv,
    stdout: (text) => {
      out.stdout += text;
    },
    stderr: (text) => {
      out.stderr += text;
    },
    exit: (code) => {
      out.code = code;
    },
  });
  return out;
}

const Bots = z.object({
  bots: z.array(z.object({ name: z.string(), city: z.string(), people: z.number() })),
});
const command = (shown: ToolShown | undefined, answer: z.output<typeof Bots>) =>
  defineCliCommand({
    name: 'bots',
    description: 'List bots',
    input: z.object({ city: z.string().optional() }),
    output: Bots,
    ...(shown && { shown }),
    handler: () => answer,
  });
const bots = (count: number, name = 'bot') => ({
  bots: Array.from({ length: count }, (_, index) => ({
    name: `${name} ${index}`,
    city: 'Yerevan',
    people: index,
  })),
});

/** The command in a process of its own, with exactly this environment. */
async function spawned(argv: string[], steps: string | undefined, nodeEnv?: string) {
  const { [STEPS_ENV]: _own, ...env } = process.env;
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'cli-steps.program.ts'), ...argv],
    {
      env: {
        ...env,
        ...(steps !== undefined && { [STEPS_ENV]: steps }),
        ...(nodeEnv !== undefined && { NODE_ENV: nodeEnv }),
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  trackProcess(child.pid);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code, pid: child.pid };
}

describe('two lines of one command', () => {
  test('say what was done, where, and what came of it', async () => {
    const shown: ToolShown = {
      name: { en: 'Bots', ru: 'Boty' },
      place: '{input.city}',
      main: '{output.bots.length}',
      result: {
        kind: 'list',
        items: '{output.bots}',
        item: {
          title: '{item.name}',
          note: '{item.city}',
          value: '{item.people}',
          brand: 'telegram',
        },
      },
    };
    const { code } = await run({ commands: [command(shown, bots(10))] }, [
      'bots',
      '--city',
      'Yerevan',
    ]);
    expect(code).toBe(0);
    const [start, end, ...more] = told();
    expect(more).toEqual([]);
    expect(start).toEqual({
      id: expect.any(String),
      at: expect.any(String),
      state: 'running',
      program: 'shop-bot',
      title: 'Shop bot',
      operation: 'bots',
      name: { en: 'Bots', ru: 'Boty' },
      place: 'Yerevan',
      pid: process.pid,
      parent: process.ppid,
    });
    expect(end).toEqual({
      id: start?.id ?? '',
      at: expect.any(String),
      state: 'succeeded',
      code: null,
      durationMs: expect.any(Number),
      place: 'Yerevan',
      main: 10,
      result: {
        kind: 'list',
        total: 10,
        items: bots(8).bots.map(({ name, city, people }) => ({
          title: name,
          note: city,
          value: people,
          brand: 'telegram',
        })),
      },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test('without a description they name the command and nothing of the call', async () => {
    await run({ commands: [command(undefined, bots(1, 'secret'))] }, [
      'bots',
      '--city',
      'hidden-place',
    ]);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('hidden-place');
    expect(text).not.toContain('secret');
    expect(told().map((line) => Object.keys(line))).toEqual([
      ['id', 'at', 'state', 'program', 'title', 'operation', 'pid', 'parent'],
      ['id', 'at', 'state', 'code', 'durationMs'],
    ]);
  });

  test('yes or no is told only by a name, and leaves its place to the next', async () => {
    const show = (on: boolean, main: ToolShown['main']) =>
      defineCliCommand({
        name: 'tv',
        description: 'Tells what the TV does',
        input: z.object({}),
        output: z.object({ on: z.boolean(), room: z.string() }),
        shown: { main },
        handler: () => ({ on, room: 'Den' }),
      });
    const playing = { of: '{output.on}', words: { true: 'Playing' } };
    await run({ commands: [show(true, playing)] }, ['tv']);
    expect(told().at(-1)?.main).toBe('Playing');
    await run({ commands: [show(false, playing)] }, ['tv']);
    expect(told().at(-1)).not.toHaveProperty('main');
    await run({ commands: [show(false, [playing, '{output.room}'])] }, ['tv']);
    expect(told().at(-1)?.main).toBe('Den');
  });

  test('the first of several values that says something is taken', async () => {
    const Device = z.object({
      device: z.object({ name: z.string() }).optional(),
      level: z.number().optional(),
    });
    const dim = (answer: z.output<typeof Device> | Error) =>
      defineCliCommand({
        name: 'dim',
        description: 'Dims a lamp',
        input: z.object({ id: z.string(), reset: z.boolean().optional() }),
        output: Device,
        shown: {
          place: ['{output.device.name}', '{input.id}'],
          main: [
            { value: '{output.level}', unit: '%' },
            { of: '{input.reset}', words: { true: { en: 'Reset' } } },
          ],
        },
        handler: () => {
          if (answer instanceof Error) throw answer;
          return answer;
        },
      });
    const known = { device: { name: 'Desk lamp' } };
    await run({ commands: [dim({ ...known, level: 40 })] }, ['dim', '--id', 'l-1']);
    await run({ commands: [dim(known)] }, ['dim', '--id', 'l-1', '--reset']);
    await run({ commands: [dim(new Error('away'))] }, ['dim', '--id', 'l-1']);
    const lines = told();
    expect(lines.map((line) => line.place)).toEqual([
      'l-1',
      'Desk lamp',
      'l-1',
      'Desk lamp',
      'l-1',
      'l-1',
    ]);
    expect(lines[1]).toMatchObject({ main: { value: 40, unit: '%' } });
    expect(lines[3]).toMatchObject({ main: { en: 'Reset' } });
    expect(lines[5]).not.toHaveProperty('main');
  });

  test('a main value made of what was asked is told from the start and with any end', async () => {
    const start = (main: ToolShown['main'], fails: boolean) =>
      defineCliCommand({
        name: 'start',
        description: 'Starts a program',
        input: z.object({ program: z.string() }),
        output: z.object({ pid: z.number() }),
        shown: { main },
        handler: () => {
          if (fails) throw new AppError('FORBIDDEN', { status: 403 });
          return { pid: 7 };
        },
      });
    const mains = async (main: ToolShown['main'], fails: boolean) => {
      await run({ commands: [start(main, fails)] }, ['start', '--program', 'mux']);
      return told()
        .slice(-2)
        .map((line) => line.main);
    };
    const asked: ToolShown['main'] = '{input.program}';
    expect(await mains(asked, false)).toEqual(['mux', 'mux']);
    expect(await mains(asked, true)).toEqual(['mux', 'mux']);
    expect(await mains({ en: 'Program {input.program}' }, true)).toEqual([
      { en: 'Program mux' },
      { en: 'Program mux' },
    ]);
    // One that names the answer, even beside what was asked, waits for it.
    const answered: ToolShown['main'] = ['{output.pid}', '{input.program}'];
    expect(await mains(answered, false)).toEqual([undefined, 7]);
    expect(await mains(answered, true)).toEqual([undefined, undefined]);
    // A word without a hole can be what was reached, so it waits too.
    expect(await mains('Started', false)).toEqual([undefined, 'Started']);
    expect(await mains('Started', true)).toEqual([undefined, undefined]);
  });

  test('a command of several actions is told by the one that was asked', async () => {
    const shots = defineCliCommand({
      name: 'shots',
      description: 'Pictures of the screen',
      input: z.object({
        action: z.enum(['list', 'capture', 'remove']),
        id: z.string().optional(),
      }),
      output: z.object({ path: z.string(), shots: z.array(z.string()) }),
      effect: 'write',
      shown: {
        name: 'Pictures',
        place: '{input.id}',
        action: {
          of: '{input.action}',
          cases: {
            list: {
              name: 'List pictures',
              effect: 'read',
              main: '{output.shots.length}',
              result: {
                kind: 'list',
                items: '{output.shots}',
                item: { title: '{item}' },
              },
            },
            capture: {
              name: 'Take a picture',
              result: { kind: 'media', type: 'image', path: '{output.path}' },
            },
          },
        },
      },
      handler: () => ({ path: '/pictures/3.png', shots: ['1.png', '2.png'] }),
    });
    for (const action of ['list', 'capture', 'remove'])
      await run({ commands: [shots] }, ['shots', '--action', action, '--id', 'desk']);
    const lines = told();
    expect(lines).toMatchObject([
      { name: 'List pictures', reads: true, place: 'desk' },
      { main: 2, place: 'desk', result: { kind: 'list', total: 2 } },
      { name: 'Take a picture', reads: false, place: 'desk' },
      {
        place: 'desk',
        result: { kind: 'media', type: 'image', path: '/pictures/3.png' },
      },
      { name: 'Pictures', reads: false, place: 'desk' },
      { state: 'succeeded', place: 'desk' },
    ]);
    // The command says `write`, and its description may still call the whole of it a read.
    const view: ToolShown = { ...shots.shown, effect: 'read' };
    await run({ commands: [{ ...shots, shown: view }] }, ['shots', '--action', 'remove']);
    expect(told().at(-2)).toMatchObject({ name: 'Pictures', reads: true });
    // An action without its own case takes nothing from another one.
    expect(lines[5]).not.toHaveProperty('result');
    expect(lines[5]).not.toHaveProperty('main');
  });

  test.each<[string, ToolShown['result'], unknown]>([
    [
      'numbers',
      { kind: 'numbers', items: [{ name: 'People', value: '{output.bots.1.people}' }] },
      { kind: 'numbers', items: [{ name: 'People', value: 1 }] },
    ],
    [
      'change',
      { kind: 'change', before: '{output.bots.0.name}', after: '{output.bots.1.name}' },
      { kind: 'change', before: 'bot 0', after: 'bot 1' },
    ],
    [
      'link',
      { kind: 'link', url: 'https://example.com/{output.bots.0.people}' },
      { kind: 'link', title: 'https://example.com/0', url: 'https://example.com/0' },
    ],
    [
      'media',
      { kind: 'media', type: 'image', path: '/pictures/{output.bots.0.city}.png' },
      { kind: 'media', type: 'image', path: '/pictures/Yerevan.png' },
    ],
    [
      'media by a name of its own',
      {
        kind: 'media',
        type: { of: '{output.bots.0.name}', words: { 'bot 0': 'video' } },
        url: 'https://example.com/{output.bots.0.people}',
      },
      { kind: 'media', type: 'video', url: 'https://example.com/0' },
    ],
    [
      'nothing for what is not to be looked at',
      {
        kind: 'media',
        type: { of: '{output.bots.0.name}', words: { 'bot 0': null } },
        url: 'https://example.com/0',
      },
      undefined,
    ],
    [
      'a value that is not there',
      { kind: 'link', url: '{output.bots.7.name}' },
      undefined,
    ],
  ])('the result can be %s', async (_name, result, expected) => {
    await run({ commands: [command({ result }, bots(2))] }, ['bots']);
    expect(told().at(-1)?.result).toEqual(expected);
  });

  test.each<[string, ToolShown['main'], unknown]>([
    ['a number stays a number', '{output.bots.1.people}', 1],
    ['a number among words is a word', '{output.bots.1.people} people', '1 people'],
    [
      'a number kept in other units',
      { value: '{output.bots.1.people}', unit: 'USD', scale: 0.000001 },
      { value: 0.000001, unit: 'USD' },
    ],
    [
      'an amount without the digits doubles add',
      { value: '3', unit: 'USD', scale: 0.1 },
      { value: 0.3, unit: 'USD' },
    ],
    [
      'a word that has no scale',
      { value: '{output.bots.1.city}', unit: 'USD', scale: 0.1 },
      undefined,
    ],
    [
      'a number with its unit',
      { value: '{output.bots.1.people}', unit: '{output.bots.1.city}' },
      { value: 1, unit: 'Yerevan' },
    ],
    [
      'an amount that came as a text keeps its digits',
      { value: '{output.bots.0.name}', unit: 'USD' },
      'bot 0 USD',
    ],
    [
      'an amount without a value',
      { value: '{output.bots.9.people}', unit: 'USD' },
      undefined,
    ],
    [
      'words per language',
      { en: 'People: {output.bots.1.people}', de: 'Personen: {output.bots.1.people}' },
      { en: 'People: 1', de: 'Personen: 1' },
    ],
    ['words per language over nothing', { en: 'First: {output.bots.9.name}' }, undefined],
    [
      'the name of a state',
      {
        of: '{output.bots.0.city}',
        words: { Yerevan: { en: 'At home', de: 'Zuhause' }, Paris: 'Away' },
      },
      { en: 'At home', de: 'Zuhause' },
    ],
    [
      'the name of a state that is a number',
      { of: '{output.bots.1.people}', words: { 1: 'One' } },
      'One',
    ],
    [
      'a state without a name is shown as it is',
      { of: '{output.bots.0.city}', words: { toString: 'never', Paris: 'Away' } },
      'Yerevan',
    ],
    ['the first of an empty list', '{output.bots.7.name}', undefined],
  ])('the main value: %s', async (_name, main, expected) => {
    await run({ commands: [command({ main }, bots(2))] }, ['bots']);
    expect(told().at(-1)?.main).toEqual(expected);
  });

  test('a long word is cut, a long address is whole or absent', async () => {
    const long = 'é'.repeat(500);
    const address = `https://example.com/${'a'.repeat(1000)}`;
    const shown = (url: string): ToolShown => ({
      main: '{output.bots.0.name}',
      result: { kind: 'link', title: '{output.bots.0.name}', url },
    });
    const answer = { bots: [{ name: long, city: 'x', people: 0 }] };
    await run({ commands: [command(shown(address), answer)] }, ['bots']);
    const cut = `${'é'.repeat(199)}…`;
    expect(told().at(-1)).toMatchObject({
      main: cut,
      result: { title: cut, url: address },
    });
    await run({ commands: [command(shown(`${address}${'b'.repeat(70_000)}`), answer)] }, [
      'bots',
    ]);
    expect(told().at(-1)).toMatchObject({ state: 'succeeded', main: cut });
    expect(told().at(-1)?.result).toBeUndefined();
  });

  test('no line is longer than 64 KB, and a list gives up rows for it', async () => {
    // Quotes and astral characters: what one character weighs in the file is the worst here.
    const heavy = bots(8, '"👩‍🚀"'.repeat(60));
    const words = Object.fromEntries(
      ['en', 'de', 'fr', 'es', 'it', 'nl'].map((language) => [language, '{item.name}']),
    );
    const shown: ToolShown = {
      result: {
        kind: 'list',
        items: '{output.bots}',
        item: { title: words, note: words, value: words },
      },
    };
    await run({ commands: [command(shown, heavy)] }, ['bots']);
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(
      Math.max(...lines.map((line) => Buffer.byteLength(line) + 1)),
    ).toBeLessThanOrEqual(64 * 1024);
    const result = shaped(
      told().at(-1)?.result,
      z.object({ total: z.number(), items: z.array(z.unknown()) }),
    );
    expect(result.total).toBe(8);
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.length).toBeLessThan(8);
  });
});

describe('how a command ended', () => {
  const failing = (error: () => unknown) =>
    defineCliCommand({
      name: 'fail',
      description: 'Fails',
      input: z.object({ count: z.number().optional() }),
      output: z.object({}),
      handler: () => {
        throw error();
      },
    });

  test.each<[string, () => unknown, string, string]>([
    [
      'a rule of the program',
      () => new AppError('BOT_NOT_YOURS', { message: 'no', status: 403 }),
      'refused',
      'BOT_NOT_YOURS',
    ],
    [
      'a missing object',
      () => new AppError('NOT_FOUND', { message: 'no' }),
      'refused',
      'NOT_FOUND',
    ],
    ['something broke', () => new Error('boom'), 'failed', 'INTERNAL_SERVER_ERROR'],
    [
      'a deadline',
      () => new AppError('TIMEOUT', { message: 'late' }),
      'failed',
      'TIMEOUT',
    ],
  ])('%s', async (_name, error, state, code) => {
    await run({ commands: [failing(error)] }, ['fail']);
    expect(told().map((line) => line.state)).toEqual([
      'running',
      shaped(state, StepLine.shape.state),
    ]);
    expect(told().at(-1)).toMatchObject({ code });
  });

  const Switch = z.object({ status: z.string(), reason: z.string().optional() });
  const switching = (answer: z.output<typeof Switch>, present?: () => string) =>
    defineCliCommand({
      name: 'switch',
      description: 'Switches a lamp',
      input: z.object({ lamp: z.string() }),
      output: Switch,
      shown: {
        main: '{output.status}',
        result: { kind: 'numbers', items: [{ name: 'Why', value: '{output.reason}' }] },
      },
      ...(present && { present }),
      exitCode: ({ reason }) => (reason === undefined ? 0 : 1),
      handler: () => answer,
    });

  test('an answer with an exit code is a failure, and the answer stays', async () => {
    const no = { status: 'Rejected', reason: 'The house is paused' };
    const done = await run({ commands: [switching({ status: 'On' })] }, [
      'switch',
      '--lamp',
      'desk',
    ]);
    const rejected = await run({ commands: [switching(no)] }, [
      'switch',
      '--lamp',
      'desk',
    ]);
    expect([done.code, rejected.code]).toEqual([0, 1]);
    const [, first, , second] = told();
    expect(first).toMatchObject({ state: 'succeeded', main: 'On' });
    expect(second).toMatchObject({
      state: 'failed',
      code: null,
      main: 'Rejected',
      result: { kind: 'numbers', items: [{ name: 'Why', value: no.reason }] },
    });
  });

  test('an answer that could not be printed is no success either', async () => {
    const broken = switching({ status: 'On' }, () => {
      throw new Error('no such column');
    });
    const { code } = await run({ commands: [broken] }, ['switch', '--lamp', 'desk']);
    expect(code).not.toBe(0);
    expect(told().at(-1)).toMatchObject({ state: 'failed', main: 'On' });
  });

  test('a refused command line is a refused step, and it still has both lines', async () => {
    const { code } = await run({ commands: [failing(() => new Error('boom'))] }, [
      'fail',
      '--cuont',
      '1',
    ]);
    expect(code).toBe(2);
    expect(told()).toMatchObject([
      { state: 'running', operation: 'fail' },
      { state: 'refused', code: 'BAD_REQUEST', reason: 'Unknown option "--cuont"' },
    ]);
  });

  test('help, a schema and a dry run are no steps', async () => {
    const commands = [command(undefined, bots(1))];
    for (const flag of ['--help', '--schema', '--dry-run'])
      await run({ commands }, ['bots', flag]);
    expect(existsSync(file)).toBe(false);
  });

  test('a command that keeps a server is no step, however it ends', async () => {
    const server = (serves: boolean) =>
      defineCliCommand({
        name: 'mcp',
        description: 'Answer an agent',
        input: z.object({ port: z.number().optional() }),
        serves,
        handler: ({ stderr }) => stderr('listening\n'),
      });
    const started = await run({ commands: [server(true)] }, ['mcp']);
    expect(started).toMatchObject({ code: 0, stderr: 'listening\n' });
    expect((await run({ commands: [server(true)] }, ['mcp', '--nope'])).code).toBe(2);
    expect(existsSync(file)).toBe(false);
    await run({ commands: [server(false)] }, ['mcp']);
    expect(told().map(({ state }) => state)).toEqual(['running', 'succeeded']);
  });

  test('a command that ends the process itself is told by its exit code', async () => {
    expect((await spawned(['leave', '--code', '0'], file)).code).toBe(0);
    expect((await spawned(['leave', '--code', '3'], file)).code).toBe(3);
    expect(told().map((line) => line.state)).toEqual([
      'running',
      'succeeded',
      'running',
      'failed',
    ]);
  });
});

describe('the command is the same whoever listens', () => {
  const cases = [['total', '--shop', 'north'], ['total', '--nope'], ['broken']];

  test('nobody listens, and nothing is written', async () => {
    await spawned(['total', '--shop', 'north'], undefined);
    expect(existsSync(file)).toBe(false);
  });

  test('a command that tests run is not what the agent did', async () => {
    const argv = ['total', '--shop', 'north'];
    const tested = await spawned(argv, file, 'test');
    expect(tested.code).toBe(0);
    process.env.NODE_ENV = 'test';
    startCliStep({ program: { name: 'shop' }, operation: 'orders list' }).succeed({});
    expect(existsSync(file)).toBe(false);

    // Any other place of the same command is told.
    await spawned(argv, file, 'production');
    expect(told().map(({ state }) => state)).toEqual(['running', 'succeeded']);
  });

  const places: [string, () => string][] = [
    ['the file can be written', () => file],
    ['its directory is not there', () => join(dir, 'nowhere', 'steps.jsonl')],
    ['it is a directory', () => dir],
    ['it is a device', () => '/dev/full'],
    ['the path is not absolute', () => 'steps.jsonl'],
    [
      'it is a link',
      () => {
        writeFileSync(join(dir, 'private'), 'untouched');
        symlinkSync(join(dir, 'private'), file);
        return file;
      },
    ],
  ];
  test.each(places)('%s', async (name, place) => {
    const path = place();
    const answers = await Promise.all(
      cases.map(async (argv) => {
        const [quiet, listened] = await Promise.all([
          spawned(argv, undefined),
          spawned(argv, path),
        ]);
        return [quiet, listened].map(({ pid: _pid, ...answer }) => answer);
      }),
    );
    for (const [quiet, listened] of answers) expect(listened).toEqual(quiet);
    expect(answers.map(([quiet]) => quiet?.code)).toEqual([0, 2, 1]);
    if (name === 'it is a link')
      expect(readFileSync(join(dir, 'private'), 'utf8')).toBe('untouched');
    if (path === file && name !== 'it is a link') expect(told()).toHaveLength(6);
  });

  test('a write that fails leaves the command alone', async () => {
    // A file size limit of nothing refuses the write itself, as a full disk does.
    const program = [process.execPath, join(import.meta.dir, 'cli-steps.program.ts')];
    const child = Bun.spawn(
      [
        'sh',
        '-c',
        'trap "" XFSZ; ulimit -f 0; exec "$@"',
        'sh',
        ...program,
        'total',
        '--shop',
        'x',
      ],
      { env: process.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    trackProcess(child.pid);
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ stdout, stderr, code }).toMatchObject(
      await spawned(['total', '--shop', 'x'], undefined).then(
        ({ pid: _pid, ...rest }) => rest,
      ),
    );
    expect(statSync(file).size).toBe(0);
  });

  test('a file nobody may write leaves the command alone', async () => {
    writeFileSync(file, '');
    chmodSync(file, 0o400);
    expect(
      await run({ commands: [command(undefined, bots(1))] }, ['bots']),
    ).toMatchObject({
      code: 0,
      stderr: '',
    });
  });

  test('a key and a signed link stay out of the file', async () => {
    const { stdout } = await spawned(
      ['total', '--shop', 'north', '--key', 'k-31337'],
      file,
    );
    expect(stdout).toContain('signature=k-31337');
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('31337');
    expect(text).not.toContain('signature');
    expect(told()).toMatchObject([{ place: 'north', reads: true }, { main: 5 }]);
  });

  test('ten commands at once tell twenty whole lines', async () => {
    const children = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        spawned(['total', '--shop', 'x'.repeat(index + 1)], file),
      ),
    );
    expect(children.map(({ code }) => code)).toEqual(Array.from({ length: 10 }, () => 0));
    const lines = told();
    expect(lines).toHaveLength(20);
    const pairs = Map.groupBy(lines, (line) => line.id);
    expect([...pairs.values()].map((pair) => pair.map((line) => line.state))).toEqual(
      Array.from({ length: 10 }, () => ['running', 'succeeded']),
    );
    expect(new Set(lines.flatMap((line) => (line.pid ? [line.pid] : [])))).toEqual(
      new Set(children.map(({ pid }) => pid)),
    );
  });
});

describe('a command that came from a server', () => {
  const contract = defineContract(
    { prefix: 'bots', scope: 'public' },
    {
      stats: {
        method: 'GET',
        path: '/:botId',
        desc: 'Bot statistics',
        output: z.object({ users: z.object({ total: z.number() }), secret: z.string() }),
        tool: {
          name: 'bot_stats',
          shown: {
            name: { en: 'Bot statistics' },
            place: '{input.botId}',
            main: '{output.users.total}',
          },
        },
      },
      remove: {
        method: 'DELETE',
        path: '/:botId',
        desc: 'Remove a bot',
        effect: 'write',
        output: z.object({ ok: z.boolean() }),
        tool: { name: 'bot_remove' },
      },
    },
  );
  const service = createImplement()(contract, {
    stats: () => ({ users: { total: 2849 }, secret: 's-31337' }),
    remove: () => {
      throw new AppError('BOT_IS_BUSY', { message: 'busy', status: 409 });
    },
  });
  const servers: { stop(force: boolean): unknown }[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
  });

  /** The commands of a CLI over a real server; the store keeps the catalog between two starts. */
  function mounted(list: (text: string) => string = (text) => text) {
    const handler = createMcpHandler({
      serverInfo: { name: 'bots', version: '1.0.0' },
      access: { open: 'local-operator' },
      auth: () => ({}),
      services: [service],
      security: { allowedHosts: ['127.0.0.1'] },
    });
    let listed = 0;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        const text = await request.text();
        const asked = text.includes('"tools/list"');
        if (asked) listed++;
        const answer = await handler.fetch(new Request(request, { body: text }));
        if (!asked) return answer;
        return new Response(list(await answer.text()), {
          status: answer.status,
          headers: { 'content-type': answer.headers.get('content-type') ?? '' },
        });
      },
    });
    servers.push(server);
    let kept: McpConnectionCatalogEntry | undefined;
    const connect = async () =>
      (
        await mountConnections([
          defineMcpClientConnection({
            name: 'bots',
            transport: { url: `http://127.0.0.1:${server.port}/mcp` },
            expose: ['CLI'],
            catalog: {
              load: () => kept,
              store: (entry) => {
                kept = JSON.parse(JSON.stringify(entry));
              },
            },
          }),
        ])
      ).tools;
    return { connect, listed: () => listed };
  }

  test('is told with the description its server declared, from the kept catalog too', async () => {
    const { connect, listed } = mounted();
    for (const _start of ['asks', 'remembers']) {
      const runtimeTools = await connect();
      const { code } = await run({ runtimeTools }, ['bot_stats', '--botId', 'shop']);
      expect(code).toBe(0);
    }
    expect(listed()).toBe(1);
    for (const at of [0, 2]) {
      expect(told().slice(at, at + 2)).toMatchObject([
        {
          operation: 'bot_stats',
          name: { en: 'Bot statistics' },
          place: 'shop',
          reads: true,
        },
        { state: 'succeeded', place: 'shop', main: 2849 },
      ]);
    }
    expect(readFileSync(file, 'utf8')).not.toContain('31337');
  });

  test('a rule of the server is a refusal, with the code of the server', async () => {
    const runtimeTools = await mounted().connect();
    await run({ runtimeTools }, ['bot_remove', '--botId', 'x']);
    expect(told()).toMatchObject([
      { state: 'running', operation: 'bot_remove' },
      { state: 'refused', code: 'BOT_IS_BUSY', reason: 'busy' },
    ]);
  });

  test.each<[string, (text: string) => string]>([
    [
      'names a value the answer does not have',
      (text) => text.replaceAll('{output.users.total}', '{output.nobody}'),
    ],
    [
      'is not a description at all',
      (text) =>
        text.replaceAll(`"${MCP_SHOWN_META_KEY}":{`, `"${MCP_SHOWN_META_KEY}":{"odd":1,`),
    ],
  ])(
    'a description that %s costs the description, not the command',
    async (_name, list) => {
      const runtimeTools = await mounted(list).connect();
      const { code } = await run({ runtimeTools }, ['bot_stats', '--botId', 'shop']);
      expect(code).toBe(0);
      const [start, end] = told();
      expect(start).toMatchObject({ state: 'running', operation: 'bot_stats' });
      expect(start).not.toHaveProperty('name');
      expect(end).toMatchObject({ state: 'succeeded' });
      expect(end).not.toHaveProperty('main');
    },
  );
});
