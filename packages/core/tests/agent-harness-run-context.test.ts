import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import {
  type AgentPromptBudget,
  createAgentChildTools,
  createAgentEventSearchTools,
  createAgentScheduleTools,
  createAgentStateSlotStore,
  createAgentStateTools,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
  defineStateSlot,
} from '../src/entrypoints/agent-runtime';
import { fromAiSdkModel } from '../src/entrypoints/agent-runtime/ai-sdk';
import {
  createHeadlessAgentHarness,
  type HeadlessAgentToolContext,
  loadAgentInstructions,
} from '../src/entrypoints/agent-runtime/harness';
import { mountAgentTools } from '../src/entrypoints/tools';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

function textStream(text: string): Awaited<ReturnType<MockLanguageModelV4['doStream']>> {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'text-start', id: 'answer' },
        { type: 'text-delta', id: 'answer', delta: text },
        { type: 'text-end', id: 'answer' },
        { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
      ],
    }),
  };
}

function budget(contextWindow: number): AgentPromptBudget {
  return {
    contextWindow,
    reservedOutput: 1_000,
    toolSchemas: { value: 100, provenance: 'measured' },
    attachments: { value: 0, provenance: 'measured' },
    providerOverhead: { provenance: 'unavailable' },
  };
}

describe('createHeadlessAgentHarness issued run context', () => {
  test('accepts state, child, schedule, and event-search tools with instructions/rules, while rejecting forged contexts', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'stitchkit-harness-ctx-'));
    roots.push(root);
    await mkdir(path.join(root, 'rules'), { recursive: true });
    await writeFile(path.join(root, 'rules', 'base.md'), 'Always keep state honest.\n');

    const store = createMemoryAgentRuntimeStore();
    const state = createAgentStateSlotStore({
      store,
      definitions: [
        defineStateSlot({
          name: 'goal',
          description: 'Active goal',
          schema: z.object({ title: z.string(), status: z.string() }),
        }),
      ],
    });
    const childManager = {
      spawnChild: async () => {
        throw new Error('unused');
      },
      waitChild: async () => {
        throw new Error('unused');
      },
      listChildren: async () => [],
      sendMessage: async () => undefined,
      interruptChild: async () => undefined,
    };
    const scheduleService = {
      scheduleInput: async () => {
        throw new Error('unused');
      },
      cancelSchedule: async () => false,
      listSchedules: async () => [],
    };

    const model = new MockLanguageModelV4({
      doStream: [textStream('harness context issued')],
    });
    let observedRunContext: HeadlessAgentToolContext<Record<string, never>> | undefined;

    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'mock',
            modelId: 'mock-1',
            contextWindow: 32_000,
            capabilities: [],
          },
          driver: fromAiSdkModel(model),
        }),
      },
      instructions: {
        load: () =>
          loadAgentInstructions({
            rules: [{ path: path.join(root, 'rules', 'base.md') }],
          }),
      },
      promptBudget: async ({ contextWindow }) => budget(contextWindow),
      tools: (runContext) => {
        observedRunContext = runContext;
        return mountAgentTools([], {
          access: { open: 'local-operator' },
          runtimeTools: [
            ...createAgentStateTools({ state, run: runContext }),
            ...createAgentChildTools({ manager: childManager, run: runContext }),
            ...createAgentScheduleTools({ service: scheduleService, run: runContext }),
            ...createAgentEventSearchTools({
              store,
              run: runContext,
              search: async () => [],
            }),
          ],
        });
      },
    });

    try {
      const submission = harness.submit({
        conversationId: 'conv-harness-ctx',
        idempotencyKey: 'key-harness-ctx-1',
        parts: [{ type: 'text', text: 'Check issued run context.' }],
        context: {},
        metadata: {},
      });
      const result = await submission.result;
      expect(result.reason).toBe('success');
      const answerText = result.message.parts
        .filter(
          (part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text',
        )
        .map((part) => part.text)
        .join('');
      expect(answerText).toBe('harness context issued');
      expect(observedRunContext).toBeDefined();
      expect(observedRunContext?.instructions.rules).toHaveLength(1);

      // Negative control: a forged or externally spread run context must still be rejected.
      if (observedRunContext === undefined) {
        throw new Error('Expected tools() to receive a runContext');
      }
      const forgedSpread = { ...observedRunContext };
      expect(() => createAgentStateTools({ state, run: forgedSpread })).toThrow(
        TypeError,
      );
      expect(() => createAgentStateTools({ state, run: forgedSpread })).toThrow(
        /not issued by a runtime/,
      );
      expect(() =>
        createAgentChildTools({ manager: childManager, run: forgedSpread }),
      ).toThrow(TypeError);
      expect(() =>
        createAgentScheduleTools({ service: scheduleService, run: forgedSpread }),
      ).toThrow(TypeError);
      expect(() =>
        createAgentEventSearchTools({
          store,
          run: forgedSpread,
          search: async () => [],
        }),
      ).toThrow(TypeError);
    } finally {
      await harness.close();
    }
  });
});
