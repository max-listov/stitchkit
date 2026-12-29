import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { type CliStepOptions, startCliStep } from '../src/entrypoints/cli';
import { shaped } from './support/narrow';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';
import { listenToSteps, STEPS_ENV } from './support/steps-listener';

reapAfterEachTest();

let dir: string;
let file: string;
let restore: () => void;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'own-step-'));
  file = join(dir, 'steps.jsonl');
  restore = listenToSteps(file);
});
afterEach(() => {
  restore();
  rmSync(dir, { recursive: true, force: true });
});

const told = () =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => shaped(JSON.parse(line), z.looseObject({ state: z.string() })));

async function program(how: string, steps: string | undefined) {
  const { [STEPS_ENV]: _unset, ...env } = process.env;
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'cli-own-step.program.ts'), how, 'A-17'],
    {
      env: { ...env, ...(steps !== undefined && { [STEPS_ENV]: steps }) },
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
  return { stdout, stderr, code };
}

const options: CliStepOptions = {
  program: { name: 'shop' },
  operation: 'orders list',
  effect: 'read',
};

describe('a program that reads its command line itself', () => {
  test.each<[string, number, Record<string, unknown>]>([
    ['done', 0, { state: 'succeeded', code: null, main: 3 }],
    [
      'refused',
      4,
      { state: 'refused', code: 'ORDER_IS_SENT', reason: 'Order A-17 is already sent' },
    ],
    [
      'rejected',
      1,
      {
        state: 'refused',
        code: 'HOUSE_IS_PAUSED',
        main: 4,
        reason: { en: 'The house is paused', de: 'Das Haus pausiert' },
      },
    ],
    ['broken', 1, { state: 'failed', code: 'STORE_IS_AWAY' }],
    ['leaves', 5, { state: 'failed', code: null }],
    ['idle', 0, { state: 'succeeded', code: null }],
  ])('%s: two lines, and the program is the same', async (how, code, end) => {
    const [quiet, listened] = await Promise.all([
      program(how, undefined),
      program(how, file),
    ]);
    expect(listened).toEqual(quiet);
    expect(listened).toMatchObject({ code, stderr: '' });
    const lines = told();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      state: 'running',
      program: 'shop',
      title: 'Shop',
      operation: 'orders cancel',
      name: { en: 'Cancel an order' },
      reads: false,
      place: 'A-17',
    });
    expect(lines[1]).toMatchObject({ ...end, id: lines[0]?.id, place: 'A-17' });
    // The reason of `broken` quotes the key, which the description does not show.
    expect(lines[1]?.reason).toEqual(end.reason);
    expect(readFileSync(file, 'utf8')).not.toContain('31337');
  });

  test('without a description nothing of the call is told', () => {
    startCliStep({ ...options, input: { order: 'A-17' } }).succeed({ left: 3 });
    const [start, end] = told();
    expect(start).toMatchObject({ title: 'shop', operation: 'orders list', reads: true });
    expect(Object.keys(end ?? {}).sort()).toEqual([
      'at',
      'code',
      'durationMs',
      'id',
      'state',
    ]);
    expect(readFileSync(file, 'utf8')).not.toContain('A-17');
  });

  test('only the first end counts, and nothing listens to the process after it', () => {
    const listeners = process.listenerCount('exit');
    const step = startCliStep(options);
    step.fail({ code: 'TIMEOUT' });
    step.succeed();
    step.refuse();
    expect(told()).toMatchObject([
      { state: 'running' },
      { state: 'failed', code: 'TIMEOUT' },
    ]);
    expect(process.listenerCount('exit')).toBe(listeners);
  });

  test('a wrong description is an error, whoever listens', () => {
    delete process.env[STEPS_ENV];
    const list = { kind: 'list', items: 'orders', item: { title: '{item.id}' } } as const;
    expect(() => startCliStep({ ...options, shown: { result: list } })).toThrow(
      'CLI step "orders list": shown.result.items',
    );
    const shown = { main: '{output.lefft}' };
    // Without the schemas nobody knows what the answer has.
    startCliStep({ ...options, shown }).succeed({ left: 3 });
    expect(() =>
      startCliStep({
        ...options,
        shown,
        schemas: { output: z.object({ left: z.number() }) },
      }),
    ).toThrow('"{output.lefft}" leads to nothing');
    expect(existsSync(file)).toBe(false);
  });
});
