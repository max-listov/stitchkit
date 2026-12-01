/**
 * A model that calls a tool that does not exist must learn why, in the step that follows and in
 * every later turn that reads the run back from the store: the refusal names the tool (and the
 * active ones), which is all a model needs to correct the call. A tool's own unexpected throw
 * stays masked as "Tool execution failed" in both.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type AgentModelRequest,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { defineAgentTool } from '../src/entrypoints/tools';

const usage = {
  inputTokens: { value: 1, provenance: 'provider-reported' as const },
  outputTokens: { value: 1, provenance: 'provider-reported' as const },
};

/** Every tool-result text the model was sent in `request`. */
function toolResultTexts(request: AgentModelRequest | undefined): string[] {
  return (request?.messages ?? []).flatMap((message) =>
    message.role === 'tool' ? message.content.map((part) => JSON.stringify(part)) : [],
  );
}

async function twoTurns(toolName: string) {
  const store = createMemoryAgentRuntimeStore();
  const driver = createScriptedModelDriver({
    steps: [
      [
        { type: 'tool-call', toolCallId: 'call-1', toolName, input: '{}' },
        { type: 'finish', finishReason: 'tool-calls', usage },
      ],
      [
        { type: 'text-delta', id: 't', delta: 'sorry' },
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
    tools: () => ({
      search: defineAgentTool({ input: z.object({}), execute: () => ({ ok: true }) }),
      broken: defineAgentTool({
        input: z.object({}),
        execute: () => {
          throw new Error('database password is hunter2');
        },
      }),
    }),
    publish: () => undefined,
  });
  try {
    for (const key of ['first', 'second']) {
      const result = await runtime.submit({
        conversationId: 'unknown-tool',
        idempotencyKey: key,
        context: {},
        parts: [{ type: 'text', text: 'go' }],
      }).result;
      expect(result.reason).toBe('success');
    }
  } finally {
    await runtime.close();
  }
  return { sameRun: driver.requests[1], nextTurn: driver.requests[2] };
}

describe('a call to an unknown tool tells the model why', () => {
  test('the next step and the next turn both carry the AgentUnknownToolError text', async () => {
    const { sameRun, nextTurn } = await twoTurns('serach');
    const refusal = 'Unknown or inactive tool \\"serach\\"';
    expect(toolResultTexts(sameRun).join('\n')).toContain(refusal);
    expect(toolResultTexts(nextTurn).join('\n')).toContain(refusal);
  });

  test("a tool's own unexpected throw stays masked in both", async () => {
    const { sameRun, nextTurn } = await twoTurns('broken');
    for (const request of [sameRun, nextTurn]) {
      const sent = toolResultTexts(request).join('\n');
      expect(sent).toContain('Tool execution failed');
      expect(sent).not.toContain('hunter2');
    }
  });
});
