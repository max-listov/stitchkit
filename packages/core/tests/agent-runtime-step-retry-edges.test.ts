/**
 * Edges of repeating one step's model call, in the runtime and in standalone completions:
 * when a retry is announced relative to its backoff, what a subscriber that joined mid-run
 * withdraws, that a slow `parts` consumer is not a silent provider, that a discarded call's
 * usage survives a stream that throws while draining, and that both entries agree on which
 * provider parts mean a tool has acted.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type AgentModelDriver,
  type AgentModelStreamPart,
  AgentProviderError,
  type AgentRuntimeEvent,
  type AgentUsage,
  type CompleteStreamPart,
  completeText,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
  streamComplete,
} from '../src/entrypoints/agent-runtime';
import {
  createAgentControlView,
  reduceAgentControlEvent,
} from '../src/entrypoints/agent-runtime/browser';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { defineAgentTool } from '../src/entrypoints/tools';

const usage = {
  inputTokens: { value: 1, provenance: 'provider-reported' as const },
  outputTokens: { value: 1, provenance: 'provider-reported' as const },
};

const unavailable = () =>
  new AgentProviderError('Temporary 503', {
    provider: 'scripted',
    statusCode: 503,
  });

type RuntimeOptions = Parameters<typeof createAgentRuntime>[0];

function scriptedRuntime(
  driver: AgentModelDriver,
  loop: NonNullable<RuntimeOptions['loop']>,
  events: AgentRuntimeEvent[],
  store = createMemoryAgentRuntimeStore(),
) {
  return createAgentRuntime({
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
    tools: () => ({
      effect: defineAgentTool({ input: z.object({}), execute: () => ({ ok: true }) }),
    }),
    loop,
    publish: (event) => {
      events.push(event);
    },
  });
}

function submit(runtime: ReturnType<typeof scriptedRuntime>, conversationId: string) {
  return runtime.submit({
    conversationId,
    idempotencyKey: conversationId,
    context: {},
    parts: [{ type: 'text', text: 'go' }],
  }).result;
}

/** A provider stream that yields `parts` and then throws `error`, as a reset socket does. */
function throwingAfter(parts: readonly AgentModelStreamPart[], error: unknown) {
  return () => ({
    parts: {
      async *[Symbol.asyncIterator]() {
        for (const part of parts) yield part;
        throw error;
      },
    },
  });
}

describe('a retry is announced after its backoff', () => {
  test('a run stopped during the backoff records no retry/started and publishes no attempt-reset', async () => {
    const events: AgentRuntimeEvent[] = [];
    const store = createMemoryAgentRuntimeStore();
    const driver = createScriptedModelDriver({
      steps: [
        [
          { type: 'text-delta', id: 't', delta: 'partial' },
          { type: 'error', error: unavailable() },
        ],
        [
          { type: 'text-delta', id: 't', delta: 'never' },
          { type: 'finish', finishReason: 'stop', usage },
        ],
      ],
    });
    const runtime = scriptedRuntime(
      driver,
      { retry: { maxAttempts: 3, delayMs: () => 5_000 }, maxDurationMs: 200 },
      events,
      store,
    );
    try {
      const result = await submit(runtime, 'backoff-stop');
      expect(result.reason).toBe('timeout');
      expect(driver.requests).toHaveLength(1);
      const kinds = (
        await store.readEvents({ conversationId: 'backoff-stop', limit: 100 })
      ).items
        .map((event) => event.kind)
        .filter((kind) => kind.startsWith('retry/'));
      expect(kinds).toEqual(['retry/scheduled']);
      expect(events.some((event) => event.type === 'attempt-reset')).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  test('retry/started and attempt-reset follow the pause, not precede it', async () => {
    const events: AgentRuntimeEvent[] = [];
    const store = createMemoryAgentRuntimeStore();
    const delayMs = 120;
    let discardedAt = 0;
    let resetAt = 0;
    const driver = createScriptedModelDriver({
      steps: [
        [
          { type: 'text-delta', id: 't', delta: 'partial' },
          { type: 'error', error: unavailable() },
        ],
        [
          { type: 'text-delta', id: 't', delta: 'done' },
          { type: 'finish', finishReason: 'stop', usage },
        ],
      ],
    });
    const runtime = createAgentRuntime({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
      }),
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
      tools: () => ({}),
      loop: {
        retry: { maxAttempts: 2, delayMs: () => delayMs },
        onAttemptDiscarded: () => {
          discardedAt = performance.now();
        },
      },
      publish: (event) => {
        if (event.type === 'attempt-reset') resetAt = performance.now();
        events.push(event);
      },
    });
    try {
      const result = await submit(runtime, 'backoff-order');
      expect(result.reason).toBe('success');
      expect(resetAt - discardedAt).toBeGreaterThanOrEqual(delayMs - 10);
    } finally {
      await runtime.close();
    }
  });

  test('a standalone completion still announces attempt-reset before its pause', async () => {
    const delayMs = 120;
    let resetAt = 0;
    let secondCallAt = 0;
    const driver = createScriptedModelDriver({
      onRequest: (_request, index) => {
        if (index === 1) secondCallAt = performance.now();
      },
      steps: [
        [{ type: 'error', error: unavailable() }],
        [
          { type: 'text-delta', id: 't', delta: 'done' },
          { type: 'finish', finishReason: 'stop', usage },
        ],
      ],
    });
    const result = await completeText({
      driver,
      prompt: 'go',
      retry: { maxAttempts: 2, delayMs: () => delayMs },
      onPart: (part: CompleteStreamPart) => {
        if (part.type === 'attempt-reset') resetAt = performance.now();
      },
    });
    expect(result.text).toBe('done');
    expect(secondCallAt - resetAt).toBeGreaterThanOrEqual(delayMs - 10);
  });
});

describe('attempt-reset withdraws the failed call for a subscriber that joined mid-run', () => {
  test('a view reduced from after the earlier step keeps only what follows the reset', async () => {
    const events: AgentRuntimeEvent[] = [];
    const driver = createScriptedModelDriver({
      steps: [
        [
          { type: 'reasoning-start', id: 'r0' },
          { type: 'reasoning-delta', id: 'r0', delta: 'think ' },
          { type: 'reasoning-end', id: 'r0' },
          { type: 'text-delta', id: 't0', delta: 'Draft ' },
          { type: 'tool-call', toolCallId: 'effect-1', toolName: 'effect', input: '{}' },
          { type: 'finish', finishReason: 'tool-calls', usage },
        ],
        [
          { type: 'reasoning-start', id: 'r1' },
          { type: 'reasoning-delta', id: 'r1', delta: 'half' },
          { type: 'text-delta', id: 't1', delta: 'BAD_PARTIAL' },
          { type: 'error', error: unavailable() },
        ],
        [
          { type: 'text-delta', id: 't2', delta: 'done' },
          { type: 'finish', finishReason: 'stop', usage },
        ],
      ],
    });
    const runtime = scriptedRuntime(
      driver,
      { retry: { maxAttempts: 2, delayMs: () => 0 } },
      events,
    );
    try {
      const result = await submit(runtime, 'joined');
      expect(result.reason).toBe('success');
      // A subscriber that (re)connected after step 0: its transient view starts empty.
      const joinedAt = events.findIndex(
        (event) => event.type === 'reasoning-delta' && event.textDelta === 'half',
      );
      expect(joinedAt).toBeGreaterThan(0);
      let joined = createAgentControlView();
      let fromStart = createAgentControlView();
      for (const [index, event] of events.entries()) {
        if (event.type === 'terminal') break;
        fromStart = reduceAgentControlEvent(fromStart, event);
        if (index >= joinedAt) joined = reduceAgentControlEvent(joined, event);
      }
      const late = joined.conversations.joined?.transientByRun[result.run.id];
      expect(late?.text).toBe('done');
      expect(late?.reasoning).toBe('');
      const early = fromStart.conversations.joined?.transientByRun[result.run.id];
      expect(early?.text).toBe('Draft done');
      expect(early?.reasoning).toBe('think ');
    } finally {
      await runtime.close();
    }
  });
});

describe('a slow parts consumer is not a silent provider', () => {
  const flood = () => {
    const calls = { count: 0 };
    const parts: AgentModelStreamPart[] = [
      ...Array.from({ length: 80 }, (_, index) => ({
        type: 'text-delta' as const,
        id: 't',
        delta: `${index},`,
      })),
      { type: 'finish', finishReason: 'stop', usage },
    ];
    const driver: AgentModelDriver = {
      provider: 'scripted',
      modelId: 'scripted',
      async stream() {
        calls.count += 1;
        return {
          parts: {
            async *[Symbol.asyncIterator]() {
              for (const part of parts) yield part;
            },
          },
        };
      },
    };
    return { calls, driver };
  };

  test('a consumer that holds the full buffer past idleTimeoutMs ends the call without a paid retry', async () => {
    const { calls, driver } = flood();
    const stream = streamComplete({
      driver,
      prompt: 'go',
      idleTimeoutMs: 50,
      retry: { maxAttempts: 2, delayMs: () => 0 },
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const error = await stream.result.then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(AgentProviderError);
    expect(error).toMatchObject({ failureReason: 'timeout' });
    expect(String(error)).toContain('consumer held a part');
    expect(calls.count).toBe(1);
  });

  test('a consumer that reads within idleTimeoutMs gets every part from one call', async () => {
    const { calls, driver } = flood();
    const stream = streamComplete({
      driver,
      prompt: 'go',
      idleTimeoutMs: 200,
      retry: { maxAttempts: 2, delayMs: () => 0 },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    let deltas = 0;
    for await (const part of stream.parts) {
      if (part.type === 'text-delta') deltas += 1;
    }
    expect((await stream.result).finishReason).toBe('stop');
    expect(deltas).toBe(80);
    expect(calls.count).toBe(1);
  });
});

describe('a discarded call keeps its usage when the stream throws while draining', () => {
  const failedThenThrows = () =>
    throwingAfter(
      [
        { type: 'text-delta', id: 't', delta: 'partial' },
        { type: 'error', error: unavailable() },
        {
          type: 'finish',
          finishReason: 'error',
          usage: {
            inputTokens: { value: 100, provenance: 'provider-reported' },
            outputTokens: { value: 20, provenance: 'provider-reported' },
          },
        },
      ],
      new AgentProviderError('socket reset', { provider: 'scripted', statusCode: 502 }),
    );
  const recovered: AgentModelStreamPart[] = [
    { type: 'text-delta', id: 't', delta: 'done' },
    { type: 'finish', finishReason: 'stop', usage },
  ];

  test('in the runtime', async () => {
    const discarded: { attempt: number; usage?: AgentUsage }[] = [];
    const driver = createScriptedModelDriver({ steps: [failedThenThrows(), recovered] });
    const runtime = scriptedRuntime(
      driver,
      {
        retry: { maxAttempts: 2, delayMs: () => 0 },
        onAttemptDiscarded: ({ attempt, usage: spent }) => {
          discarded.push({ attempt, ...(spent !== undefined && { usage: spent }) });
        },
      },
      [],
    );
    try {
      const result = await submit(runtime, 'drain-throws');
      expect(result.reason).toBe('success');
      expect(discarded).toHaveLength(1);
      expect(discarded[0]?.usage?.inputTokens.value).toBe(100);
      expect(discarded[0]?.usage?.outputTokens.value).toBe(20);
    } finally {
      await runtime.close();
    }
  });

  test('in a standalone completion', async () => {
    const discarded: { attempt: number; usage?: AgentUsage }[] = [];
    const driver = createScriptedModelDriver({ steps: [failedThenThrows(), recovered] });
    const result = await completeText({
      driver,
      prompt: 'go',
      retry: { maxAttempts: 2, delayMs: () => 0 },
      onAttemptDiscarded: ({ attempt, usage: spent }) => {
        discarded.push({ attempt, ...(spent !== undefined && { usage: spent }) });
      },
    });
    expect(result.text).toBe('done');
    expect(discarded).toHaveLength(1);
    expect(discarded[0]?.usage?.inputTokens.value).toBe(100);
  });
});

describe('both entries agree that a preliminary tool result means a tool has acted', () => {
  const preliminaryThenFails: AgentModelStreamPart[] = [
    {
      type: 'tool-result',
      toolCallId: 'search-1',
      toolName: 'web_search',
      result: { status: 'searching' },
      providerExecuted: true,
      preliminary: true,
    },
    { type: 'error', error: unavailable() },
  ];
  const recovered: AgentModelStreamPart[] = [
    { type: 'text-delta', id: 't', delta: 'done' },
    { type: 'finish', finishReason: 'stop', usage },
  ];

  test('the runtime does not repeat the call', async () => {
    const driver = createScriptedModelDriver({
      steps: [preliminaryThenFails, recovered],
    });
    const runtime = scriptedRuntime(
      driver,
      { retry: { maxAttempts: 2, delayMs: () => 0 } },
      [],
    );
    try {
      const result = await submit(runtime, 'preliminary');
      expect(result.reason).not.toBe('success');
      expect(driver.requests).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  });

  test('a standalone completion does not repeat the call', async () => {
    const driver = createScriptedModelDriver({
      steps: [preliminaryThenFails, recovered],
    });
    await expect(
      completeText({ driver, prompt: 'go', retry: { maxAttempts: 2, delayMs: () => 0 } }),
    ).rejects.toThrow('Temporary 503');
    expect(driver.requests).toHaveLength(1);
  });
});
