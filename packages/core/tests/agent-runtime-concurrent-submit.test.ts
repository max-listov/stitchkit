import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type AgentInputPolicy,
  type AgentRuntimeEvent,
  composeAgentPrompt,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';

const usage = {
  inputTokens: { provenance: 'provider-reported' as const, value: 10 },
  outputTokens: { provenance: 'provider-reported' as const, value: 5 },
};

function textStep(text: string) {
  return [
    { type: 'text-delta' as const, id: `t-${text}`, delta: text },
    { type: 'finish' as const, finishReason: 'stop' as const, usage },
  ];
}

function makeProtocol() {
  return defineAgentProtocol({
    context: z.object({}),
    inputMetadata: z.object({}).optional(),
  });
}

describe('concurrent submits with coalescePending: false', () => {
  test('serializes parallel submits when publish delays the first admission behind the second', async () => {
    const store = createMemoryAgentRuntimeStore();
    const firstPublishEntered = Promise.withResolvers<void>();
    const releaseFirstPublish = Promise.withResolvers<void>();
    let firstPublishSeen = false;
    let tick = 1_700_000_000_000;
    const executedPrompts: string[] = [];

    const driver = createScriptedModelDriver({
      steps: [textStep('reply-1'), textStep('reply-2'), textStep('reply-3')],
      onRequest: (request) => {
        const last = request.messages.at(-1);
        executedPrompts.push(JSON.stringify(last));
      },
    });

    const runtime = createAgentRuntime({
      protocol: makeProtocol(),
      store,
      now: () => {
        tick += 10;
        return new Date(tick);
      },
      models: {
        resolve: () => ({
          driver,
          descriptor: {
            provider: driver.provider,
            modelId: driver.modelId,
            contextWindow: 100_000,
            capabilities: ['tools'],
          },
        }),
      },
      prompt: composeAgentPrompt([]),
      tools: () => ({}),
      runs: { inputPolicy: 'queue', coalescePending: false },
      publish: async (event: AgentRuntimeEvent) => {
        if (event.type === 'admission' && !firstPublishSeen) {
          firstPublishSeen = true;
          firstPublishEntered.resolve();
          await releaseFirstPublish.promise;
        }
      },
    });

    try {
      const t1 = runtime.submit({
        conversationId: 'conv-1',
        idempotencyKey: 'msg-1',
        context: {},
        parts: [{ type: 'text', text: 'FIRST' }],
      });
      const t2 = runtime.submit({
        conversationId: 'conv-1',
        idempotencyKey: 'msg-2',
        context: {},
        parts: [{ type: 'text', text: 'SECOND' }],
      });
      const t3 = runtime.submit({
        conversationId: 'conv-1',
        idempotencyKey: 'msg-3',
        context: {},
        parts: [{ type: 'text', text: 'THIRD' }],
      });

      await firstPublishEntered.promise;
      // Give t2/t3 enough event-loop turns to race ahead if admission is not serialized.
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseFirstPublish.resolve();

      const [r1, r2, r3] = await Promise.all([t1.result, t2.result, t3.result]);
      expect(r1.reason).toBe('success');
      expect(r2.reason).toBe('success');
      expect(r3.reason).toBe('success');
      expect(executedPrompts).toHaveLength(3);
      expect(executedPrompts[0]).toContain('FIRST');
      expect(executedPrompts[1]).toContain('SECOND');
      expect(executedPrompts[2]).toContain('THIRD');
    } finally {
      await runtime.close();
    }
  });

  test('serializes parallel submits when store.acceptInputAndAssignRun delays the first write', async () => {
    const baseStore = createMemoryAgentRuntimeStore();
    const firstWriteEntered = Promise.withResolvers<void>();
    const releaseFirstWrite = Promise.withResolvers<void>();
    let tick = 1_700_000_000_000;
    const executedOrder: string[] = [];

    const store: typeof baseStore = {
      ...baseStore,
      acceptInputAndAssignRun: async (input) => {
        if (input.idempotencyKey === 'slow-first') {
          firstWriteEntered.resolve();
          await releaseFirstWrite.promise;
        }
        return await baseStore.acceptInputAndAssignRun(input);
      },
    };

    const driver = createScriptedModelDriver({
      steps: [textStep('answer-1'), textStep('answer-2')],
      onRequest: (request) => {
        const last = request.messages.at(-1);
        executedOrder.push(JSON.stringify(last));
      },
    });

    const runtime = createAgentRuntime({
      protocol: makeProtocol(),
      store,
      now: () => {
        tick += 10;
        return new Date(tick);
      },
      models: {
        resolve: () => ({
          driver,
          descriptor: {
            provider: driver.provider,
            modelId: driver.modelId,
            contextWindow: 100_000,
            capabilities: ['tools'],
          },
        }),
      },
      prompt: composeAgentPrompt([]),
      tools: () => ({}),
      runs: { inputPolicy: 'queue', coalescePending: false },
    });

    try {
      const first = runtime.submit({
        conversationId: 'conv-store-delay',
        idempotencyKey: 'slow-first',
        context: {},
        parts: [{ type: 'text', text: 'ALPHA' }],
      });
      const second = runtime.submit({
        conversationId: 'conv-store-delay',
        idempotencyKey: 'fast-second',
        context: {},
        parts: [{ type: 'text', text: 'BETA' }],
      });

      await firstWriteEntered.promise;
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseFirstWrite.resolve();

      const [r1, r2] = await Promise.all([first.result, second.result]);
      expect(r1.reason).toBe('success');
      expect(r2.reason).toBe('success');
      expect(executedOrder).toHaveLength(2);
      expect(executedOrder[0]).toContain('ALPHA');
      expect(executedOrder[1]).toContain('BETA');
    } finally {
      await runtime.close();
    }
  });

  test('a failing first admission does not block the next parallel submit', async () => {
    const store = createMemoryAgentRuntimeStore();
    let preflightCalls = 0;
    const driver = createScriptedModelDriver({
      steps: [textStep('recovered-second')],
    });

    const runtime = createAgentRuntime({
      protocol: makeProtocol(),
      store,
      models: {
        preflight: async () => {
          preflightCalls += 1;
          if (preflightCalls === 1) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            throw new Error('transient preflight failure');
          }
        },
        resolve: () => ({
          driver,
          descriptor: {
            provider: driver.provider,
            modelId: driver.modelId,
            contextWindow: 100_000,
            capabilities: ['tools'],
          },
        }),
      },
      prompt: composeAgentPrompt([]),
      tools: () => ({}),
      runs: { inputPolicy: 'queue', coalescePending: false },
    });

    try {
      const first = runtime.submit({
        conversationId: 'conv-fail-first',
        idempotencyKey: 'fails',
        context: {},
        parts: [{ type: 'text', text: 'WILL-FAIL' }],
      });
      const second = runtime.submit({
        conversationId: 'conv-fail-first',
        idempotencyKey: 'succeeds',
        context: {},
        parts: [{ type: 'text', text: 'WILL-SUCCEED' }],
      });

      await expect(first.result).rejects.toThrow('transient preflight failure');
      const result = await second.result;
      expect(result.reason).toBe('success');
    } finally {
      await runtime.close();
    }
  });

  test('preserves interrupt-next priority and inject policy alongside serialized admissions', async () => {
    for (const policy of [
      'inject',
      'interrupt-next',
    ] as const satisfies readonly AgentInputPolicy[]) {
      const store = createMemoryAgentRuntimeStore();
      const driver = createScriptedModelDriver({
        steps: [textStep('one'), textStep('two')],
      });
      const runtime = createAgentRuntime({
        protocol: makeProtocol(),
        store,
        models: {
          resolve: () => ({
            driver,
            descriptor: {
              provider: driver.provider,
              modelId: driver.modelId,
              contextWindow: 100_000,
              capabilities: ['tools'],
            },
          }),
        },
        prompt: composeAgentPrompt([]),
        tools: () => ({}),
        runs: { inputPolicy: policy, coalescePending: false },
      });
      try {
        const first = runtime.submit({
          conversationId: `conv-${policy}`,
          idempotencyKey: 'k1',
          context: {},
          parts: [{ type: 'text', text: 'ONE' }],
        });
        const second = runtime.submit({
          conversationId: `conv-${policy}`,
          idempotencyKey: 'k2',
          context: {},
          parts: [{ type: 'text', text: 'TWO' }],
        });
        const results = await Promise.all([first.result, second.result]);
        expect(results.every((r) => r.run.state !== 'queued')).toBe(true);
      } finally {
        await runtime.close();
      }
    }
  });
});
