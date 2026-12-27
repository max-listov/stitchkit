import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ToolShown } from '../src/contract/tool-shown';
import { createCli, defineShownCommand } from '../src/entrypoints/cli';
import { AppError, defineContract } from '../src/entrypoints/contract';
import { defineRuntimeTool } from '../src/entrypoints/tools';
import {
  describeToolCall,
  type ToolCallView,
  ToolDescriptionsSchema,
} from '../src/entrypoints/tools/contract';
import { createImplement } from '../src/server/implement';
import { createMcpHandler } from '../src/tools/mcp/handler';
import { shaped } from './support/narrow';
import { listenToSteps } from './support/steps-listener';

const Order = z.object({
  id: z.string(),
  buyer: z.string(),
  total: z.number(),
  lines: z.array(z.object({ title: z.string(), price: z.number() })),
});
const shown: ToolShown = {
  name: { en: 'Order', de: 'Bestellung' },
  place: ['{output.buyer}', '{input.id}'],
  main: { value: '{output.total}', unit: 'EUR' },
  result: {
    kind: 'list',
    items: '{output.lines}',
    item: { title: '{item.title}', value: { value: '{item.price}', unit: 'EUR' } },
  },
};
const contract = defineContract(
  { prefix: 'orders', scope: 'public' },
  {
    read: {
      method: 'GET',
      path: '/read',
      desc: 'Read an order',
      expose: ['MCP', 'CLI'],
      input: z.object({ id: z.string() }),
      output: Order,
      tool: { name: 'order_read', shown },
    },
    note: {
      method: 'POST',
      path: '/note',
      desc: 'Add a note',
      expose: ['MCP', 'CLI'],
      input: z.object({ id: z.string(), text: z.string() }),
      output: z.object({ noted: z.boolean() }),
      tool: { name: 'order_note' },
    },
  },
);
const order = {
  id: 'A-17',
  buyer: 'Example buyer',
  total: 240,
  // Longer than a word may be, and more of them than a list shows.
  lines: Array.from({ length: 11 }, (_, at) => ({
    title: `${at} ${'x'.repeat(250)}`,
    price: at,
  })),
};
const service = createImplement()(contract, {
  read: ({ input }) => {
    if (input.id === 'gone') throw new AppError('NOT_FOUND', { status: 404 });
    return order;
  },
  note: () => ({ noted: true }),
});

let directory: string;
let steps: string;
let restore: () => void;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'call-view-'));
  steps = join(directory, 'steps.jsonl');
  restore = listenToSteps(steps);
});
afterEach(() => {
  restore();
  rmSync(directory, { recursive: true, force: true });
});

/** What a command writes of itself, without what belongs to the process. */
async function throughCommand(argv: string[]): Promise<ToolCallView> {
  await createCli({
    name: 'shop',
    version: '1.0.0',
    services: [service],
    access: { open: 'local-operator' },
    argv,
    stdout: () => undefined,
    stderr: () => undefined,
    exit: () => undefined,
  });
  const View = z.object({
    name: z.custom<ToolCallView['name']>().optional(),
    reads: z.boolean().optional(),
    place: z.string().optional(),
    main: z.custom<ToolCallView['main']>().optional(),
    result: z.custom<ToolCallView['result']>().optional(),
  });
  const said = readFileSync(steps, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => shaped(JSON.parse(line), View));
  expect(said).toHaveLength(2);
  return Object.assign({}, ...said);
}

async function throughMcp(method: string, params: object): Promise<unknown> {
  const handler = createMcpHandler({
    serverInfo: { name: 'shop', version: '1.0.0' },
    access: { open: 'local-operator' },
    auth: () => ({}),
    services: [service],
    security: { allowedHosts: ['127.0.0.1'] },
  });
  const response = await handler.fetch(
    new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
  const text = await response.text();
  const data = text.startsWith('{') ? text : (text.match(/^data: (.*)$/m)?.[1] ?? '');
  return shaped(JSON.parse(data), z.object({ result: z.unknown() })).result;
}

/** What `<program> shown` prints. */
async function printed(
  options: Parameters<typeof defineShownCommand>[0],
  name = 'shown',
) {
  let out = '';
  let code = -1;
  await createCli({
    name: 'shop',
    version: '1.0.0',
    commands: [defineShownCommand(options)],
    argv: [name],
    stdout: (text) => {
      out += text;
    },
    stderr: () => undefined,
    exit: (value) => {
      code = value;
    },
  });
  expect(code).toBe(0);
  const { tools } = ToolDescriptionsSchema.parse(JSON.parse(out));
  return new Map(tools.map((tool) => [tool.operation, tool]));
}

describe('a call through MCP is told as the same call of a command', () => {
  test.each(['A-17', 'gone'])('order %s', async (id) => {
    const listed = await throughMcp('tools/list', {});
    const tool = (await printed({ listed: () => [listed] })).get('order_read');
    const input = { id };
    const answer = await throughMcp('tools/call', {
      name: 'order_read',
      arguments: input,
    });
    rmSync(steps);
    const command = await throughCommand(['order_read', '--id', id]);
    expect(describeToolCall(tool ?? {}, { input, answer })).toEqual(command);
    expect(command).toMatchObject(
      id === 'gone'
        ? { name: { en: 'Order' }, reads: true, place: 'gone' }
        : {
            place: 'Example buyer',
            main: { value: 240, unit: 'EUR' },
            result: { total: 11 },
          },
    );
    expect('main' in command).toBe(id !== 'gone');
  });
});

describe('describeToolCall', () => {
  const input = { id: 'A-17' };
  const text = JSON.stringify(order);

  test.each<[string, unknown]>([
    ['structuredContent', { content: [], structuredContent: order }],
    ['JSON in the text of the result', { content: [{ type: 'text', text }] }],
    ['the list of content alone', [{ type: 'text', text }]],
    ['the text alone', text],
    ['the answer itself', order],
  ])('reads %s', (_name, answer) => {
    expect(describeToolCall({ shown }, { input, answer })).toMatchObject({
      place: 'Example buyer',
      main: { value: 240, unit: 'EUR' },
      result: { kind: 'list', total: 11 },
    });
  });

  test('a row has its brand as a simple name, and none when the answer has no such name', () => {
    const balances: ToolShown = {
      result: {
        kind: 'list',
        items: '{output.services}',
        item: { title: '{item.title}', brand: '{item.provider}' },
      },
    };
    const services = [
      { title: 'OpenRouter', provider: 'openrouter' },
      { title: 'Kie', provider: 'KIE' },
      { title: 'Other', provider: 'some other service' },
      { title: 'Nameless', provider: null },
    ];
    const seen = describeToolCall({ shown: balances }, { answer: { services } });
    expect(seen?.result).toEqual({
      kind: 'list',
      total: 4,
      items: [
        { title: 'OpenRouter', brand: 'openrouter' },
        { title: 'Kie', brand: 'kie' },
        { title: 'Other' },
        { title: 'Nameless' },
      ],
    });
  });

  test.each<[string, unknown]>([
    ['runs', undefined],
    ['was refused', { isError: true, content: [{ type: 'text', text }] }],
    ['answered in prose', 'Done.'],
    [
      'answered in several parts',
      [
        { type: 'text', text },
        { type: 'text', text },
      ],
    ],
    ['answered with a text that was cut', text.slice(0, 40)],
    ['answered with nothing', null],
  ])('a call that %s has its name and place only', (_name, answer) => {
    expect(describeToolCall({ reads: true, shown }, { input, answer })).toEqual({
      name: { en: 'Order', de: 'Bestellung' },
      reads: true,
      place: 'A-17',
    });
  });

  test('tells the action that was asked, before it answers too', () => {
    const lamps: ToolShown = {
      name: 'Lamps',
      action: {
        of: '{input.action}',
        cases: { list: { name: 'Which lamps', effect: 'read' }, off: { main: 'Off' } },
      },
    };
    const call = (action: string, answer?: unknown) =>
      describeToolCall({ reads: false, shown: lamps }, { input: { action }, answer });
    expect(call('list')).toEqual({ name: 'Which lamps', reads: true });
    expect(call('off')).toEqual({ name: 'Lamps', reads: false });
    expect(call('off', {})).toEqual({ name: 'Lamps', reads: false, main: 'Off' });
  });

  test('a main value made of what was asked needs no answer', () => {
    const asked: ToolShown = { main: '{input.id}' };
    expect(describeToolCall({ shown: asked }, { input })).toEqual({ main: 'A-17' });
    expect(
      describeToolCall(
        { shown: asked },
        { input, answer: { isError: true, content: [] } },
      ),
    ).toEqual({ main: 'A-17' });
  });

  test.each<[string, unknown]>([
    ['no description', undefined],
    ['null', null],
    ['a text', 'Order'],
    ['a key nobody knows', { ...shown, odd: 1 }],
    ['a value of a wrong form', { main: { value: 1 } }],
  ])('%s is no description, and nothing is thrown', (_name, given) => {
    expect(describeToolCall({ reads: true, shown: given }, { input })).toBeUndefined();
  });

  test('arguments that are no object leave their places empty', () => {
    expect(describeToolCall({ shown }, { input: 'A-17' })).toEqual({
      name: { en: 'Order', de: 'Bestellung' },
    });
    expect(describeToolCall({ shown }, {})).not.toHaveProperty('place');
  });
});

describe('the list of descriptions', () => {
  test('is the same from the operations and from what the server listed', async () => {
    const own = await printed({ services: [service] });
    const listed = await throughMcp('tools/list', {});
    expect(await printed({ listed: async () => [listed] })).toEqual(own);
    expect(own.get('order_read')).toEqual({
      operation: 'order_read',
      reads: true,
      shown,
    });
    expect(own.get('order_note')).toEqual({ operation: 'order_note' });
  });

  test('has the tools of a definition, and the first of two with one name', async () => {
    const lamp = defineRuntimeTool({
      name: 'order_read',
      description: 'Another one',
      identity: { serviceName: 'lamps', action: 'read', method: 'POST', effect: 'write' },
      input: z.object({}),
      output: z.object({}),
      shown: { name: 'Mine' },
      handler: () => ({}),
    });
    const listed = await throughMcp('tools/list', {});
    const tools = await printed({ runtimeTools: [lamp], listed: () => [listed] });
    expect([...tools.keys()]).toEqual(['order_read', 'order_note']);
    expect(tools.get('order_read')).toMatchObject({
      reads: false,
      shown: { name: 'Mine' },
    });
  });

  test('has the name the program gives it', async () => {
    const tools = await printed(
      { name: 'descriptions', services: [service] },
      'descriptions',
    );
    expect(tools.size).toBe(2);
  });

  test('a catalog that is absent or broken lists nothing', async () => {
    const listed = () => [
      undefined,
      null,
      'x',
      { tools: 1 },
      { tools: [1, { name: 2 }] },
    ];
    expect((await printed({ listed })).size).toBe(0);
  });
});
