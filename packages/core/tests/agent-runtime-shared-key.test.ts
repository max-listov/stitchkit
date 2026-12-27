import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type AgentInputPolicy,
  composeAgentPrompt,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { defineAgentTool } from '../src/entrypoints/tools';

const usage = {
  inputTokens: { provenance: 'provider-reported' as const, value: 10 },
  outputTokens: { provenance: 'provider-reported' as const, value: 5 },
};
const answer = [
  { type: 'text-delta' as const, id: 't', delta: 'answered' },
  { type: 'finish' as const, finishReason: 'stop' as const, usage },
];
const callsWait = [
  { type: 'tool-call' as const, toolCallId: 'c1', toolName: 'wait', input: '{}' },
  { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
];

/** Every conversation runs on one key; the first run stays inside its tool until `release`. */
function sharedKeyRuntime(runs: {
  inputPolicy?: AgentInputPolicy;
  coalescePending?: boolean;
}) {
  const inTool = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const driver = createScriptedModelDriver({
    steps: [callsWait, answer, answer, answer, answer],
    onRequest: (request) => {
      prompts.push(JSON.stringify(request.messages));
    },
  });
  const runtime = createAgentRuntime({
    protocol: defineAgentProtocol({
      context: z.object({}),
      inputMetadata: z.object({}).optional(),
    }),
    store: createMemoryAgentRuntimeStore(),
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
    tools: () => ({
      wait: defineAgentTool({
        description: 'Waits',
        input: z.object({}),
        execute: async () => {
          inTool.resolve();
          await release.promise;
          return 'waited';
        },
      }),
    }),
    runs: { key: () => 'one-key', ...runs },
  });
  const send = (conversationId: string, text: string) =>
    runtime.submit({
      conversationId,
      idempotencyKey: text,
      context: {},
      parts: [{ type: 'text', text }],
    });
  return { runtime, send, prompts, inTool: inTool.promise, release: release.resolve };
}

describe('conversations that share one runs.key', () => {
  for (const coalescePending of [false, true]) {
    test(`an injected input never reaches the run of another conversation (coalescePending ${coalescePending})`, async () => {
      const lane = sharedKeyRuntime({ inputPolicy: 'inject', coalescePending });
      try {
        const first = lane.send('conv-a', 'A-ONE');
        await lane.inTool;
        const other = lane.send('conv-b', 'B-ONE');
        await other.accepted;
        const own = lane.send('conv-a', 'A-TWO');
        await own.accepted;
        lane.release();
        const results = await Promise.all([first.result, other.result, own.result]);
        expect(results.map((result) => result.run.conversationId)).toEqual([
          'conv-a',
          'conv-b',
          'conv-a',
        ]);
        // Its own later message still joins the run in flight.
        expect(lane.prompts[1]).toContain('A-TWO');
        for (const prompt of lane.prompts) {
          expect(prompt.includes('A-ONE') && prompt.includes('B-ONE')).toBe(false);
        }
      } finally {
        await lane.runtime.close();
      }
    });
  }

  test('coalescePending keeps one successor per conversation and refuses none', async () => {
    const lane = sharedKeyRuntime({ coalescePending: true });
    try {
      const first = lane.send('conv-a', 'A-ONE');
      await lane.inTool;
      const later = [
        lane.send('conv-b', 'B-ONE'),
        lane.send('conv-a', 'A-TWO'),
        lane.send('conv-b', 'B-TWO'),
        lane.send('conv-c', 'C-ONE'),
      ];
      await Promise.all(later.map((ticket) => ticket.accepted));
      lane.release();
      expect((await first.result).reason).toBe('success');
      const [b1, a2, b2, c1] = await Promise.all(later.map((ticket) => ticket.result));
      expect(b2?.run.id).toBe(b1?.run.id);
      expect(new Set([b1?.run.id, a2?.run.id, c1?.run.id]).size).toBe(3);
      expect(lane.prompts).toHaveLength(5);
    } finally {
      await lane.runtime.close();
    }
  });
});
