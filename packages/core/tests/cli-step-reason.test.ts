import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ToolShown } from '../src/contract/tool-shown';
import {
  type CliStepFailure,
  createCli,
  defineCliCommand,
  startCliStep,
} from '../src/entrypoints/cli';
import { AppError, type ErrorCodeMapping } from '../src/entrypoints/contract';
import { defineRuntimeTool } from '../src/entrypoints/tools';
import { shaped } from './support/narrow';
import { listenToSteps } from './support/steps-listener';

const SECRET = 'hunter-31337';

let dir: string;
let file: string;
let restore: () => void;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'step-reason-'));
  file = join(dir, 'steps.jsonl');
  restore = listenToSteps(file);
});
afterEach(() => {
  restore();
  rmSync(dir, { recursive: true, force: true });
});

const lines = () =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => shaped(JSON.parse(line), z.looseObject({ state: z.string() })));

const Login = z.object({
  shop: z.string().optional(),
  key: z.string().optional(),
  count: z.number().int().max(50).optional(),
  force: z.boolean().optional(),
  meta: z.record(z.string(), z.string()).optional(),
});

/** One command that fails as asked, native or of a mounted tool; what it printed and how its step ended. */
async function run(
  argv: string[],
  {
    fails = () => new Error('unused'),
    shown,
    mounted = false,
    errors,
  }: {
    fails?: (input: z.output<typeof Login>) => Error;
    shown?: ToolShown;
    mounted?: boolean;
    errors?: ErrorCodeMapping;
  } = {},
) {
  const operation = {
    name: 'login',
    description: 'Log in to a shop',
    input: Login,
    output: z.object({ rows: z.array(z.object({ name: z.string() })) }),
    ...(shown && { shown }),
  };
  let stderr = '';
  await createCli({
    name: 'shop',
    version: '1.0.0',
    ...(mounted
      ? {
          runtimeTools: [
            defineRuntimeTool({
              ...operation,
              identity: { serviceName: 'shop', action: 'login', method: 'POST' },
              expose: ['CLI'],
              handler: ({ input }) => {
                throw fails(input);
              },
            }),
          ],
          access: { open: 'remote' as const },
        }
      : {
          commands: [
            defineCliCommand({
              ...operation,
              handler: ({ input }) => {
                throw fails(input);
              },
            }),
          ],
        }),
    ...(errors && { errors }),
    argv: ['login', ...argv],
    stdout: () => undefined,
    stderr: (text) => {
      stderr += text;
    },
    exit: () => undefined,
  });
  return { stderr, end: lines().at(-1) };
}

describe.each([
  ['a native command', false],
  ['a mounted tool', true],
])('the reason of %s', (_name, mounted) => {
  test.each<[string, string[], string]>([
    ['an unknown option', ['--priorities', SECRET], 'Unknown option "--priorities"'],
    [
      'an unknown option with =',
      [`--prioritys=${SECRET}`],
      'Unknown option "--prioritys"',
    ],
    [
      'an unknown letter',
      [`-p${SECRET}`],
      'Unknown option "-p…": a short option is one letter, and its value follows after a space or "="',
    ],
    [
      'a word too many',
      ['--shop', 'a', '--key', 'b', '--count', '1', '--force', '--meta:={}', SECRET],
      'Unexpected positional argument',
    ],
    ['no number', ['--count', SECRET], '--count expects a whole number'],
    ['no whole number', ['--count', '31337.5'], '--count expects a whole number'],
    ['no yes or no', [`--force=${SECRET}`], '--force expects a boolean (true/false)'],
    ['no JSON', [`--meta:={${SECRET}`], '--meta expects valid JSON'],
    [
      'no file',
      [`--key@=/nowhere/${SECRET}`],
      '--key takes its value from a file that cannot be read',
    ],
    ['no value', ['--key'], '--key requires a value'],
    ['a wait nobody set up', ['--wait', '--key', SECRET], '--wait is not configured for'],
    [
      'a column nobody has',
      ['--table', 'nmae', '--key', SECRET],
      'no record carries the field "nmae"',
    ],
  ])('names what was wrong and no value: %s', async (_case, argv, reason) => {
    const { end, stderr } = await run(argv, { mounted });
    expect(end).toMatchObject({ state: 'refused', code: 'BAD_REQUEST' });
    expect(end?.reason).toStartWith(reason);
    // The same sentence the command prints, where that one quotes the value.
    expect(stderr).toContain(reason.split(' from a file')[0] ?? reason);
    expect(readFileSync(file, 'utf8')).not.toContain('31337');
  });

  test('a file that is no text is refused without its path', async () => {
    const path = join(dir, SECRET);
    writeFileSync(path, new Uint8Array([0xff, 0xfe, 0xff]));
    const { end } = await run([`--key@=${path}`], { mounted });
    expect(end?.reason).toBe('--key takes its value from a file that is not UTF-8 text');
  });

  test('a value the schema refuses is named by its field', async () => {
    const { end } = await run(['--count', '99', '--key', SECRET], { mounted });
    expect(end).toMatchObject({ state: 'refused', code: 'VALIDATION_ERROR' });
    expect(end?.reason).toContain('count');
    expect(end?.reason).toContain('50');
  });

  test('an error of the operation is told in one line of at most 200 characters', async () => {
    const fails = () =>
      new AppError('SHOP_CLOSED', {
        message: `The shop\n  is closed. ${'x'.repeat(300)}`,
        status: 409,
      });
    const { end } = await run(['--key', SECRET], { mounted, fails });
    expect(end).toMatchObject({ state: 'refused', code: 'SHOP_CLOSED' });
    expect(end?.reason).toStartWith('The shop is closed. xxx');
    expect(end?.reason).toHaveLength(200);
  });

  test('what broke is told as the caller may read it', async () => {
    const fails = () => new Error(`connect ${SECRET}@db failed`);
    const { end } = await run([], { mounted, fails });
    expect(end).toMatchObject({ state: 'failed', reason: 'Internal server error' });
    expect(readFileSync(file, 'utf8')).not.toContain('31337');
  });

  test('an error that the program hides is hidden here too', async () => {
    const { end, stderr } = await run([], {
      mounted,
      fails: () =>
        new AppError('SHOP_CLOSED', { message: 'closed by the bank', status: 409 }),
      errors: { redact: { SHOP_CLOSED: 'Not now' } },
    });
    expect(stderr).toContain('Not now');
    expect(end?.reason).toBe('Not now');
  });

  test.each<[string, string[], (value: string) => string]>([
    ['as it is', ['--key', SECRET], (key) => `The key ${key} is wrong`],
    ['in other letters', ['--key', SECRET], (key) => `KEY ${key.toUpperCase()} IS WRONG`],
    [
      'in an address',
      ['--key', `${SECRET} /+`],
      (key) => `GET /?key=${encodeURIComponent(key)} failed`,
    ],
    [
      'inside JSON',
      ['--key', `"${SECRET}"`],
      (key) => `Wrong: ${JSON.stringify({ key })}`,
    ],
    [
      'with its spaces gone',
      ['--key', ` ${SECRET} `],
      (key) => `The key ${key.trim()} is wrong`,
    ],
    ['in quotes', ['--key', '7'], (key) => `The pin "${key}" is wrong`],
  ])(
    'a text that quotes an argument %s is left out, and the code stays',
    async (_case, argv, message) => {
      const fails = ({ key = '' }: z.output<typeof Login>) =>
        new AppError('KEY_IS_WRONG', { message: message(key), status: 403 });
      const { end } = await run(argv, {
        mounted,
        fails,
        shown: { place: '{input.shop}' },
      });
      expect(end).toMatchObject({ state: 'refused', code: 'KEY_IS_WRONG' });
      expect(end).not.toHaveProperty('reason');
    },
  );

  test('an argument deep in a structure is looked for as well', async () => {
    const fails = () =>
      new AppError('KEY_IS_WRONG', {
        message: `The token ${SECRET} is wrong`,
        status: 403,
      });
    const { end } = await run([`--meta:={"token":"${SECRET}"}`], { mounted, fails });
    expect(end).toMatchObject({ code: 'KEY_IS_WRONG' });
    expect(end).not.toHaveProperty('reason');
  });

  test('an argument that the description shows may stand in it', async () => {
    const fails = ({ shop }: z.output<typeof Login>) =>
      new AppError('NO_SHOP', { message: `There is no shop "${shop}"`, status: 404 });
    const argv = ['--shop', 'north', '--count', '1'];
    const { end } = await run(argv, { mounted, fails, shown: { place: '{input.shop}' } });
    expect(end?.reason).toBe('There is no shop "north"');
    const { end: hidden } = await run(argv, { mounted, fails });
    expect(hidden).not.toHaveProperty('reason');
  });

  test('the action the description names may stand in it, and a word it does not know may not', async () => {
    const fails = () =>
      new AppError('NOT_HERE', { message: 'A watch is set where it runs', status: 409 });
    const shown: ToolShown = {
      action: { of: '{input.shop}', cases: { set: { effect: 'write' } } },
    };
    const { end } = await run(['--shop', 'set'], { mounted, fails, shown });
    expect(end).toMatchObject({ reason: 'A watch is set where it runs' });
    const { end: unknown } = await run(['--shop', 'runs'], { mounted, fails, shown });
    expect(unknown).toMatchObject({ code: 'NOT_HERE' });
    expect(unknown).not.toHaveProperty('reason');
  });

  test('a short value is looked for as a word and not inside another one', async () => {
    const fails = () =>
      new AppError('TOO_MANY', { message: 'At most 10 at a time', status: 409 });
    const { end } = await run(['--count', '1', '--key', 'tim'], { mounted, fails });
    expect(end?.reason).toBe('At most 10 at a time');
  });
});

describe('the reason of a program that reads its command line itself', () => {
  const end = (failure: CliStepFailure, input: object = {}) => {
    startCliStep({ program: { name: 'shop' }, operation: 'login', input }).fail(failure);
    return lines().at(-1);
  };

  test('is a text or a wording per language, and one that quotes an argument costs all', () => {
    const reason = { en: 'The shop is closed', de: 'Der Laden ist zu' };
    expect(end({ reason })).toMatchObject({ state: 'failed', code: null, reason });
    expect(
      end({ code: 'X', reason: { ...reason, de: `Falsch: ${SECRET}` } }, { key: SECRET }),
    ).not.toHaveProperty('reason');
  });

  test('an empty one, or none, is absent', () => {
    expect(end({ code: 'X', reason: ' \n' })).not.toHaveProperty('reason');
    expect(end({ code: 'X' })).not.toHaveProperty('reason');
  });

  test('an argument that cannot be read costs the reason and not the line', () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    const told = end({ code: 'X', reason: 'The shop is closed' }, loop);
    expect(told).toMatchObject({ state: 'failed', code: 'X' });
    expect(told).not.toHaveProperty('reason');
  });

  test('one that makes the line too long is left out, and the line is there', () => {
    const reason = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`l${index}`, '\u{1f512}'.repeat(200)]),
    );
    const told = end({ code: 'X', reason });
    expect(told).toMatchObject({ state: 'failed', code: 'X' });
    expect(told).not.toHaveProperty('reason');
  });
});
