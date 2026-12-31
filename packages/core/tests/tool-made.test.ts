/** What a program made: read from the answer, told in the step, and never at the cost of the line. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  type ToolShown,
  ToolShownSchema,
  toolShownIssue,
} from '../src/contract/tool-shown';
import { createCli, startCliStep } from '../src/entrypoints/cli';
import { defineContract } from '../src/entrypoints/contract';
import { ValueSchema } from '../src/entrypoints/fields';
import { describeToolCall } from '../src/entrypoints/tools/contract';
import { createImplement } from '../src/server/implement';
import { joinedMade } from '../src/tools/call-made';
import { shaped } from './support/narrow';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';
import { listenToSteps, STEPS_ENV } from './support/steps-listener';

reapAfterEachTest();

let directory: string;
let steps: string;
let restore: () => void;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'made-'));
  steps = join(directory, 'steps.jsonl');
  restore = listenToSteps(steps);
});
afterEach(() => {
  restore();
  rmSync(directory, { recursive: true, force: true });
});

const Line = z.looseObject({
  state: z.string(),
  made: z
    .array(z.looseObject({ ref: z.string(), values: z.record(z.string(), ValueSchema) }))
    .optional(),
  madeMore: z.number().optional(),
});
const told = () =>
  readFileSync(steps, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => shaped(JSON.parse(line), Line));

const STATES = { CUTTING: 'running', DONE: 'succeeded', BROKEN: 'failed' } as const;
const Part = z.object({
  id: z.string(),
  status: z.enum(['CUTTING', 'DONE', 'BROKEN']),
  micros: z.number().optional(),
  dose: z.string().optional(),
  steel: z.string().optional(),
  maker: z.string().optional(),
  fit: z.enum(['ok', 'loose']).optional(),
  due: z.string().optional(),
  began: z.number().optional(),
  ended: z.string().optional(),
  error: z.string().optional(),
  after: z.array(z.string()).optional(),
  files: z
    .array(z.object({ path: z.string().optional(), url: z.string(), width: z.number() }))
    .optional(),
});
const Input = z.object({
  note: z.string(),
  drawing: z.union([z.string(), z.array(z.string())]).optional(),
  tolerance: z.number().optional(),
  key: z.string().optional(),
});
/** A lathe: nothing in it is a model, a prompt or a price of a picture. */
const shown: ToolShown = {
  made: {
    ref: '{output.id}',
    refScope: 'global',
    state: { of: '{output.status}', words: STATES },
    error: '{output.error}',
    startedAt: '{output.began}',
    endedAt: '{output.ended}',
    values: {
      steel: {
        type: 'text',
        name: { en: 'Steel', de: 'Stahl' },
        value: '{output.steel}',
        brand: '{output.maker}',
      },
      note: { type: 'text', from: true, value: '{input.note}' },
      tolerance: { type: 'number', value: '{input.tolerance}', unit: 'mm' },
      cost: {
        type: 'money',
        value: { amount: '{output.micros}', currency: 'USD', scale: '0.000001' },
        unit: '{output.dose}',
      },
      due: { type: 'date', value: '{output.due}' },
      fit: {
        type: 'choice',
        of: '{output.fit}',
        words: { ok: { en: 'Fits', de: 'Passt' } },
        tones: { ok: 'ready' },
      },
      drawing: {
        type: 'file',
        from: true,
        value: [{ each: '{input.drawing}', path: '{file}' }],
      },
      part: {
        type: 'file',
        value: [
          {
            each: '{output.files}',
            path: '{file.path}',
            url: '{file.url}',
            width: '{file.width}',
          },
        ],
      },
      after: { type: 'relation', value: ['{output.after}'] },
    },
  },
};
const madeBy = (input: object, answer: object, description: ToolShown = shown) =>
  describeToolCall(
    { shown: description },
    { input, answer: { structuredContent: answer, content: [] } },
  )?.made;
const valuesBy = (input: object, answer: object) =>
  madeBy({ note: 'n', ...input }, { id: 't', status: 'DONE', ...answer })?.[0]?.values;

describe('what the answer of a call says was made', () => {
  test('one work has its values, each with its type, in the order of the description', () => {
    const made = madeBy(
      {
        note: 'for a shaft',
        drawing: ['a.step', 'b.step'],
        tolerance: 0.2,
        key: 'k-31337',
      },
      {
        id: 'p-1',
        status: 'DONE',
        micros: 2_553_600,
        steel: 'C45',
        maker: 'acme',
        fit: 'ok',
        due: '2027-01-20',
        began: 1_767_139_200_000,
        ended: '2025-12-31T04:00:40+04:00',
        after: ['q7b2t5ex'],
        files: [{ path: 'out/1.stl', url: 'https://files.example/1.stl', width: 1024 }],
      },
    );
    expect(made).toEqual([
      {
        ref: 'p-1',
        refScope: 'global',
        state: 'succeeded',
        startedAt: '2025-12-31T00:00:00.000Z',
        // The offset of the program stays: the day it was there is known by it.
        endedAt: '2025-12-31T04:00:40+04:00',
        values: {
          steel: {
            type: 'text',
            name: { en: 'Steel', de: 'Stahl' },
            value: 'C45',
            brand: 'acme',
          },
          note: { type: 'text', from: true, value: 'for a shaft' },
          tolerance: { type: 'number', value: 0.2, unit: 'mm' },
          cost: { type: 'money', value: { amount: '2.5536', currency: 'USD' } },
          due: { type: 'date', value: '2027-01-20' },
          fit: {
            type: 'choice',
            value: 'ok',
            text: { en: 'Fits', de: 'Passt' },
            tone: 'ready',
          },
          drawing: {
            type: 'file',
            from: true,
            value: [{ path: 'a.step' }, { path: 'b.step' }],
          },
          part: {
            type: 'file',
            value: [
              { path: 'out/1.stl', url: 'https://files.example/1.stl', width: 1024 },
            ],
          },
          after: { type: 'relation', value: ['q7b2t5ex'] },
        },
      },
    ]);
    expect(Object.keys(made?.[0]?.values ?? {})).toEqual([
      ...['steel', 'note', 'tolerance', 'cost', 'due', 'fit', 'drawing', 'part', 'after'],
    ]);
    for (const value of Object.values(made?.[0]?.values ?? {}))
      expect(ValueSchema.safeParse(value).success).toBe(true);
  });

  test('what is not known is absent, and nothing is zero', () => {
    expect(madeBy({ note: 'n' }, { id: 'p-1', status: 'CUTTING', micros: 0 })).toEqual([
      {
        ref: 'p-1',
        refScope: 'global',
        state: 'running',
        values: {
          note: { type: 'text', from: true, value: 'n' },
          cost: { type: 'money', value: { amount: '0', currency: 'USD' } },
        },
      },
    ]);
    // A state nobody named is not guessed, and a work without its name is none.
    const [odd] = madeBy({ note: 'n' }, { id: 'p-1', status: 'PAUSED' }) ?? [];
    expect(odd).toBeDefined();
    expect(odd).not.toHaveProperty('state');
    expect(madeBy({ note: 'n' }, { status: 'DONE' })).toBeUndefined();
  });

  test('money is multiplied exactly, and a price for each says for what', () => {
    expect(valuesBy({}, { micros: 67_500 })?.cost).toMatchObject({
      value: { amount: '0.0675' },
    });
    expect(valuesBy({}, { micros: 1.1 })?.cost).toMatchObject({
      value: { amount: '0.0000011' },
    });
    expect(valuesBy({}, { micros: 15_000, dose: 'min' })?.cost).toEqual({
      type: 'money',
      value: { amount: '0.015', currency: 'USD' },
      unit: 'min',
    });
  });

  test('a word without a name and a tone is still told', () => {
    expect(valuesBy({}, { fit: 'loose' })?.fit).toEqual({
      type: 'choice',
      value: 'loose',
    });
  });

  test('a file is a path, an address or several of them, and never the bytes', () => {
    const drawing = (given: unknown) => valuesBy({ drawing: given }, {})?.drawing;
    expect(drawing('a.png')).toMatchObject({ value: [{ path: 'a.png' }] });
    expect(
      drawing(['https://files.example/a.png', 'data:image/png;base64,AAAA']),
    ).toMatchObject({ value: [{ url: 'https://files.example/a.png' }] });
    expect(drawing('data:image/png;base64,AAAA')).toBeUndefined();
  });

  test('a command that makes several says each', () => {
    const several: ToolShown = {
      made: {
        each: '{output.parts}',
        ref: '{item.id}',
        state: 'succeeded',
        values: {
          note: { type: 'text', value: ['{item.note}', '{input.note}'] },
          files: { type: 'file', value: [{ each: '{item.files}', url: '{file}' }] },
        },
      },
    };
    const files = ['https://files.example/1', 'https://files.example/2'];
    const parts = [{ id: 'a', files }, { id: 'b', note: 'its own' }, { note: 'no name' }];
    expect(madeBy({ note: 'for all' }, { parts }, several)).toEqual([
      {
        ref: 'a',
        state: 'succeeded',
        values: {
          note: { type: 'text', value: 'for all' },
          files: { type: 'file', value: files.map((url) => ({ url })) },
        },
      },
      {
        ref: 'b',
        state: 'succeeded',
        values: { note: { type: 'text', value: 'its own' } },
      },
    ]);
  });
});

describe('a description that could never say it is refused', () => {
  const { made } = shown;
  if (made === undefined) throw new Error('the description under test has it');
  const issue = (more: object, values: object = {}) => {
    const read = ToolShownSchema.safeParse({
      made: { ...made, ...more, values: { ...made.values, ...values } },
    });
    return read.success
      ? toolShownIssue(read.data, {
          input: [Input],
          output: Part.extend({ parts: z.array(Part) }),
        })
      : z.prettifyError(read.error);
  };
  test('and a right one is not', () => {
    expect(issue({})).toBeUndefined();
    expect(issue({ each: '{output.parts}', ref: '{item.id}' })).toBeUndefined();
  });
  test.each<[string, object, object, string]>([
    [
      'a hole to nothing',
      {},
      { x: { type: 'text', value: '{input.no}' } },
      'made.values.x.value',
    ],
    [
      'an amount',
      {},
      { x: { type: 'money', value: { amount: '{output.no}', currency: 'USD' } } },
      'made.values.x.value.amount',
    ],
    [
      'a unit',
      {},
      { x: { type: 'number', value: '1', unit: '{output.no}' } },
      'made.values.x.unit',
    ],
    [
      'words',
      {},
      { x: { type: 'date', value: '1', text: '{output.no}' } },
      'made.values.x.text',
    ],
    [
      'a relation',
      {},
      { x: { type: 'relation', value: ['{output.no}'] } },
      'made.values.x.value',
    ],
    [
      'a tone for a word that never comes',
      {},
      { x: { type: 'choice', of: '{output.fit}', tones: { okk: 'ready' } } },
      '"{output.fit}" is never "okk"',
    ],
    [
      'a type nobody knows',
      {},
      { x: { type: 'link', value: 'a' } },
      'made.values.x.type',
    ],
    ['a key that is a number', {}, { 10: { type: 'text', value: 'a' } }, 'made.values'],
    [
      'a state without its name',
      { state: { of: '{output.status}', words: { DONE: 'succeeded' } } },
      {},
      '"CUTTING" is not one of running',
    ],
    ['works that are no list', { each: '{output.id}' }, {}, 'made.each'],
    ['a row outside of a list', { ref: '{item.id}' }, {}, 'made.ref'],
    [
      'a file without a place',
      {},
      { x: { type: 'file', value: [{ mediaType: 'image/png' }] } },
      'made.values.x.value.0',
    ],
    [
      'a file field that is none',
      {},
      { x: { type: 'file', value: [{ each: '{output.files}', path: '{file.name}' }] } },
      'made.values.x.value.0.path',
    ],
    ['a field of the form that is gone', { prompt: '{input.note}' }, {}, 'prompt'],
  ])('%s', (_, more, values, words) => {
    expect(issue(more, values)).toContain(words);
  });
});

/** The commands of a program that starts a work, waits for it and fetches it. */
async function lathe(...argv: string[]) {
  const named: ToolShown = {
    made: {
      ref: '{output.id}',
      state: { of: '{output.status}', words: STATES },
      startedAt: '{output.ended}',
      values: {
        cost: {
          type: 'money',
          value: { amount: '{output.micros}', currency: 'USD', scale: '0.000001' },
        },
        part: {
          type: 'file',
          value: [{ each: '{output.files}', path: '{file.path}' }],
        },
      },
    },
  };
  const contract = defineContract(
    { prefix: 'parts', scope: 'public' },
    {
      cut: {
        method: 'POST',
        path: '/',
        desc: 'Cut a part',
        expose: ['CLI'],
        input: Input,
        output: Part,
        tool: { name: 'cut', shown },
      },
      wait: {
        method: 'GET',
        path: '/:id/wait',
        desc: 'Wait for a part',
        expose: ['CLI'],
        params: z.object({ id: z.string() }),
        output: Part,
        tool: { name: 'wait', shown: named },
      },
      fetch: {
        method: 'GET',
        path: '/:id/file',
        desc: 'Fetch a part',
        expose: ['CLI'],
        params: z.object({ id: z.string() }),
        output: Part,
        tool: { name: 'fetch', shown: named },
      },
    },
  );
  const file = { url: 'https://files.example/1.stl', width: 8 };
  const done = { id: 'p-1', status: 'DONE' as const, micros: 18, ended: '2026-01-02' };
  const service = createImplement()(contract, {
    cut: () => ({ id: 'p-1', status: 'CUTTING' as const, steel: 'C45', began: 0 }),
    wait: () => done,
    fetch: () => ({ ...done, files: [{ ...file, path: 'out/1.stl' }] }),
  });
  await createCli({
    name: 'lathe',
    version: '1.0.0',
    services: [service],
    access: { open: 'local-operator' },
    argv,
    commandSettings: {
      cut: {
        wait: {
          tool: 'wait',
          poll: (result) => ({ id: Part.parse(result).id }),
          done: (result) => Part.parse(result).status === 'DONE',
          backoff: [0.001],
        },
      },
    },
    stdout: () => undefined,
    stderr: () => undefined,
    exit: () => undefined,
  });
  return told().at(-1);
}

describe('what a step says was made', () => {
  test('the command that waited knows what was asked and how it ended', async () => {
    const end = await lathe(
      'cut',
      '--note',
      'a shaft',
      '--drawing',
      'in/a.step',
      '--wait',
    );
    expect(told()[0]).not.toHaveProperty('made');
    expect(end?.made).toEqual([
      {
        ref: 'p-1',
        refScope: 'global',
        state: 'succeeded',
        // The first to speak of it knows when it began.
        startedAt: '1970-01-01T00:00:00.000Z',
        values: {
          steel: { type: 'text', name: { en: 'Steel', de: 'Stahl' }, value: 'C45' },
          note: { type: 'text', from: true, value: 'a shaft' },
          drawing: {
            type: 'file',
            from: true,
            value: [{ path: join(process.cwd(), 'in/a.step') }],
          },
          cost: { type: 'money', value: { amount: '0.000018', currency: 'USD' } },
        },
      },
    ]);
  });

  test('a state that the last answer calls by an unknown word is not the first one', () => {
    const values = {};
    expect(
      joinedMade([{ ref: 'a', state: 'running', values }], [{ ref: 'a', values }]),
    ).toEqual([{ ref: 'a', values }]);
  });

  test('the commands of one work give it one name', async () => {
    const refs = [
      await lathe('cut', '--note', 'a shaft'),
      await lathe('wait', 'p-1'),
      await lathe('fetch', 'p-1'),
    ].map((end) => end?.made?.map(({ ref, state }) => [ref, state]));
    expect(refs).toEqual([
      [['p-1', 'running']],
      [['p-1', 'succeeded']],
      [['p-1', 'succeeded']],
    ]);
    expect(told().at(-1)?.made?.[0]?.values.part).toEqual({
      type: 'file',
      value: [{ path: join(process.cwd(), 'out/1.stl') }],
    });
  });

  const tell = (input: object, output: object) => {
    startCliStep({ program: { name: 'lathe' }, operation: 'cut', input, shown }).succeed(
      output,
    );
    const line = readFileSync(steps, 'utf8').trimEnd().split('\n').at(-1) ?? '';
    expect(Buffer.byteLength(line)).toBeLessThan(64 * 1024);
    return shaped(JSON.parse(line), Line).made?.[0]?.values;
  };

  test('a text longer than the line is cut and says so, and the rest stays', () => {
    const whole = 'é'.repeat(20_000);
    expect(tell({ note: whole }, { id: 't', status: 'DONE' })?.note).toEqual({
      type: 'text',
      from: true,
      value: whole,
    });
    const long = '🦎'.repeat(200_000);
    const values = tell(
      { note: long },
      { id: 't', status: 'DONE', steel: 'C45', micros: 3 },
    );
    const { value, cut } = shaped(
      values?.note,
      z.looseObject({ value: z.string(), cut: z.boolean() }),
    );
    expect(cut).toBe(true);
    expect(value.length).toBeGreaterThan(5_000);
    expect(long.startsWith(value)).toBe(true);
    expect(value.isWellFormed()).toBe(true);
    expect(values?.steel).toMatchObject({ value: 'C45' });
    expect(values?.steel).not.toHaveProperty('cut');
    expect(values?.cost).toMatchObject({ value: { amount: '0.000003' } });
  });

  test('more works than a line holds are counted, not lost in silence', () => {
    const each: ToolShown = {
      made: {
        each: '{output.parts}',
        ref: '{item}',
        state: 'succeeded',
        values: {
          page: {
            type: 'text',
            value: `https://lathe.example/${'x'.repeat(150)}/{item}`,
          },
        },
      },
    };
    const parts = Array.from({ length: 1000 }, (_, at) => `t-${at}`);
    startCliStep({ program: { name: 'lathe' }, operation: 'cut', shown: each }).succeed({
      parts,
    });
    const end = told().at(-1);
    const kept = end?.made?.length ?? 0;
    expect(end?.state).toBe('succeeded');
    expect(kept).toBeGreaterThan(100);
    expect(kept + (end?.madeMore ?? 0)).toBe(1000);
  });

  test('commands side by side do not mix lines of 64 KB', async () => {
    const program = `
      const { startCliStep } = await import(${JSON.stringify(join(import.meta.dir, '../src/entrypoints/cli.ts'))});
      const [name] = process.argv.slice(-1);
      for (let at = 0; at < 25; at += 1)
        startCliStep({ program: { name: 'lathe' }, operation: 'cut', input: { note: name.repeat(60_000) },
          shown: { made: { ref: name + at, state: 'succeeded', values: { note: { type: 'text', value: '{input.note}' } } } } }).succeed({});
    `;
    const { [STEPS_ENV]: _, NODE_ENV: __, ...env } = process.env;
    const children = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => {
      const child = Bun.spawn([process.execPath, '-e', program, name], {
        env: { ...env, [STEPS_ENV]: steps },
        stdout: 'ignore',
        stderr: 'inherit',
      });
      trackProcess(child.pid);
      return child.exited;
    });
    expect(await Promise.all(children)).toEqual([0, 0, 0, 0, 0, 0]);
    const ends = told().flatMap(({ made }) => made ?? []);
    expect(ends).toHaveLength(150);
    for (const { ref, values } of ends)
      expect(values.note).toEqual({ type: 'text', value: String(ref[0]).repeat(60_000) });
  }, 30_000);
});
