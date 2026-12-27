import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type ToolShown,
  type ToolShownMediaType,
  ToolShownSchema,
  toolShownIssue,
} from '../src/contract/tool-shown';
import { defineContract } from '../src/entrypoints/contract';
import { defineRuntimeTool } from '../src/entrypoints/tools';
import { createImplement } from '../src/server/implement';
import { defineCliCommand } from '../src/tools/cli/command';
import { createCli } from '../src/tools/cli/create-cli';
import {
  zodObjectFromJsonSchema,
  zodOutputFromJsonSchema,
} from '../src/tools/connections/runtime';

const input = z.object({
  botId: z.string(),
  period: z.enum(['day', 'week']).default('day'),
  filter: z.object({ status: z.string() }).optional(),
});
const output = z.object({
  users: z.object({ total: z.number() }),
  bots: z.array(z.object({ name: z.string(), owner: z.string().nullable() })),
  labels: z.record(z.string(), z.number()),
  file: z.object({ kind: z.enum(['IMAGE', 'video', 'TEXT']), url: z.string() }),
  picture: z.enum(['image', 'video']),
  raw: z.unknown(),
});

const authored = { input: [undefined, input], output };
/** The same schemas after the road through a server's tool list. */
const discovered = {
  input: [
    zodObjectFromJsonSchema(z.toJSONSchema(input, { io: 'input' }), { dialect: 'mcp' }),
  ],
  output: zodOutputFromJsonSchema(z.toJSONSchema(output), { dialect: 'mcp' }),
};

const list = (items: string, title = '{item.name}'): ToolShown => ({
  result: { kind: 'list', items, item: { title } },
});

const branded = (brand: string): ToolShown => ({
  result: { kind: 'list', items: '{output.bots}', item: { title: '{item.name}', brand } },
});

const media = (type: ToolShownMediaType): ToolShown => ({
  result: { kind: 'media', type, url: '{output.file.url}' },
});

const byAction = (of: string, cases: NonNullable<ToolShown['action']>['cases']) => ({
  action: { of, cases },
});

for (const [side, schemas] of [
  ['authored', authored],
  ['discovered', discovered],
] as const) {
  describe(`a shown description against ${side} schemas`, () => {
    test.each<[string, ToolShown]>([
      ['a field', { place: '{input.botId}' }],
      ['a field with a default', { place: '{input.period}' }],
      ['a field inside an optional object', { place: '{input.filter.status}' }],
      ['words around holes', { place: 'bot {input.botId}, {input.period}' }],
      ['a nested number', { main: '{output.users.total}' }],
      ['how many there are', { main: '{output.bots.length}' }],
      ['a row by its place', { main: '{output.bots.0.name}' }],
      ['a key of a record', { main: '{output.labels.anything}' }],
      ['an open value', { main: '{output.raw.whatever.deep}' }],
      ['a list', list('{output.bots}')],
      ['the brand of a row', branded('{item.name}')],
      ['a brand of every row', branded('openrouter')],
      [
        'words per language',
        { main: { en: 'Bots: {output.bots.length}', de: '{input.botId}' } },
      ],
      ['a number with a unit', { main: { value: '{output.users.total}', unit: 'USD' } }],
      ['a state', { main: { of: '{input.period}', words: { day: 'Today' } } }],
      ['a nullable field of a row', list('{output.bots}', '{item.owner}')],
      [
        'an amount kept in millionths',
        { main: { value: '{output.users.total}', unit: 'USD', scale: 0.000001 } },
      ],
      ['a kind of file the answer names', media('{output.picture}')],
      ['a kind of file nobody lists', media('{output.raw.kind}')],
      [
        'a kind of file with names of its own',
        media({ of: '{output.file.kind}', words: { IMAGE: 'image', TEXT: null } }),
      ],
      ['what a person calls a read', { effect: 'read', place: '{input.botId}' }],
      ['a place to fall back on', { place: ['{output.users.total}', '{input.botId}'] }],
      [
        'a value to fall back on',
        { main: ['{output.users.total}', { en: '{input.period}' }] },
      ],
      [
        'a description by the action',
        {
          place: '{input.botId}',
          ...byAction('{input.period}', {
            day: { effect: 'read', ...list('{output.bots}') },
            week: { main: '{output.users.total}' },
          }),
        },
      ],
      [
        'an action that can be any word',
        byAction('{input.botId}', { anything: { name: 'Anything' } }),
      ],
    ])('%s is accepted', (_name, shown) => {
      expect(toolShownIssue(shown, schemas)).toBeUndefined();
    });

    test.each<[string, ToolShown, string]>([
      [
        'a field that is not there',
        { main: '{output.bot}' },
        'shown.main: "{output.bot}"',
      ],
      ['a step into a number', { main: '{output.users.total.x}' }, 'shown.main'],
      ['one language of two', { main: { en: 'ok', de: '{output.no}' } }, '"{output.no}"'],
      [
        'a unit',
        { main: { value: '{output.users.total}', unit: '{output.no}' } },
        'shown.main',
      ],
      ['a state', { main: { of: '{output.no}', words: {} } }, 'shown.main'],
      ['a root nobody knows', { place: '{botId}' }, 'shown.place: "{botId}"'],
      ['a row outside a list', { main: '{item.name}' }, 'shown.main: "{item.name}"'],
      ['a list that is one object', list('{output.users}'), 'must be one hole'],
      ['a list with words around it', list('all {output.bots}'), 'must be one hole'],
      [
        'a field a row does not have',
        list('{output.bots}', '{item.id}'),
        'shown.result.item.title',
      ],
      ['a brace without its pair', { place: '{input.botId' }, 'without its pair'],
      ['a kind of file that is none', media('picture'), 'shown.result.type: "picture"'],
      [
        'a kind of file nobody can lay out',
        media('{output.file.kind}'),
        'shown.result.type: "IMAGE" is not image, video or audio',
      ],
      [
        'a kind of file without its name',
        media({ of: '{output.file.kind}', words: { IMAGE: 'image' } }),
        'shown.result.type: "TEXT"',
      ],
      [
        'the second of two places',
        { place: ['{input.botId}', '{output.no}'] },
        'shown.place: "{output.no}"',
      ],
      [
        'the second of two values',
        { main: ['{output.users.total}', { en: '{output.no}' }] },
        'shown.main: "{output.no}"',
      ],
      [
        'an action the argument never names',
        byAction('{input.period}', { dya: {} }),
        'shown.action.cases.dya: "{input.period}" is never "dya"',
      ],
      [
        'a hole in one of the cases',
        byAction('{input.period}', { day: {}, week: { main: '{output.no}' } }),
        'shown.action.cases.week.main: "{output.no}" leads to nothing',
      ],
      [
        'a list in one of the cases',
        byAction('{input.period}', { day: list('{output.users}') }),
        'shown.action.cases.day.result.items',
      ],
      [
        'an action taken from the answer',
        byAction('{output.users.total}', {}),
        'leads to no argument',
      ],
      [
        'an action with words around it',
        byAction('the {input.period}', {}),
        'shown.action.of: "the {input.period}" must be one hole',
      ],
    ])('%s is refused by name', (_name, shown, message) => {
      expect(toolShownIssue(shown, schemas)).toContain(message);
    });
  });
}

test('an argument that is not there is refused where the arguments are closed', () => {
  const shown: ToolShown = { place: '{input.bot}' };
  expect(toolShownIssue(shown, authored)).toContain('shown.place: "{input.bot}"');
  // A listed input says nothing about other keys, so only its own server can tell.
  expect(toolShownIssue(shown, discovered)).toBeUndefined();
});

test('a description by the action comes through the list of a server whole', () => {
  const shown = byAction('{input.period}', { day: { effect: 'read', name: 'Today' } });
  expect(ToolShownSchema.parse(JSON.parse(JSON.stringify(shown)))).toEqual(shown);
  const odd = { action: { of: '{input.period}', cases: { day: { effect: 'delete' } } } };
  expect(ToolShownSchema.safeParse(odd).success).toBe(false);
});

describe('where a wrong description is refused', () => {
  const shown: ToolShown = { place: '{input.nowhere}' };
  const refusal = 'shown.place: "{input.nowhere}" leads to nothing';

  test('an endpoint, when its server is built', () => {
    const contract = defineContract(
      { prefix: 'bots', scope: 'public' },
      {
        stats: {
          method: 'GET',
          path: '/:botId',
          desc: 'Bot statistics',
          output: z.object({ total: z.number() }),
          tool: { name: 'bot_stats', shown },
        },
      },
    );
    expect(() => createImplement()(contract, { stats: () => ({ total: 1 }) })).toThrow(
      `Contract "bots": endpoint "stats" tool: ${refusal}`,
    );
  });

  test('a path parameter is an argument of the tool', () => {
    const contract = defineContract(
      { prefix: 'bots', scope: 'public' },
      {
        stats: {
          method: 'GET',
          path: '/:botId',
          desc: 'Bot statistics',
          output: z.object({ total: z.number() }),
          tool: { name: 'bot_stats', shown: { place: '{input.botId}' } },
        },
      },
    );
    expect(() =>
      createImplement()(contract, { stats: () => ({ total: 1 }) }),
    ).not.toThrow();
  });

  test('a runtime tool, where it is defined', () => {
    expect(() =>
      defineRuntimeTool({
        name: 'bot_stats',
        description: 'Bot statistics',
        identity: { serviceName: 'bots', action: 'stats', method: 'POST' },
        input: z.object({}),
        output: z.object({}),
        shown,
        handler: () => ({}),
      }),
    ).toThrow(`Runtime tool "bot_stats": ${refusal}`);
  });

  test('a command of the program, when the program starts', async () => {
    const command = defineCliCommand({
      name: 'stats',
      description: 'Bot statistics',
      input: z.object({}),
      shown,
      handler: () => undefined,
    });
    const started = await createCli({
      name: 'shop-bot',
      version: '1.0.0',
      commands: [command],
      argv: ['--version'],
      stdout: () => undefined,
      exit: () => undefined,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(String(started)).toContain(`CLI command "stats": ${refusal}`);
  });
});

test.each([
  ['{item.nope}', 'leads to nothing'],
  ['Open Router', 'is not a simple name'],
])('a brand that no row could have is refused: %s', (brand, why) => {
  expect(toolShownIssue(branded(brand), authored)).toContain(
    'shown.result.item.brand: "',
  );
  expect(toolShownIssue(branded(brand), authored)).toContain(why);
});

test('every form of a value is read from a tool list as it was declared', () => {
  const shown: ToolShown = {
    name: { en: 'Bots', de: 'Bots' },
    place: '{input.botId}',
    main: { of: '{input.period}', words: { day: { en: 'Today' }, week: 'This week' } },
    result: {
      kind: 'list',
      items: '{output.bots}',
      total: '{output.users.total}',
      item: {
        title: { en: 'Bot {item.name}' },
        note: '{item.owner}',
        value: { value: '{output.users.total}', unit: 'EUR' },
        brand: '{item.name}',
      },
    },
  };
  expect(ToolShownSchema.parse(JSON.parse(JSON.stringify(shown)))).toEqual(shown);
});
