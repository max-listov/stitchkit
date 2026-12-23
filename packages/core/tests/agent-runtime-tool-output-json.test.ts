/**
 * A tool's output reaches the model as `JSON.stringify` would write it: an optional field left
 * `undefined` drops its key, a `Date` becomes its ISO string. The model reads the same value in
 * the step that follows and in every later turn that reads the run back from the store, on the
 * durable runtime and on a stateless completion alike. An output JSON cannot carry (a BigInt, a
 * cycle) fails the call by name — tool and field path — instead of reaching the model as an empty
 * placeholder; a value the runtime only records is recorded as a marker naming the field.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { normalizePersistedToolInput } from '../src/agent-runtime/loop/run-approval-signature';
import {
  type AgentModelRequest,
  completeText,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import {
  type AgentTool,
  AgentToolError,
  defineAgentTool,
} from '../src/entrypoints/tools';
import {
  describeJsonRefusal,
  projectJson,
  recordedJson,
} from '../src/internal/json-stringify';

const usage = {
  inputTokens: { value: 1, provenance: 'provider-reported' as const },
  outputTokens: { value: 1, provenance: 'provider-reported' as const },
};

/** Every tool-result part the model was sent in `request`, serialized. */
function toolResults(request: AgentModelRequest | undefined): string[] {
  return (request?.messages ?? []).flatMap((message) =>
    message.role === 'tool' ? message.content.map((part) => JSON.stringify(part)) : [],
  );
}

function scriptedDriver() {
  return createScriptedModelDriver({
    steps: [
      [
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'list_tasks', input: '{}' },
        { type: 'finish', finishReason: 'tool-calls', usage },
      ],
      [
        { type: 'text-delta', id: 't', delta: 'done' },
        { type: 'finish', finishReason: 'stop', usage },
      ],
      [
        { type: 'text-delta', id: 't', delta: 'again' },
        { type: 'finish', finishReason: 'stop', usage },
      ],
    ],
  });
}

function returning(output: () => unknown): AgentTool {
  return defineAgentTool({ input: z.object({}), execute: output });
}

/** Runs one turn that calls `list_tasks` and a second turn that reads the first back. */
async function twoTurns(tool: AgentTool) {
  const driver = scriptedDriver();
  const runtime = createAgentRuntime({
    protocol: defineAgentProtocol({ context: z.object({}), inputMetadata: z.object({}) }),
    store: createMemoryAgentRuntimeStore(),
    models: {
      resolve: () => ({
        descriptor: {
          provider: 'scripted',
          modelId: 'scripted',
          contextWindow: 8_000,
          capabilities: [],
        },
        driver,
      }),
    },
    prompt: () => ({
      instructions: 'go',
      sections: [],
      instructionTokens: { provenance: 'unavailable' },
      contextDecision: 'unavailable',
    }),
    tools: () => ({ list_tasks: tool }),
    publish: () => undefined,
  });
  try {
    for (const key of ['first', 'second']) {
      const result = await runtime.submit({
        conversationId: 'tool-output-json',
        idempotencyKey: key,
        context: {},
        parts: [{ type: 'text', text: 'go' }],
      }).result;
      expect(result.reason).toBe('success');
    }
  } finally {
    await runtime.close();
  }
  return {
    sameRun: toolResults(driver.requests[1]),
    nextTurn: toolResults(driver.requests[2]),
  };
}

const OMITTED = 'Non-JSON tool output omitted';

describe('a tool output reaches the model as JSON.stringify writes it', () => {
  test('an undefined field drops its key; the rest of the output stays', async () => {
    const { sameRun, nextTurn } = await twoTurns(
      returning(() => ({ items: [{ a: 1, b: undefined }] })),
    );
    for (const sent of [sameRun, nextTurn]) {
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('"output":{"type":"json","value":{"items":[{"a":1}]}}');
      expect(sent[0]).not.toContain(OMITTED);
    }
  });

  test('toJSON, a non-finite number and an undefined array item follow JSON.stringify', async () => {
    const at = new Date('2026-12-01T14:47:00.000Z');
    const output = {
      at,
      ratio: Number.NaN,
      list: [1, undefined, () => 2],
      skip: () => 3,
    };
    const { sameRun, nextTurn } = await twoTurns(returning(() => output));
    for (const sent of [sameRun, nextTurn]) {
      expect(sent[0]).toContain(`"value":${JSON.stringify(output)}`);
    }
  });

  test('the last chunk of a streaming tool is read the same way', async () => {
    const tool = defineAgentTool({
      input: z.object({}),
      async *execute() {
        yield { items: [], done: false };
        yield { items: [{ a: 1, b: undefined }], done: true };
      },
    });
    const { sameRun, nextTurn } = await twoTurns(tool);
    for (const sent of [sameRun, nextTurn]) {
      expect(sent[0]).toContain('"value":{"items":[{"a":1}],"done":true}');
    }
  });

  test('a toModelOutput JSON value is read the same way, live and when a later turn replays it', async () => {
    const tool = defineAgentTool({
      input: z.object({}),
      execute: () => ({ count: 7, label: 'x', at: new Date(0) }),
      // JavaScript, or a value typed `any`, can hand back what the type would refuse.
      toModelOutput: ({ output }) => {
        const value = JSON.parse(
          JSON.stringify({ summary: `${output.count} ${output.label}` }),
        );
        value.note = undefined;
        return { type: 'json', value };
      },
    });
    const { sameRun, nextTurn } = await twoTurns(tool);
    for (const sent of [sameRun, nextTurn]) {
      expect(sent[0]).toContain('"output":{"type":"json","value":{"summary":"7 x"}}');
    }
  });

  test('a tool with toModelOutput still fails the call on an output JSON cannot carry', async () => {
    const tool = defineAgentTool({
      input: z.object({}),
      execute: () => ({ count: 7n }),
      toModelOutput: () => ({ type: 'text', value: 'seven' }),
    });
    const { sameRun, nextTurn } = await twoTurns(tool);
    for (const sent of [sameRun, nextTurn]) {
      expect(sent[0]).toContain(
        'ran, but its output cannot be sent as JSON: a BigInt at count',
      );
      expect(sent[0]).not.toContain('seven');
    }
  });

  test('a stateless completion sends the same value', async () => {
    const driver = scriptedDriver();
    const result = await completeText({
      driver,
      prompt: 'go',
      tools: { list_tasks: returning(() => ({ items: [{ a: 1, b: undefined }] })) },
      maxSteps: 2,
    });
    expect(result.text).toBe('done');
    expect(toolResults(driver.requests[1])[0]).toContain(
      '"output":{"type":"json","value":{"items":[{"a":1}]}}',
    );
  });
});

describe('what the runtime only records is recorded, not substituted and not a failure', () => {
  test("a provider-executed tool's result and a raw provider chunk", async () => {
    const driver = createScriptedModelDriver({
      steps: [
        [
          {
            type: 'tool-call',
            toolCallId: 'srv-1',
            toolName: 'web_search',
            input: '{}',
            providerExecuted: true,
          },
          {
            type: 'tool-result',
            toolCallId: 'srv-1',
            toolName: 'web_search',
            result: { hits: [{ a: 1, b: undefined }] },
            providerExecuted: true,
          },
          {
            type: 'tool-call',
            toolCallId: 'srv-2',
            toolName: 'code_exec',
            input: '{}',
            providerExecuted: true,
          },
          {
            type: 'tool-result',
            toolCallId: 'srv-2',
            toolName: 'code_exec',
            result: { code: 'E', id: 1n },
            providerExecuted: true,
            isError: true,
          },
          { type: 'raw', rawValue: { chunk: 1n } },
          { type: 'text-delta', id: 't', delta: 'found' },
          { type: 'finish', finishReason: 'stop', usage },
        ],
      ],
    });
    const runtime = createAgentRuntime({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
      }),
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'scripted',
            modelId: 'scripted',
            contextWindow: 8_000,
            capabilities: [],
          },
          driver,
        }),
      },
      prompt: () => ({
        instructions: 'go',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: () => ({}),
      publish: () => undefined,
    });
    try {
      const result = await runtime.submit({
        conversationId: 'provider-output-json',
        idempotencyKey: 'only',
        context: {},
        parts: [{ type: 'text', text: 'go' }],
      }).result;
      expect(result.reason).toBe('success');
      const parts = JSON.stringify(result.message.parts);
      expect(parts).toContain('"output":{"hits":[{"a":1}]}');
      expect(parts).toContain('{"unrecordable":"a BigInt at chunk"}');
      // A provider's failure whose detail JSON cannot carry: the record keeps what the model read.
      expect(parts).toContain(
        '"outcome":"error","output":{"message":"Tool execution failed"}',
      );
      expect(parts).not.toContain(OMITTED);
    } finally {
      await runtime.close();
    }
  });
});

describe('an output JSON cannot carry fails the call by name', () => {
  test('a BigInt names the tool and the field path, and says the tool ran', async () => {
    const { sameRun, nextTurn } = await twoTurns(
      returning(() => ({ items: [{ a: 1, n: 2n }] })),
    );
    for (const sent of [sameRun, nextTurn]) {
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('list_tasks');
      expect(sent[0]).toContain(
        'ran, but its output cannot be sent as JSON: a BigInt at items.0.n',
      );
      expect(sent[0]).not.toContain(OMITTED);
    }
  });

  test('a cycle names the tool and the field path', async () => {
    const node: Record<string, unknown> = { name: 'root' };
    node.self = { parent: node };
    const { sameRun, nextTurn } = await twoTurns(returning(() => node));
    for (const sent of [sameRun, nextTurn]) {
      expect(sent[0]).toContain('a cycle at self.parent');
      expect(sent[0]).not.toContain(OMITTED);
    }
  });

  test('a toModelOutput value JSON cannot carry fails the call the same way', async () => {
    // JavaScript, or a value typed `any`, can hand back what the type would refuse.
    const value = JSON.parse('{}');
    value.n = 1n;
    const failing = defineAgentTool({
      input: z.object({}),
      execute: () => ({ ok: true }),
      toModelOutput: () => ({ type: 'json', value }),
    });
    const { sameRun, nextTurn } = await twoTurns(failing);
    for (const sent of [sameRun, nextTurn]) {
      expect(sent[0]).toContain(
        'its toModelOutput value cannot be sent as JSON: a BigInt at n',
      );
    }
  });

  test('an AgentToolError whose detail JSON cannot carry records what the model was told', async () => {
    const tool = defineAgentTool({
      input: z.object({}),
      execute: () => {
        throw new AgentToolError({ code: 'TOO_BIG', size: 1n });
      },
    });
    const { sameRun, nextTurn } = await twoTurns(tool);
    for (const sent of [sameRun, nextTurn]) {
      expect(sent[0]).toContain('Tool execution failed');
      expect(sent[0]).not.toContain(OMITTED);
    }
  });
});

describe('projectJson reads back exactly what JSON.stringify writes', () => {
  const sparse: unknown[] = [1];
  sparse[3] = 4;
  const cases: Record<string, unknown> = {
    'undefined root': undefined,
    'function root': () => 1,
    'symbol in an object and an array': { s: Symbol('x'), list: [Symbol('y')] },
    'nested undefined': { a: { b: undefined, c: [undefined, { d: undefined }] } },
    'non-finite numbers and -0': [Number.NaN, Number.POSITIVE_INFINITY, -0],
    'boxed primitives': { n: Object(1), s: Object('x'), b: Object(false) },
    'a toJSON that receives its key': { at: { toJSON: (key: string) => `key:${key}` } },
    'a Date and a URL': { at: new Date(0), url: new URL('https://example.invalid/a') },
    'a Map and a Set': { map: new Map([['k', 1]]), set: new Set([1]) },
    'a sparse array': sparse,
    'a shared reference is not a cycle': (() => {
      const shared = { x: 1 };
      return { a: shared, b: [shared] };
    })(),
  };
  for (const [name, value] of Object.entries(cases)) {
    test(name, () => {
      const written = JSON.stringify(value);
      expect(projectJson(value)).toEqual({
        ok: true,
        value: written === undefined ? null : JSON.parse(written),
      });
    });
  }

  test('an own __proto__ key is dropped, as z.json() drops it, and sets no prototype', () => {
    const input = JSON.parse('{"__proto__":{"isAdmin":true},"a":1}');
    const projected = projectJson(input);
    expect(projected).toEqual({ ok: true, value: z.json().parse(input) });
    expect(
      projected.ok && Reflect.get(Object(projected.value), 'isAdmin'),
    ).toBeUndefined();
  });

  test('a tool input is persisted and signed as the stringify-and-parse round trip gave it', () => {
    const input = {
      at: new Date(0),
      skip: undefined,
      list: [undefined, -0],
      nested: { a: 1 },
    };
    expect(normalizePersistedToolInput(input)).toEqual(
      z.json().parse(JSON.parse(JSON.stringify(input))),
    );
    expect(normalizePersistedToolInput(undefined)).toBeNull();
  });

  test('boxed primitives unwrap as JSON.stringify unwraps them', () => {
    const cases: unknown[] = [
      Object.assign(Object(42), { valueOf: () => 'not-a-number' }),
      Object.assign(Object('abc'), { toString: () => 'xyz' }),
      Object(false),
    ];
    for (const value of cases) {
      const written = JSON.stringify({ value });
      expect(projectJson({ value })).toEqual({ ok: true, value: JSON.parse(written) });
    }
    const boxedBigInt = Object.assign(Object(1n), { valueOf: () => 42 });
    expect(projectJson({ boxedBigInt })).toEqual({
      ok: false,
      refusal: { reason: 'bigint', path: 'boxedBigInt' },
    });
  });

  test('refusals name the reason and the path', () => {
    const cycle: Record<string, unknown> = {};
    cycle.list = [{ back: cycle }];
    const throwing = {
      get boom(): never {
        throw new Error('secret');
      },
    };
    expect(projectJson({ items: [{ n: 1n }] })).toEqual({
      ok: false,
      refusal: { reason: 'bigint', path: 'items.0.n' },
    });
    expect(projectJson(cycle)).toEqual({
      ok: false,
      refusal: { reason: 'cycle', path: 'list.0.back' },
    });
    expect(projectJson({ a: throwing })).toEqual({
      ok: false,
      refusal: { reason: 'threw', path: 'a.boom' },
    });
    expect(projectJson(2n)).toEqual({
      ok: false,
      refusal: { reason: 'bigint', path: '' },
    });
    expect(projectJson({ boxed: Object(3n) })).toEqual({
      ok: false,
      refusal: { reason: 'bigint', path: 'boxed' },
    });
    const keysThrow = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('revoked');
        },
      },
    );
    const lengthThrows = new Proxy([], {
      get(target, key) {
        if (key === 'length') throw new Error('boom');
        return Reflect.get(target, key);
      },
    });
    expect(projectJson({ arr: lengthThrows })).toEqual({
      ok: false,
      refusal: { reason: 'threw', path: 'arr' },
    });
    const protoBigInt = Object.defineProperty({ a: 1 }, '__proto__', {
      value: 1n,
      enumerable: true,
    });
    expect(projectJson(protoBigInt)).toEqual({
      ok: false,
      refusal: { reason: 'bigint', path: '__proto__' },
    });
    expect(projectJson({ proxy: keysThrow })).toEqual({
      ok: false,
      refusal: { reason: 'threw', path: 'proxy' },
    });
  });

  test('a refusal message keeps a deep path short', () => {
    const deep = `${'a.'.repeat(500)}n`;
    const text = describeJsonRefusal({ reason: 'bigint', path: deep });
    expect(text.length).toBeLessThan(230);
    expect(text.startsWith('a BigInt at a.a.')).toBe(true);
  });

  test('a value the runtime only records becomes a marker naming the field, not data', () => {
    expect(recordedJson({ items: [{ n: 1n }] })).toEqual({
      unrecordable: 'a BigInt at items.0.n',
    });
    expect(recordedJson(1n)).toEqual({ unrecordable: 'a BigInt at the root' });
    expect(normalizePersistedToolInput({ id: 1n })).toEqual({
      unrecordable: 'a BigInt at id',
    });
  });
});
