import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { normalizeProviderHistory } from '../src/agent-runtime/providers/provider-history';
import {
  type AgentModelStreamPart,
  type AgentUsage,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createHeadlessAgentHarness } from '../src/entrypoints/agent-runtime/harness';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { defineAgentTool } from '../src/entrypoints/tools';

const USAGE: AgentUsage = {
  inputTokens: { value: 4, provenance: 'provider-reported' },
  outputTokens: { value: 2, provenance: 'provider-reported' },
};

const finish = (finishReason: 'stop' | 'tool-calls'): AgentModelStreamPart => ({
  type: 'finish',
  finishReason,
  usage: USAGE,
});

const textTurn = (text: string): readonly AgentModelStreamPart[] => [
  { type: 'text-start', id: 'txt' },
  { type: 'text-delta', id: 'txt', delta: text },
  { type: 'text-end', id: 'txt' },
  finish('stop'),
];

const callTurn = (id: string, name: string): readonly AgentModelStreamPart[] => [
  { type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify({ q: id }) },
  finish('tool-calls'),
];

describe('headless harness: a question left open while the person writes on', () => {
  test('later rounds reach the model and the next question continues its turn', async () => {
    const search = defineAgentTool({
      description: 'Search',
      input: z.object({ q: z.string() }),
      output: z.object({ hit: z.string() }),
      execute: ({ q }) => ({ hit: `hit-${q}` }),
    });
    const askUser = defineAgentTool({
      description: 'Ask the person',
      input: z.object({ q: z.string() }),
      output: z.object({ day: z.string() }),
      needsInput: () => ({
        prompt: 'Which day?',
        questions: [
          {
            id: 'day',
            prompt: 'Day',
            options: [
              { id: 'one', label: 'One' },
              { id: 'two', label: 'Two' },
            ],
          },
        ],
      }),
      execute: (_input, call) => {
        const day = call.userInput?.answers?.day;
        return { day: typeof day === 'string' ? day : '' };
      },
    });
    const driver = createScriptedModelDriver({
      steps: [
        // Turn 1: a tool, then a question nobody answers.
        callTurn('s1', 'search'),
        callTurn('q1', 'ask_user'),
        // Turn 2: the person wrote on; two tools in a row and an answer.
        callTurn('s2', 'search'),
        callTurn('s3', 'search'),
        textTurn('lighthouse'),
        // Turn 3: a tool and a second question, which is answered.
        callTurn('s4', 'search'),
        callTurn('q2', 'ask_user'),
        textTurn('planned for day two'),
        textTurn('noted day one'),
      ],
    });
    const harness = createHeadlessAgentHarness({
      store: createMemoryAgentRuntimeStore(),
      protocol: defineAgentProtocol({
        context: z.object({ owner: z.string() }),
        inputMetadata: z.object({}),
      }),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'scripted',
            modelId: 'scripted-model',
            contextWindow: 32_000,
            capabilities: ['tools'],
          },
          driver,
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => ({
        contextWindow,
        reservedOutput: 512,
        toolSchemas: { value: 100, provenance: 'measured' },
        attachments: { value: 0, provenance: 'measured' },
        providerOverhead: { provenance: 'unavailable' },
      }),
      tools: () => ({ search, ask_user: askUser }),
      loop: { toolApprovalSecret: 'open-question-secret' },
    });
    const conversationId = 'open-question';
    const say = (key: string, text: string) =>
      harness.submit({
        conversationId,
        idempotencyKey: key,
        context: { owner: 'alice' },
        parts: [{ type: 'text', text }],
        metadata: {},
      }).result;
    try {
      await say('turn-1', 'Remind me');
      expect((await harness.pendingInputs(conversationId)).map((p) => p.callId)).toEqual([
        'q1',
      ]);

      const second = await say('turn-2', 'Say a word');
      expect(second.run.terminalReason).toBe('success');

      await say('turn-3', 'Plan every morning');
      const open = await harness.pendingInputs(conversationId);
      const q2 = open.find((p) => p.callId === 'q2');
      if (!q2) throw new Error('Expected the second question to be pending');
      // Turn 3 saw what turn 2 answered.
      expect(JSON.stringify(driver.requests.at(-1)?.messages)).toContain('lighthouse');

      const resumed = await (
        await harness.respondToInput({
          conversationId,
          inputId: q2.inputId,
          answer: { answers: { day: 'two' } },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(resumed.run.terminalReason).toBe('success');
      const finalPrompt = JSON.stringify(driver.requests.at(-1)?.messages);
      expect(finalPrompt).toContain('lighthouse');
      expect(finalPrompt).toContain('hit-s3');
      expect(finalPrompt).toContain('"day":"two"');

      // The first question was never withdrawn: answering it now still continues its call.
      const q1 = (await harness.pendingInputs(conversationId)).find(
        (p) => p.callId === 'q1',
      );
      if (!q1) throw new Error('Expected the first question to stay pending');
      const late = await (
        await harness.respondToInput({
          conversationId,
          inputId: q1.inputId,
          answer: { answers: { day: 'one' } },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(late.run.terminalReason).toBe('success');
      // On the wire q1 was already closed before "Say a word"; its late answer arrives as a
      // note, and every tool result still answers a call of the assistant message before it.
      const wire = normalizeProviderHistory(driver.requests.at(-1)?.messages ?? []);
      expect(wire.at(-1)).toEqual({
        role: 'user',
        content:
          '[late tool result] ask_user (q1) settled after the conversation moved on: {"day":"one"}',
      });
      wire.forEach((message, index) => {
        if (message.role !== 'tool') return;
        const previous = wire[index - 1];
        const called =
          previous?.role === 'assistant' && Array.isArray(previous.content)
            ? previous.content.flatMap((part) =>
                part.type === 'tool-call' ? [part.toolCallId] : [],
              )
            : [];
        for (const part of message.content) {
          if (part.type === 'tool-result') expect(called).toContain(part.toolCallId);
        }
      });
    } finally {
      await harness.close();
    }
  });
});
