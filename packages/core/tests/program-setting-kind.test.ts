/** What a window learns of a setting: its place, its kind, and whether a change gives more rights. → ADR 0430 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createCli,
  defineSettingsCommand,
  SettingsCommandOutputSchema,
} from '../src/entrypoints/cli';
import { defineContract } from '../src/entrypoints/contract';
import { secret } from '../src/entrypoints/env';
import {
  defineSettings,
  programFolders,
  type SettingDefinition,
  type SettingKind,
  SettingKindSchema,
  SettingPartSchema,
  type SettingSchemas,
  SettingsError,
} from '../src/entrypoints/program';
import { generateSwiftSDK } from '../src/entrypoints/server';
import { instanceOf } from './support/narrow';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function foldersOf() {
  const root = mkdtempSync(join(tmpdir(), 'stitchkit-kind-'));
  roots.push(root);
  return programFolders({ name: 'notes', kind: 'user', root });
}
const why = { why: 'the test', by: 'tester' };

function shapeOf(schema: z.ZodType, fallback?: unknown) {
  const [state] = defineSettings({
    folders: foldersOf(),
    settings: { it: { schema, default: fallback, changes: 'It' } },
  }).list();
  if (state === undefined) throw new Error('expected one setting');
  // What a window gets over a wire is what the command declares.
  expect(SettingsCommandOutputSchema.shape.settings.element.parse(state).kind).toEqual(
    state.kind,
  );
  return { kind: state.kind, ...(state.parts && { parts: state.parts }) };
}

describe('the kind of a value', () => {
  test('is told for every plain kind, with its bounds', () => {
    const kinds: [z.ZodType, unknown, SettingKind][] = [
      [z.boolean(), true, { type: 'toggle' }],
      [z.enum(['calm', 'loud']), 'calm', { type: 'choice', options: ['calm', 'loud'] }],
      [z.literal(['a', 2, true]), 2, { type: 'choice', options: ['a', 2, true] }],
      [
        z.union([z.literal('a'), z.literal('b')]),
        'a',
        { type: 'choice', options: ['a', 'b'] },
      ],
      [z.int(), 1, { type: 'number', whole: true }],
      [z.int().min(1).max(9), 1, { type: 'number', whole: true, min: 1, max: 9 }],
      [
        z.number().positive().lt(2).multipleOf(0.5),
        1,
        { type: 'number', whole: false, above: 0, below: 2, step: 0.5 },
      ],
      [z.string(), '', { type: 'text' }],
      [z.string().min(2).max(9), 'abc', { type: 'text', minLength: 2, maxLength: 9 }],
      [z.url(), 'https://a.example', { type: 'text', format: 'uri' }],
    ];
    for (const [schema, value, kind] of kinds)
      expect(shapeOf(schema, value)).toEqual({ kind });
  });

  test('is the same around a wrapper, which says what else the value may be', () => {
    const number: SettingKind = { type: 'number', whole: true, min: 1 };
    const schema = z.int().min(1);
    expect(shapeOf(schema.optional()).kind).toEqual({ ...number, optional: true });
    expect(shapeOf(schema.default(3)).kind).toEqual({ ...number, optional: true });
    expect(shapeOf(schema.prefault(3)).kind).toEqual({ ...number, optional: true });
    expect(shapeOf(schema.nullable(), null).kind).toEqual({ ...number, nullable: true });
    expect(shapeOf(schema.nullable().default(null)).kind).toEqual({
      ...number,
      nullable: true,
      optional: true,
    });
    expect(shapeOf(schema.readonly(), 1).kind).toEqual(number);
    expect(shapeOf(schema.catch(1), 1).kind).toEqual(number);
    expect(
      shapeOf(
        schema.refine((value) => value !== 7),
        1,
      ).kind,
    ).toEqual(number);
    expect(shapeOf(z.enum(['a', 'b']).nullable(), null).kind).toEqual({
      type: 'choice',
      options: ['a', 'b'],
      nullable: true,
    });
    expect(shapeOf(z.string().nullable(), null).kind).toEqual({
      type: 'text',
      nullable: true,
    });
  });

  test('of a secret is told, and nothing of its value', () => {
    const key = 'the-default-key';
    expect(shapeOf(secret(z.string().min(8)).optional())).toEqual({
      kind: { type: 'text', minLength: 8, optional: true },
    });
    expect(JSON.stringify(shapeOf(secret(z.string()).default(key)))).not.toContain(key);
  });

  test('of a list, a record and an object is told with what they hold', () => {
    expect(shapeOf(z.array(z.string().min(1)).max(3), [])).toEqual({
      kind: { type: 'list', maxItems: 3 },
      parts: [{ holder: 0, kind: { type: 'text', minLength: 1 } }],
    });
    expect(shapeOf(z.record(z.string(), z.boolean()), {})).toEqual({
      kind: { type: 'entries' },
      parts: [{ holder: 0, kind: { type: 'toggle' } }],
    });
    expect(shapeOf(z.partialRecord(z.enum(['day', 'night']), z.int()), {}).kind).toEqual({
      type: 'entries',
      keys: ['day', 'night'],
    });
    const rule = z.object({
      who: z.string().describe('Who may').meta({ title: 'Person' }),
      hours: z.array(z.object({ from: z.int().min(0) })).optional(),
      loud: z.boolean(),
    });
    // The fourth part lies in the third, the fifth in the fourth.
    expect(shapeOf(z.record(z.string(), rule), {}).parts).toEqual([
      { holder: 0, kind: { type: 'object' } },
      {
        holder: 1,
        field: 'who',
        kind: { type: 'text', title: 'Person', description: 'Who may' },
      },
      { holder: 1, field: 'hours', kind: { type: 'list', optional: true } },
      { holder: 3, kind: { type: 'object' } },
      { holder: 4, field: 'from', kind: { type: 'number', whole: true, min: 0 } },
      { holder: 1, field: 'loud', kind: { type: 'toggle' } },
    ]);
  });

  test('of a value that is one of several names each of them', () => {
    expect(
      shapeOf(z.union([z.literal('auto'), z.int().max(3)]).nullable(), null),
    ).toEqual({
      kind: { type: 'either', nullable: true },
      parts: [
        { holder: 0, kind: { type: 'choice', options: ['auto'] } },
        { holder: 0, kind: { type: 'number', whole: true, max: 3 } },
      ],
    });
  });

  test('a named schema is followed, and one that holds itself ends as unknown', () => {
    const Named = z.object({ on: z.boolean() }).meta({ id: 'KindOfNamed' });
    expect(shapeOf(Named, { on: true }).parts).toEqual([
      { holder: 0, field: 'on', kind: { type: 'toggle' } },
    ]);
    interface Tree {
      inner?: Tree[];
    }
    const TreeSchema: z.ZodType<Tree> = z.object({
      get inner() {
        return z.array(TreeSchema).optional();
      },
    });
    expect(shapeOf(TreeSchema, {}).parts).toEqual([
      { holder: 0, field: 'inner', kind: { type: 'list', optional: true } },
      { holder: 1, kind: { type: 'unknown' } },
    ]);
  });

  test('a kind nobody can name is unknown, never a text', () => {
    const strange: [z.ZodType, unknown][] = [
      [z.unknown(), 1],
      [z.date(), new Date(0)],
      [z.custom<string>(() => true), 'a'],
      [z.tuple([z.string(), z.int()]), ['a', 1]],
      [z.null(), null],
      [z.set(z.string()), new Set()],
    ];
    for (const [schema, value] of strange)
      expect(shapeOf(schema, value).kind.type).toBe('unknown');
  });

  test('a schema that cannot be converted at all does not take the list away', () => {
    const one = z.object({ a: z.string() }).meta({ id: 'KindTwice' });
    z.globalRegistry.remove(one);
    const two = z.object({ a: one, b: z.string() });
    z.globalRegistry.add(one, { id: 'KindTwice' });
    const other = z.object({ c: z.string() });
    // Two schemas of one name: Zod refuses to write such a document.
    z.globalRegistry.add(other, { id: 'KindTwice' });
    const schema = z.object({ two, other });
    const value = { two: { a: { a: '' }, b: '' }, other: { c: '' } };
    expect(shapeOf(schema, value)).toEqual({ kind: { type: 'unknown' } });
  });

  test('what a caller changes in its answer is not told to the next one', () => {
    const settings = defineSettings({
      folders: foldersOf(),
      settings: { it: { schema: z.array(z.int()), default: [], changes: 'It' } },
    });
    settings.list()[0]?.parts?.splice(0);
    expect(settings.list()[0]?.parts).toHaveLength(1);
  });

  test('a Swift client can be generated for the list', () => {
    const contract = defineContract(
      { prefix: 'settings' },
      {
        list: {
          method: 'GET',
          path: '/',
          desc: 'All the settings',
          output: SettingsCommandOutputSchema.pick({ settings: true }),
        },
      },
    );
    const files = generateSwiftSDK({
      services: { settings: { contract } },
      schemas: { SettingKindSchema, SettingPartSchema },
    });
    const source = Object.values(files).join('\n');
    expect(source).toMatch(/enum SettingKind: /);
    expect(source).toMatch(/var parts: \[[\w.]*SettingPart\]\?/);
  });
});

describe('the place of a setting', () => {
  /** How a program demands the words of every setting, and names its own pages. */
  type AppPlace = { readonly page: 'runs' | 'voice'; readonly section: string };
  function appSettings<const T extends SettingSchemas>(
    settings: {
      readonly [N in keyof T]: SettingDefinition<T[N]> & {
        readonly title: string;
        readonly place: AppPlace;
        opens(before: z.output<T[N]>, after: z.output<T[N]>): boolean;
      };
    },
  ) {
    return settings;
  }

  test('title and place are listed as they were declared, and only where they were', () => {
    const settings = defineSettings({
      folders: foldersOf(),
      settings: {
        ...appSettings({
          places: {
            schema: z.int().min(1),
            default: 2,
            changes: 'How many runs go at once',
            title: 'Runs at once',
            place: { page: 'runs', section: 'Limits' },
            opens: (before, after) => after > before,
          },
        }),
        plain: { schema: z.string(), default: '', changes: 'A word' },
      },
    });
    const [places, plain] = settings.list();
    expect(places).toMatchObject({
      title: 'Runs at once',
      place: { page: 'runs', section: 'Limits' },
      kind: { type: 'number', whole: true, min: 1 },
    });
    expect(Object.keys(plain ?? {})).not.toContain('title');
    expect(Object.keys(plain ?? {})).not.toContain('place');
    appSettings({
      // @ts-expect-error -- this program demands a title and a place of every setting.
      bare: { schema: z.string(), default: '', changes: 'A word', opens: () => false },
    });
  });
});

describe('a change that gives more rights', () => {
  const rights = (folders = foldersOf()) =>
    defineSettings({
      folders,
      settings: {
        mode: {
          schema: z.enum(['ask', 'free']),
          default: 'ask',
          changes: 'What an agent may do',
          opens: (before, after) => before === 'ask' && after === 'free',
        },
        rules: {
          schema: z.record(z.string(), z.boolean()),
          default: {},
          changes: 'Who may write',
          opens: (before, after) =>
            Object.keys(after).some((name) => after[name] && !before[name]),
        },
        token: {
          schema: secret(z.string()).optional(),
          changes: 'The key of the hub',
          opens: (before, after) => before === undefined && after !== undefined,
        },
        calm: { schema: z.boolean(), default: true, changes: 'Whether it is quiet' },
      },
    });

  test('plan names it, and is silent about one that takes rights away', async () => {
    const settings = rights();
    const free = [{ name: 'mode', value: 'free' }] as const;
    expect((await settings.plan(free)).changed).toEqual([
      { name: 'mode', from: 'ask', to: 'free', opens: true },
    ]);
    await settings.change(free, why);
    // The default is what a reset leads to, so it is compared as any other value.
    expect((await settings.plan([{ name: 'mode', reset: true }])).changed).toEqual([
      { name: 'mode', from: 'free', to: 'ask' },
    ]);
    expect((await settings.plan([{ name: 'calm', value: false }])).changed).toEqual([
      { name: 'calm', from: true, to: false },
    ]);
    expect(settings.list()[0]?.last).toMatchObject({ opens: true, why: 'the test' });
  });

  test('all changes of one setting are judged by what they lead to', async () => {
    const settings = rights();
    const { changed } = await settings.plan([
      { name: 'rules', key: 'ann', value: true },
      { name: 'rules', key: 'ann', value: false },
      { name: 'rules', key: 'bob', value: false },
    ]);
    expect(changed.some((change) => change.opens)).toBe(false);
    const entry = await settings.plan([{ name: 'rules', key: 'ann', value: true }]);
    expect(entry.changed).toEqual([
      { name: 'rules', key: 'ann', from: undefined, to: true, opens: true },
    ]);
  });

  test('of a secret says so without the value', async () => {
    const { changed } = await rights().plan([{ name: 'token', value: 'hunter2' }]);
    expect(changed).toEqual([{ name: 'token', secret: true, opens: true }]);
  });

  test('is named by the command, in words and in JSON', async () => {
    const settings = rights();
    const run = async (...argv: string[]) => {
      let out = '';
      await createCli({
        name: 'notes',
        version: '1.0.0',
        commands: [defineSettingsCommand(settings)],
        argv: ['settings', ...argv],
        stdout: (text) => {
          out += text;
        },
        stderr: () => undefined,
        exit: () => undefined,
        stdin: async () => null,
      });
      return out;
    };
    expect(await run('mode', 'free', '--dry-run')).toContain(
      'mode: ask → free. It gives more rights than before',
    );
    const made = SettingsCommandOutputSchema.parse(
      JSON.parse(await run('mode', 'free', '--why', 'the test', '--json')),
    );
    expect(made.changed).toMatchObject([{ name: 'mode', opens: true }]);
    expect(made.settings[0]?.kind).toEqual({ type: 'choice', options: ['ask', 'free'] });
    expect(await run('mode', 'ask', '--dry-run')).not.toContain('rights');
  });

  test('counts as one when the value before cannot be read', async () => {
    const folders = foldersOf();
    mkdirSync(folders.config, { recursive: true });
    writeFileSync(join(folders.config, 'settings.json'), '{"mode":"wild"}');
    const { changed } = await rights(folders).plan([{ name: 'mode', value: 'ask' }]);
    expect(changed).toEqual([{ name: 'mode', from: undefined, to: 'ask', opens: true }]);
  });

  test('mayOpen: false refuses it under the lock and writes nothing', async () => {
    const folders = foldersOf();
    const settings = rights(folders);
    await settings.change([{ name: 'mode', value: 'free' }], why);
    const held = () => readFileSync(join(folders.config, 'settings.json'), 'utf8');
    // Nothing would open by this plan; the value changes before the change is made.
    const same = await settings.plan([{ name: 'mode', value: 'free' }]);
    expect(same.changed).toEqual([]);
    await settings.change([{ name: 'mode', value: 'ask' }], why);
    const before = held();
    const refused = instanceOf(
      await settings
        .change(
          [
            { name: 'calm', value: false },
            { name: 'mode', value: 'free' },
          ],
          { ...why, mayOpen: false },
        )
        .catch((error: unknown) => error),
      SettingsError,
    );
    expect(refused.code).toBe('OPENS_MORE');
    expect(refused.message).toContain('mode');
    expect(held()).toBe(before);
    const closing = await settings.change([{ name: 'calm', value: false }], {
      ...why,
      mayOpen: false,
    });
    expect(closing.changed).toHaveLength(1);
  });
});
