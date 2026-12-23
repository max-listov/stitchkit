/**
 * `createAgentRuntime` and `completeText` run one loop of model steps; they differ only in the
 * port around it. The same scripted scenario must leave the same trace in both: which step
 * calls the model, which tool runs, which call is discarded and why, and how the run ends —
 * and the same idle deadline when the caller sets none.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import {
  type AgentModelStreamPart,
  AgentProviderError,
  type AgentUsage,
  completeText,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { defineAgentTool } from '../src/entrypoints/tools';

const usage: AgentUsage = {
  inputTokens: { value: 1, provenance: 'provider-reported' },
  outputTokens: { value: 1, provenance: 'provider-reported' },
};

type ScriptStep = readonly AgentModelStreamPart[] | { readonly throw: unknown };

const unavailable = () =>
  new AgentProviderError('Temporary 503', { provider: 'scripted', statusCode: 503 });

/** Step 0 runs a tool; step 1's first call fails mid-stream; its second call answers. */
const failAfterToolStep: readonly ScriptStep[] = [
  [
    { type: 'tool-call', toolCallId: 'effect-1', toolName: 'effect', input: '{}' },
    { type: 'finish', finishReason: 'tool-calls', usage },
  ],
  [
    { type: 'text-delta', id: 't', delta: 'par' },
    { type: 'error', error: unavailable() },
  ],
  [
    { type: 'text-delta', id: 't', delta: 'done' },
    { type: 'finish', finishReason: 'stop', usage },
  ],
];

/** The failing call already carried a provider-executed tool call: that tool acted, no repeat. */
const failAfterProviderToolCall: readonly ScriptStep[] = [
  [
    {
      type: 'tool-call',
      toolCallId: 'search-1',
      toolName: 'web_search',
      input: '{}',
      providerExecuted: true,
    },
    { type: 'error', error: unavailable() },
  ],
  [
    { type: 'text-delta', id: 't', delta: 'never' },
    { type: 'finish', finishReason: 'stop', usage },
  ],
];

function scenario(script: readonly ScriptStep[]) {
  const trace: string[] = [];
  const driver = createScriptedModelDriver({
    provider: 'scripted',
    modelId: 'scripted',
    steps: script,
    onRequest: (request) => {
      trace.push(`call step ${request.correlation?.step}`);
    },
  });
  const tools = {
    effect: defineAgentTool({
      input: z.object({}),
      execute: () => {
        trace.push('tool effect');
        return { ok: true };
      },
    }),
  };
  const retry = { maxAttempts: 3, delayMs: () => 0 };
  const onAttemptDiscarded = ({
    attempt,
    reason,
  }: {
    attempt: number;
    reason: string;
  }) => {
    trace.push(`discarded attempt ${attempt} ${reason}`);
  };
  return { trace, driver, tools, retry, onAttemptDiscarded };
}

async function standaloneTrace(script: readonly ScriptStep[]): Promise<string[]> {
  const { trace, driver, tools, retry, onAttemptDiscarded } = scenario(script);
  try {
    const result = await completeText({
      driver,
      prompt: 'go',
      tools,
      maxSteps: 5,
      retry,
      onAttemptDiscarded,
    });
    trace.push(`end ${result.finishReason} ${result.text}`);
  } catch (error) {
    trace.push(`failed ${error instanceof Error ? error.name : 'unknown'}`);
  }
  return trace;
}

async function runtimeTrace(script: readonly ScriptStep[]): Promise<string[]> {
  const { trace, driver, tools, retry, onAttemptDiscarded } = scenario(script);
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
    tools: () => tools,
    loop: { maxSteps: 5, retry, onAttemptDiscarded },
  });
  try {
    const result = await runtime.submit({
      conversationId: 'parity',
      idempotencyKey: 'parity',
      context: {},
      parts: [{ type: 'text', text: 'go' }],
    }).result;
    const text = result.message.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('');
    trace.push(
      result.reason === 'success' ? `end stop ${text}` : `failed ${result.reason}`,
    );
  } finally {
    await runtime.close();
  }
  return trace;
}

describe('one step loop: the runtime and standalone completions behave alike', () => {
  test('a retry repeats the failed call of a step, never the tool an earlier step ran, in both', async () => {
    const expected = [
      'call step 0',
      'tool effect',
      'call step 1',
      'discarded attempt 1 server-error',
      'call step 1',
      'end stop done',
    ];
    expect(await standaloneTrace(failAfterToolStep)).toEqual(expected);
    expect(await runtimeTrace(failAfterToolStep)).toEqual(expected);
  });

  test('a call that already carried a provider-executed tool call is not repeated, in both', async () => {
    const standalone = await standaloneTrace(failAfterProviderToolCall);
    const runtime = await runtimeTrace(failAfterProviderToolCall);
    expect(standalone.slice(0, 1)).toEqual(['call step 0']);
    expect(runtime.slice(0, 1)).toEqual(['call step 0']);
    for (const trace of [standalone, runtime]) {
      expect(trace.filter((entry) => entry.startsWith('call'))).toHaveLength(1);
      expect(trace.some((entry) => entry.startsWith('discarded'))).toBe(false);
      expect(trace.some((entry) => entry === 'tool effect')).toBe(false);
      expect(trace.at(-1)?.startsWith('failed')).toBe(true);
    }
  });
});

describe('one idle deadline when the caller sets none', () => {
  const timers: number[] = [];
  let spy: ReturnType<typeof spyOn> | undefined;
  afterEach(() => {
    spy?.mockRestore();
    timers.length = 0;
  });

  const hangingDriver = () => {
    const opened = Promise.withResolvers<void>();
    return {
      opened: opened.promise,
      driver: {
        provider: 'hang',
        modelId: 'hang',
        async stream(_request: unknown, signal: AbortSignal) {
          opened.resolve();
          return {
            parts: (async function* (): AsyncGenerator<AgentModelStreamPart> {
              await new Promise<void>((resolve) =>
                signal.addEventListener('abort', () => resolve(), { once: true }),
              );
            })(),
          };
        },
      },
    };
  };

  const watchTimers = () => {
    const original = globalThis.setTimeout;
    spy = spyOn(globalThis, 'setTimeout').mockImplementation(
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      (handler: () => void, ms?: number) => {
        if (typeof ms === 'number') timers.push(ms);
        return original(handler, ms);
      },
    );
  };

  test('completeText arms 60 000 ms by default, like the runtime, and null turns it off', async () => {
    watchTimers();
    for (const idleTimeoutMs of [undefined, null] as const) {
      timers.length = 0;
      const { driver, opened } = hangingDriver();
      const abort = new AbortController();
      const done = completeText({
        driver,
        prompt: 'hang',
        signal: abort.signal,
        ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
      }).catch((error: unknown) => error);
      await opened;
      await Bun.sleep(5);
      expect(timers.includes(60_000)).toBe(idleTimeoutMs === undefined);
      abort.abort(new Error('test over'));
      expect(await done).toBeInstanceOf(Error);
    }
  });

  test('the runtime arms the same default', async () => {
    watchTimers();
    const { driver, opened } = hangingDriver();
    const runtime = createAgentRuntime({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
      }),
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'hang',
            modelId: 'hang',
            contextWindow: 8_000,
            capabilities: [],
          },
          driver,
        }),
      },
      prompt: () => ({
        instructions: 'hang',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: () => ({}),
    });
    const run = runtime.submit({
      conversationId: 'idle-default',
      idempotencyKey: 'idle-default',
      context: {},
      parts: [{ type: 'text', text: 'hang' }],
    });
    await opened;
    await Bun.sleep(5);
    expect(timers.includes(60_000)).toBe(true);
    runtime.stop('idle-default', 'user-interrupt');
    expect((await run.result).reason).toBe('interrupted');
    await runtime.close();
  });
});
