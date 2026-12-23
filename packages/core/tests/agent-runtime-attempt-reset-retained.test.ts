/**
 * A retry repeats the failed model call of one step; the steps before it stand. A subscriber
 * that reduces the run's events must therefore withdraw only what the failed call streamed —
 * the text and reasoning of earlier steps stay in its live view.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  AgentProviderError,
  type AgentRuntimeEvent,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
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

function viewAfter(events: readonly AgentRuntimeEvent[]) {
  let view = createAgentControlView();
  for (const event of events) {
    if (event.type === 'terminal') break;
    view = reduceAgentControlEvent(view, event);
  }
  return view;
}

describe('attempt-reset withdraws only the failed call', () => {
  test('a retried step keeps the earlier steps in the reduced live view', async () => {
    const events: AgentRuntimeEvent[] = [];
    const driver = createScriptedModelDriver({
      provider: 'scripted',
      modelId: 'scripted',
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
          { type: 'text-delta', id: 't1', delta: 'par' },
          {
            type: 'error',
            error: new AgentProviderError('Temporary 503', {
              provider: 'scripted',
              statusCode: 503,
            }),
          },
        ],
        [
          { type: 'text-delta', id: 't2', delta: 'done' },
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
      tools: () => ({
        effect: defineAgentTool({ input: z.object({}), execute: () => ({ ok: true }) }),
      }),
      loop: { retry: { maxAttempts: 2, delayMs: () => 0 } },
      publish: (event) => {
        events.push(event);
      },
    });
    try {
      const result = await runtime.submit({
        conversationId: 'retained',
        idempotencyKey: 'retained',
        context: {},
        parts: [{ type: 'text', text: 'go' }],
      }).result;
      expect(result.reason).toBe('success');
      const transient =
        viewAfter(events).conversations.retained?.transientByRun[result.run.id];
      expect(transient?.text).toBe('Draft done');
      expect(transient?.reasoning).toBe('think ');
      const reset = events.find((event) => event.type === 'attempt-reset');
      expect(reset).toMatchObject({ withdrawn: { text: 3, reasoning: 4 } });
    } finally {
      await runtime.close();
    }
  });

  test('the reducer drops the withdrawn tail and keeps the running calls; a reset without it clears all', () => {
    const head = {
      conversationId: 'c',
      runId: 'r',
      runtimeEpoch: 'e',
      emittedAt: '2026-11-30T12:00:00.000Z',
    };
    const before: AgentRuntimeEvent[] = [
      { ...head, type: 'assistant-delta', sequence: 1, textDelta: 'kept ' },
      { ...head, type: 'reasoning-delta', sequence: 2, textDelta: 'why' },
      {
        ...head,
        type: 'tool-progress',
        sequence: 3,
        callId: 'a',
        toolName: 'one',
        message: 'm',
      },
      { ...head, type: 'assistant-delta', sequence: 4, textDelta: 'cut' },
      { ...head, type: 'reasoning-delta', sequence: 5, textDelta: '!!' },
    ];
    const retained = viewAfter([
      ...before,
      {
        ...head,
        type: 'attempt-reset',
        sequence: 6,
        attempt: 2,
        withdrawn: { text: 3, reasoning: 2 },
      },
    ]).conversations.c?.transientByRun.r;
    expect(retained).toEqual({
      text: 'kept ',
      reasoning: 'why',
      tools: { a: { toolName: 'one', message: 'm' } },
    });
    const cleared = viewAfter([
      ...before,
      { ...head, type: 'attempt-reset', sequence: 6, attempt: 2 },
    ]).conversations.c?.transientByRun.r;
    expect(cleared).toEqual({ text: '', reasoning: '', tools: {} });
  });
});
