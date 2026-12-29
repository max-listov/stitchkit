/**
 * A tool that a server listed builds its Zod schemas when they are read, and is still named and left
 * out at the mount when they could not be built.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import { createCli } from '../src/entrypoints/cli';
import {
  defineMcpClientConnection,
  mountConnections,
  type SkippedConnectionTool,
} from '../src/entrypoints/tools/connections';
import { jsonSchemaFields } from '../src/json-schema/json-schema';
import { listedInputSchema } from '../src/tools/connections/runtime';
import { buildToolPresentationSchema } from '../src/tools/schema/presentation';

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) void server.stop(true);
});

const RequestSchema = z.looseObject({
  id: z.number().optional(),
  method: z.string(),
  params: z.looseObject({}).optional(),
});

async function mounted(tools: readonly Record<string, unknown>[], sent: unknown[] = []) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const { id, method, params } = RequestSchema.parse(await request.json());
      if (method === 'tools/call') sent.push(params?.arguments);
      if (id === undefined) return new Response(null, { status: 202 });
      const result = {
        initialize: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'shop', version: '1.0.0' },
        },
        'tools/list': { tools },
        'tools/call': { content: [], structuredContent: { total: 3 } },
      }[method];
      return Response.json({ jsonrpc: '2.0', id, result });
    },
  });
  servers.push(server);
  const skipped: SkippedConnectionTool[] = [];
  const { tools: definitions } = await mountConnections(
    [
      defineMcpClientConnection({
        name: 'shop',
        expose: ['CLI'],
        transport: { url: `http://127.0.0.1:${server.port}/mcp` },
      }),
    ],
    { onSkippedTool: (tool) => skipped.push(tool) },
  );
  return { definitions, skipped };
}

/** Every described field puts itself into Zod's registry when it is built. */
async function described(work: () => Promise<unknown>): Promise<string[]> {
  const add = spyOn(z.globalRegistry, 'add');
  try {
    await work();
    return add.mock.calls.flatMap(([, meta]) =>
      typeof meta?.description === 'string' ? [meta.description] : [],
    );
  } finally {
    add.mockRestore();
  }
}

const tool = (name: string, more: Record<string, unknown> = {}) => ({
  name,
  description: `Tool ${name}`,
  inputSchema: {
    type: 'object',
    properties: { count: { type: 'integer', description: `input of ${name}` } },
    required: ['count'],
  },
  outputSchema: {
    type: 'object',
    properties: { total: { type: 'integer', description: `output of ${name}` } },
  },
  _meta: { 'stitchkit/shown': { name: `Shown ${name}`, main: '{output.total}' } },
  ...more,
});

const command = async (
  runtimeTools: Awaited<ReturnType<typeof mounted>>['definitions'],
  argv: string[],
  commandSettings: NonNullable<Parameters<typeof createCli>[0]['commandSettings']> = {},
) => {
  let [stdout, stderr] = ['', ''];
  await createCli({
    name: 'shop',
    version: '1.0.0',
    runtimeTools,
    commandSettings,
    access: { open: 'remote' },
    argv,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    exit: () => undefined,
  });
  return { stdout, stderr };
};

describe('a catalog that a server listed', () => {
  test('is mounted and printed without building a schema', async () => {
    let tools: Awaited<ReturnType<typeof mounted>>['definitions'] = [];
    let help = '';
    const built = await described(async () => {
      ({ definitions: tools } = await mounted([tool('north'), tool('south')]));
      help = (await command(tools, ['--help'])).stdout;
    });
    expect(built).toEqual([]);
    expect(tools.map(({ name, description }) => [name, description])).toEqual([
      ['north', 'Tool north'],
      ['south', 'Tool south'],
    ]);
    expect(help).toContain('north');
    expect(help).toContain('Tool south');
  });

  test('builds the schemas of the command that runs, and of no other', async () => {
    const { definitions } = await mounted([tool('north'), tool('south')]);
    let answer = '';
    const built = await described(async () => {
      answer = (await command(definitions, ['north', '--count', '2'])).stdout;
    });
    expect(JSON.parse(answer)).toEqual({ total: 3 });
    expect(built).toContain('input of north');
    expect(built.filter((text) => text.endsWith('south'))).toEqual([]);
  });

  test('orders the arguments of the command that runs, and builds no other', async () => {
    const sent: unknown[] = [];
    const move = (name: string) =>
      tool(name, {
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: `input of ${name}` },
            force: { type: 'boolean' },
            site: { type: 'string' },
            depth: { type: 'integer' },
          },
          required: ['site', 'depth'],
        },
      });
    const { definitions } = await mounted([move('north'), move('south')], sent);
    const settings = {
      north: { positionals: 'required-first' },
      south: { positionals: 'required-first' },
    } as const;
    const built = await described(async () => {
      await command(definitions, ['--help'], settings);
    });
    expect(built).toEqual([]);
    const ran = await described(async () => {
      await command(definitions, ['north', 'main', '2', 'shop', '--force'], settings);
    });
    expect(sent).toEqual([{ site: 'main', depth: 2, project: 'shop', force: true }]);
    expect(ran.filter((text) => text.endsWith('south'))).toEqual([]);
    const { stdout } = await command(definitions, ['north', '--help'], settings);
    expect(stdout).toContain('north <site> <depth> [project]');
    const short = await command(definitions, ['north', 'main'], settings);
    expect(short.stderr).toContain('depth');
    expect(sent).toHaveLength(1);
  });

  test('refuses an argument as before', async () => {
    const { definitions } = await mounted([tool('north')]);
    const { stderr } = await command(definitions, ['north', '--count', 'two']);
    expect(stderr).toContain('--count expects a whole number');
  });

  test('gives one schema however often it is read, and its description of a call with it', async () => {
    const { definitions } = await mounted([tool('north')]);
    const [north] = definitions;
    expect(north?.input).toBe(north?.input);
    expect(north?.output).toBe(north?.output);
    expect(north?.shown).toEqual({ name: 'Shown north', main: '{output.total}' });
  });

  test('leaves out a description that does not fit its schemas', async () => {
    const shown = { name: 'Lost', main: '{output.nothing}' };
    const closed = { type: 'object', properties: {}, additionalProperties: false };
    const { definitions } = await mounted([
      tool('north', { outputSchema: closed, _meta: { 'stitchkit/shown': shown } }),
    ]);
    expect(definitions[0]?.shown).toBeUndefined();
  });

  test('builds a map with named keys later as well', async () => {
    const byDay = {
      type: 'object',
      propertyNames: { type: 'string', enum: ['mon', 'tue'] },
      additionalProperties: { type: 'integer', description: 'input of north' },
    };
    const inputSchema = { type: 'object', properties: { days: byDay } };
    let north: Awaited<ReturnType<typeof mounted>>['definitions'][number] | undefined;
    const built = await described(async () => {
      [north] = (await mounted([tool('north', { inputSchema })])).definitions;
    });
    expect(built).toEqual([]);
    expect(north?.input.safeParse({ days: { mon: 1 } }).success).toBe(true);
    expect(north?.input.safeParse({ days: { may: 1 } }).success).toBe(false);
  });

  test.each<[string, Record<string, unknown>]>([
    ['a type that does not exist', { type: 'money' }],
    ['an expression that does not compile', { type: 'string', pattern: '(' }],
    ['a reference that leads nowhere', { $ref: '#/$defs/none' }],
    ['a rule nobody knows', { type: 'string', shout: true }],
  ])('names a tool with %s at the mount and keeps the others', async (_case, field) => {
    const inputSchema = {
      type: 'object',
      properties: { deep: { type: 'array', items: field } },
    };
    const { definitions, skipped } = await mounted([
      tool('north', { inputSchema }),
      tool('south'),
    ]);
    expect(definitions.map(({ name }) => name)).toEqual(['south']);
    expect(skipped).toMatchObject([{ connection: 'shop', tool: 'north' }]);
  });
});

describe('a schema that is built later', () => {
  /** The same numbers on every run. */
  function numbers(seed: number) {
    let state = seed;
    return (below: number): number => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * below);
    };
  }
  const VALUES = [
    0,
    1,
    2.5,
    -1,
    '',
    'a',
    '(',
    true,
    false,
    null,
    [],
    ['a'],
    {},
    'string',
  ];

  function documentOf(next: (below: number) => number, depth: number): unknown {
    const pick = <T>(of: readonly T[]): T | undefined => of[next(of.length)];
    const child = () => (depth === 0 ? {} : documentOf(next, depth - 1));
    if (next(25) === 0) return pick(VALUES);
    const made: Record<string, unknown> = {
      type: pick(['string', 'integer', 'number', 'boolean', 'null', 'object', 'array']),
    };
    const more: Record<string, () => unknown> = {
      properties: () => ({ one: child(), two: child() }),
      required: () => pick([['one'], ['three'], []]),
      additionalProperties: () => pick([true, false, child()]),
      propertyNames: () => pick([true, false, child(), { enum: ['a', 'b'] }]),
      items: child,
      anyOf: () => [child(), child()],
      oneOf: () => [child(), child()],
      allOf: () => [child(), child()],
      enum: () => pick([['a', 'b'], ['a', 1, null], ['a']]),
      const: () => pick(['a', 1, null]),
      pattern: () => pick(['^a', '[a-z]+']),
      format: () => pick(['date-time', 'email', 'uuid', 'json-pointer', 'made-up']),
      default: () => pick(VALUES),
      $ref: () => pick(['#/$defs/one', '#/$defs/two', '#/$defs/none', '#']),
    };
    for (const keyword of ['minLength', 'maxLength', 'minimum', 'exclusiveMaximum'])
      more[keyword] = () => next(9);
    for (const keyword of ['multipleOf', 'minItems', 'uniqueItems', 'title', 'not', 'if'])
      more[keyword] = () => pick(VALUES);
    for (let count = next(4); count > 0; count -= 1) {
      const [keyword, make] = pick(Object.entries(more)) ?? [];
      if (keyword === undefined || make === undefined) continue;
      // Mostly what the keyword takes, and now and then something else.
      made[keyword] = next(20) === 0 ? pick(VALUES) : make();
    }
    return made;
  }

  test('is one that Zod reads, and its fields are named as the built one names them', () => {
    const next = numbers(20_261_229);
    let [later, now] = [0, 0];
    for (let run = 0; run < 3_000; run += 1) {
      const document = {
        type: 'object',
        properties: { first: documentOf(next, 2), second: documentOf(next, 2) },
        $defs: { one: documentOf(next, 1), two: documentOf(next, 1) },
      };
      let listed: ReturnType<typeof listedInputSchema>;
      try {
        listed = listedInputSchema(document, { dialect: 'mcp' });
      } catch {
        now += 1;
        continue;
      }
      if (listed.fields === undefined) {
        now += 1;
        continue;
      }
      later += 1;
      const inputSchema = listed.read();
      expect(Object.keys(inputSchema.shape)).toEqual([...listed.fields]);
      if (run % 10 !== 0) continue;
      const shown = buildToolPresentationSchema({ inputSchema, unrepresentable: 'any' });
      expect(jsonSchemaFields(shown).map(({ name }) => name)).toEqual([...listed.fields]);
    }
    // Both ways were taken often enough to mean something.
    expect(later).toBeGreaterThan(300);
    expect(now).toBeGreaterThan(300);
  });
});
