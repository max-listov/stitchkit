/**
 * What a tool's `toModelOutput` showed the model in the live step is what a later turn sends
 * again: the run records it, and `toModelOutput` is not called a second time on the JSON form
 * of the output, where a `Date` is already a string. A record without it — written before the
 * field existed, branched, or holding a file part — is replayed through `toModelOutput` as before.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { ExecutorMessagePartSchema } from '../src/agent-executor/vocabulary';
import {
  AgentMessagePartSchema,
  type AgentModelRequest,
  type AgentRuntimeStore,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
  projectAgentHistory,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import {
  type AgentTool,
  type AgentToolSet,
  defineAgentTool,
  defineRuntimeTool,
  mountAgentTools,
} from '../src/entrypoints/tools';
import { branch, branchTurn } from './support/agent-branch-fixture';

const usage = {
  inputTokens: { value: 1, provenance: 'provider-reported' as const },
  outputTokens: { value: 1, provenance: 'provider-reported' as const },
};

/** The `output` of every tool-result part the model was sent in `request`. */
function toolOutputs(request: AgentModelRequest | undefined): unknown[] {
  return (request?.messages ?? []).flatMap((message) =>
    message.role === 'tool'
      ? message.content.map((part) => Reflect.get(part, 'output'))
      : [],
  );
}

/** Runs one turn that calls `report` and a second turn that reads the first back. */
async function twoTurns(tools: AgentToolSet, store: AgentRuntimeStore) {
  const driver = createScriptedModelDriver({
    steps: [
      [
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'report', input: '{}' },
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
  const runtime = createAgentRuntime({
    protocol: defineAgentProtocol({ context: z.object({}), inputMetadata: z.object({}) }),
    store,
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
    tools: () => tools,
    publish: () => undefined,
  });
  const reasons: string[] = [];
  try {
    for (const key of ['first', 'second']) {
      const result = await runtime.submit({
        conversationId: 'model-output-record',
        idempotencyKey: key,
        context: {},
        parts: [{ type: 'text', text: 'go' }],
      }).result;
      reasons.push(result.reason);
    }
  } finally {
    await runtime.close();
  }
  return {
    reasons,
    sameRun: toolOutputs(driver.requests[1]),
    nextTurn: toolOutputs(driver.requests[2]),
  };
}

/** A tool whose `toModelOutput` reads its raw output: a `Date` only the live step holds. */
function datedTool(calls: { count: number }): AgentTool {
  return defineAgentTool({
    input: z.object({}),
    execute: () => ({ at: new Date(0) }),
    toModelOutput: ({ output }) => {
      calls.count += 1;
      return { type: 'text', value: `at ${output.at.toISOString()}` };
    },
  });
}

describe('a later turn sends what toModelOutput showed the model', () => {
  test('a toModelOutput that reads a Date: both turns succeed and read the same text', async () => {
    const calls = { count: 0 };
    const { reasons, sameRun, nextTurn } = await twoTurns(
      { report: datedTool(calls) },
      createMemoryAgentRuntimeStore(),
    );
    expect(reasons).toEqual(['success', 'success']);
    const shown = { type: 'text', value: 'at 1970-01-01T00:00:00.000Z' };
    expect(sameRun).toEqual([shown]);
    expect(nextTurn).toEqual([shown]);
    // Shown once, recorded, read back: not presented again from the JSON form.
    expect(calls.count).toBe(1);
  });

  test('a mounted presenter over a z.date() output is read back as presented', async () => {
    const tools = mountAgentTools([], {
      access: { open: 'local-operator' },
      runtimeTools: [
        defineRuntimeTool({
          name: 'report',
          description: 'Report the time',
          identity: { serviceName: 'clock', action: 'report', method: 'GET' },
          input: z.object({}),
          output: z.object({ at: z.date() }),
          handler: () => ({ at: new Date(0) }),
          present: {
            agent: (data) => ({ type: 'text', value: `PRESENTED ${data.at.getTime()}` }),
          },
        }),
      ],
    });
    const { reasons, sameRun, nextTurn } = await twoTurns(
      tools,
      createMemoryAgentRuntimeStore(),
    );
    expect(reasons).toEqual(['success', 'success']);
    expect(sameRun).toEqual([{ type: 'text', value: 'PRESENTED 0' }]);
    expect(nextTurn).toEqual(sameRun);
  });

  test('a string output without toModelOutput is text in both turns', async () => {
    const tools = {
      report: defineAgentTool({ input: z.object({}), execute: () => 'plain' }),
    };
    const { sameRun, nextTurn } = await twoTurns(tools, createMemoryAgentRuntimeStore());
    expect(sameRun).toEqual([{ type: 'text', value: 'plain' }]);
    expect(nextTurn).toEqual(sameRun);
  });
});

describe('a record without the model output is replayed through toModelOutput', () => {
  test('a record written before the field existed', async () => {
    const store = createMemoryAgentRuntimeStore();
    const calls = { count: 0 };
    const jsonReader = defineAgentTool({
      input: z.object({}),
      execute: () => ({ n: 1 }),
      toModelOutput: ({ output }) => {
        calls.count += 1;
        return { type: 'text', value: `n=${output.n}` };
      },
    });
    await twoTurns({ report: jsonReader }, store);
    const { messages } = await store.loadSnapshot('model-output-record');
    const recorded = messages.flatMap((message) =>
      message.parts.filter((part) => part.type === 'tool-result'),
    );
    expect(recorded.map((part) => part.modelOutput)).toEqual([
      { type: 'text', value: 'n=1' },
    ]);

    const before = messages.map((message) => ({
      ...message,
      parts: message.parts.map((part) =>
        part.type === 'tool-result' ? { ...part, modelOutput: undefined } : part,
      ),
    }));
    calls.count = 0;
    const projected = await projectAgentHistory(before, {
      tools: { report: jsonReader },
    });
    expect(JSON.stringify(projected)).toContain('"output":{"type":"text","value":"n=1"}');
    expect(calls.count).toBe(1);
  });

  test('an output with a file part is not recorded: its bytes stay out of the run record', async () => {
    const calls = { count: 0 };
    const withFile = defineAgentTool({
      input: z.object({}),
      execute: () => ({ ok: true }),
      toModelOutput: () => {
        calls.count += 1;
        return {
          type: 'content',
          value: [
            { type: 'text', text: 'see file' },
            {
              type: 'file',
              data: { type: 'data', data: 'AQID' },
              mediaType: 'image/png',
            },
          ],
        };
      },
    });
    const store = createMemoryAgentRuntimeStore();
    const { reasons } = await twoTurns({ report: withFile }, store);
    expect(reasons).toEqual(['success', 'success']);
    expect(calls.count).toBe(2);
    const { messages } = await store.loadSnapshot('model-output-record');
    expect(JSON.stringify(messages)).not.toContain('modelOutput');
  });

  test('a branch does not carry it: the branch presents its own rekeyed output', async () => {
    const store = createMemoryAgentRuntimeStore();
    await branchTurn(store, 'source', 'first', [
      { type: 'tool-call', callId: 'call', toolName: 'example', input: {} },
      {
        type: 'tool-result',
        callId: 'call',
        toolName: 'example',
        outcome: 'success',
        output: { value: 'stored' },
        modelOutput: { type: 'text', value: 'shown in the source' },
      },
    ]);
    const result = await branch(store, {
      requestKey: 'copy',
      destinationConversationId: 'copy',
      source: { kind: 'conversation', conversationId: 'source', throughRunId: 'first' },
    });
    expect(result.outcome).toBe('created');
    const source = JSON.stringify((await store.loadSnapshot('source')).messages);
    const copy = JSON.stringify((await store.loadSnapshot('copy')).messages);
    expect(source).toContain('shown in the source');
    expect(copy).toContain('"output":{"value":"stored"}');
    expect(copy).not.toContain('modelOutput');
  });
});

describe('the executor wire does not carry it', () => {
  test('a wire part is every block of a message part except runtime-only tool-input parts and tool-result modelOutput', () => {
    const types = (options: readonly { readonly shape: Record<string, unknown> }[]) =>
      options
        .map((option) => String(Reflect.get(Object(option.shape.type), 'value')))
        .sort();
    const runtimeOnlyTypes = new Set(['tool-input-request', 'tool-input-response']);
    expect(types(ExecutorMessagePartSchema.options)).toEqual(
      types(AgentMessagePartSchema.options).filter((type) => !runtimeOnlyTypes.has(type)),
    );
    expect(types(AgentMessagePartSchema.options)).toContain('tool-result');
    expect(types(AgentMessagePartSchema.options)).toContain('tool-input-request');
    expect(types(AgentMessagePartSchema.options)).toContain('tool-input-response');

    expect(
      ExecutorMessagePartSchema.safeParse({
        type: 'tool-input-request',
        inputId: 'inp-1',
        callId: 'call-1',
        prompt: 'Confirm?',
      }).success,
    ).toBe(false);
    expect(
      ExecutorMessagePartSchema.safeParse({
        type: 'tool-input-response',
        inputId: 'inp-1',
        answer: { text: 'yes' },
      }).success,
    ).toBe(false);

    const recorded = {
      type: 'tool-result',
      callId: 'call',
      toolName: 'example',
      outcome: 'success',
      output: { value: 'stored' },
      modelOutput: { type: 'text', value: 'shown' },
    };
    expect(JSON.stringify(AgentMessagePartSchema.parse(recorded))).toBe(
      JSON.stringify(recorded),
    );
    const { modelOutput: _recordOnly, ...spoken } = recorded;
    expect(JSON.stringify(ExecutorMessagePartSchema.parse(recorded))).toBe(
      JSON.stringify(spoken),
    );
  });
});
