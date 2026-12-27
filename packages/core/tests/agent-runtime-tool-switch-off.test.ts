import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  AgentToolSwitchedOffError,
  completeText,
  composeAgentPrompt,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { AppError } from '../src/entrypoints/contract';
import { AgentToolError, defineAgentTool } from '../src/entrypoints/tools';
import { isRecord } from '../src/internal/typed';
import { instanceOf } from './support/narrow';

const TEST_USAGE = {
  inputTokens: { provenance: 'provider-reported' as const, value: 10 },
  outputTokens: { provenance: 'provider-reported' as const, value: 5 },
};

function toolCallStep(
  calls: readonly { id: string; name: string; input: Record<string, unknown> }[],
) {
  return [
    ...calls.map((call) => ({
      type: 'tool-call' as const,
      toolCallId: call.id,
      toolName: call.name,
      input: JSON.stringify(call.input),
    })),
    { type: 'finish' as const, finishReason: 'tool-calls' as const, usage: TEST_USAGE },
  ];
}

function textStep(text: string) {
  return [
    { type: 'text-delta' as const, id: 't1', delta: text },
    { type: 'finish' as const, finishReason: 'stop' as const, usage: TEST_USAGE },
  ];
}

describe('switchOffTool (Part 4a)', () => {
  test('switches off one broken tool after consecutive identical AppError failures while keeping it in specs and finishing with other tools', async () => {
    let brokenCalls = 0;
    let healthyCalls = 0;
    const seenToolNamesPerStep: string[][] = [];
    const seenToolWireOutputs: string[] = [];

    const tools = {
      broken: defineAgentTool({
        description: 'Fails with UPSTREAM_DOWN',
        input: z.object({ n: z.number() }),
        output: z.object({ ok: z.boolean() }),
        execute: () => {
          brokenCalls += 1;
          throw new AppError('UPSTREAM_DOWN', { message: 'upstream unavailable' });
        },
      }),
      healthy: defineAgentTool({
        description: 'Always succeeds',
        input: z.object({ label: z.string() }),
        output: z.object({ done: z.string() }),
        execute: ({ label }) => {
          healthyCalls += 1;
          return { done: label };
        },
      }),
    };

    const driver = createScriptedModelDriver({
      steps: [
        toolCallStep([{ id: 'c1', name: 'broken', input: { n: 1 } }]),
        // Another tool succeeding between calls does not reset `broken`'s streak.
        toolCallStep([
          { id: 'c2', name: 'healthy', input: { label: 'a' } },
          { id: 'c3', name: 'broken', input: { n: 2 } },
        ]),
        toolCallStep([{ id: 'c4', name: 'broken', input: { n: 3 } }]),
        // Model ignores notice and tries `broken` a 4th time alongside `healthy`.
        toolCallStep([
          { id: 'c5', name: 'broken', input: { n: 4 } },
          { id: 'c6', name: 'healthy', input: { label: 'b' } },
        ]),
        textStep('Finished with healthy tool'),
      ],
      onRequest: (request) => {
        seenToolNamesPerStep.push(request.tools.map((spec) => spec.name).sort());
        const lastMessage = request.messages.at(-1);
        if (lastMessage?.role === 'tool') {
          for (const part of lastMessage.content) {
            if (part.type === 'tool-result' && part.toolName === 'broken') {
              const out = part.output;
              if (out.type === 'error-text' || out.type === 'text') {
                seenToolWireOutputs.push(out.value);
              }
            }
          }
        }
      },
    });

    const result = await completeText({
      driver,
      prompt: 'Run both tools',
      tools,
      maxSteps: 6,
      switchOffTool: { afterFailures: 3 },
    });

    expect(result.text).toBe('Finished with healthy tool');
    expect(brokenCalls).toBe(3);
    expect(healthyCalls).toBe(2);

    // Switched-off tool stays in tool specs on every step to preserve provider prompt cache.
    for (const names of seenToolNamesPerStep) {
      expect(names).toEqual(['broken', 'healthy']);
    }

    // 3rd real failure tells the model the tool is now switched off for the rest of the answer.
    expect(seenToolWireOutputs[0]).not.toMatch(/switched off/i);
    expect(seenToolWireOutputs[1]).not.toMatch(/switched off/i);
    expect(seenToolWireOutputs[2]).toMatch(/switched off/i);
    expect(seenToolWireOutputs[2]).toContain('UPSTREAM_DOWN');

    // 4th attempt did not execute and recorded AgentToolSwitchedOffError in step content.
    const step4Error = result.steps[3]?.content.find(
      (part) => part.type === 'tool-error' && part.toolName === 'broken',
    );
    expect(step4Error?.type).toBe('tool-error');
    if (step4Error?.type === 'tool-error') {
      const switched = instanceOf(step4Error.error, AgentToolSwitchedOffError);
      expect(switched.toolName).toBe('broken');
      expect(switched.reason).toBe('UPSTREAM_DOWN');
      expect(switched.failures).toBe(3);
    }
  });

  test('own success resets streak and different errors restart streak without switching off', async () => {
    const outcomes: Array<'E1' | 'E2' | 'ok'> = [
      'E1',
      'E1',
      'ok',
      'E1',
      'E1',
      'E2',
      'E1',
      'E1',
    ];
    let calls = 0;

    const tools = {
      flaky: defineAgentTool({
        description: 'Alternating outcomes',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        execute: () => {
          const next = outcomes[calls] ?? 'ok';
          calls += 1;
          if (next === 'ok') return { ok: true };
          throw new AppError(next, { message: `failed ${next}` });
        },
      }),
    };

    const driver = createScriptedModelDriver({
      steps: [
        ...outcomes.map((_, index) =>
          toolCallStep([{ id: `c${index}`, name: 'flaky', input: {} }]),
        ),
        textStep('all ran'),
      ],
    });

    const result = await completeText({
      driver,
      prompt: 'Try flaky',
      tools,
      maxSteps: 12,
      switchOffTool: { afterFailures: 3 },
    });

    expect(result.text).toBe('all ran');
    expect(calls).toBe(outcomes.length);
  });

  test('groups bad arguments as one kind and classifies AgentToolError and plain Error names', async () => {
    let invalidTargetRuns = 0;
    let repairCalls = 0;
    let agentErrCalls = 0;
    let rangeErrCalls = 0;

    const tools = {
      strict: defineAgentTool({
        description: 'Requires numeric count',
        input: z.object({ count: z.number() }),
        output: z.object({ ok: z.boolean() }),
        execute: () => {
          invalidTargetRuns += 1;
          return { ok: true };
        },
      }),
      quota: defineAgentTool({
        description: 'Throws AgentToolError',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        execute: () => {
          agentErrCalls += 1;
          throw new AgentToolError({ error: 'QUOTA_EXCEEDED', message: 'quota hit' });
        },
      }),
      range: defineAgentTool({
        description: 'Throws RangeError',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        execute: () => {
          rangeErrCalls += 1;
          throw new RangeError('out of bounds');
        },
      }),
    };

    const driver = createScriptedModelDriver({
      steps: [
        // Bad schema args + malformed JSON for `strict` count as the same kind (`invalid-tool-call`).
        [
          {
            type: 'tool-call',
            toolCallId: 's1',
            toolName: 'strict',
            input: JSON.stringify({ count: 'wrong' }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: TEST_USAGE },
        ],
        [
          {
            type: 'tool-call',
            toolCallId: 's2',
            toolName: 'strict',
            input: '{not-json',
          },
          { type: 'finish', finishReason: 'tool-calls', usage: TEST_USAGE },
        ],
        // 3rd call to `strict` is blocked BEFORE repairToolCall / parsing.
        [
          {
            type: 'tool-call',
            toolCallId: 's3',
            toolName: 'strict',
            input: JSON.stringify({ count: 'still-wrong' }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: TEST_USAGE },
        ],
        toolCallStep([
          { id: 'q1', name: 'quota', input: {} },
          { id: 'r1', name: 'range', input: {} },
        ]),
        toolCallStep([
          { id: 'q2', name: 'quota', input: {} },
          { id: 'r2', name: 'range', input: {} },
        ]),
        toolCallStep([
          { id: 'q3', name: 'quota', input: {} },
          { id: 'r3', name: 'range', input: {} },
        ]),
        // Unknown tool also counts under `invalid-tool-call` and switches off after 2 failures.
        toolCallStep([{ id: 'u1', name: 'ghost', input: {} }]),
        toolCallStep([{ id: 'u2', name: 'ghost', input: {} }]),
        toolCallStep([{ id: 'u3', name: 'ghost', input: {} }]),
        textStep('done'),
      ],
    });

    const result = await completeText({
      driver,
      prompt: 'Check default classification',
      tools,
      maxSteps: 12,
      repairToolCall: () => {
        repairCalls += 1;
        return null;
      },
      switchOffTool: { afterFailures: 2 },
    });

    expect(result.text).toBe('done');
    expect(invalidTargetRuns).toBe(0);
    // repairToolCall ran on s1, s2, u1, u2 — NOT on s3 or u3 after each tool was switched off.
    expect(repairCalls).toBe(4);
    expect(agentErrCalls).toBe(2);
    expect(rangeErrCalls).toBe(2);

    const s3Err = result.steps[2]?.content.find(
      (part) => part.type === 'tool-error' && part.toolName === 'strict',
    );
    expect(s3Err?.type).toBe('tool-error');
    if (s3Err?.type === 'tool-error') {
      const switched = instanceOf(s3Err.error, AgentToolSwitchedOffError);
      expect(switched.reason).toBe('invalid-tool-call');
      expect(switched.failures).toBe(2);
    }

    const q3Err = result.steps[5]?.content.find(
      (part) => part.type === 'tool-error' && part.toolName === 'quota',
    );
    if (q3Err?.type === 'tool-error') {
      expect(instanceOf(q3Err.error, AgentToolSwitchedOffError).reason).toBe(
        'QUOTA_EXCEEDED',
      );
    } else {
      throw new Error('Expected switched-off error for quota');
    }

    const r3Err = result.steps[5]?.content.find(
      (part) => part.type === 'tool-error' && part.toolName === 'range',
    );
    if (r3Err?.type === 'tool-error') {
      expect(instanceOf(r3Err.error, AgentToolSwitchedOffError).reason).toBe(
        'RangeError',
      );
    } else {
      throw new Error('Expected switched-off error for range');
    }

    const u3Err = result.steps[8]?.content.find(
      (part) => part.type === 'tool-error' && part.toolName === 'ghost',
    );
    if (u3Err?.type === 'tool-error') {
      const switched = instanceOf(u3Err.error, AgentToolSwitchedOffError);
      expect(switched.reason).toBe('invalid-tool-call');
      expect(switched.failures).toBe(2);
    } else {
      throw new Error('Expected switched-off error for ghost');
    }
  });

  test('supports custom failureOf for tools returning failure envelopes as normal results', async () => {
    let calls = 0;
    const wireOutputs: string[] = [];

    const tools = {
      render: defineAgentTool({
        description: 'Returns structured failure envelope',
        input: z.object({ attempt: z.number() }),
        output: z.object({ ok: z.boolean(), code: z.string().optional() }),
        execute: ({ attempt }) => {
          calls += 1;
          if (attempt === 1) return { ok: true };
          return { ok: false, code: 'RENDER_BUSY' };
        },
      }),
    };

    const driver = createScriptedModelDriver({
      steps: [
        toolCallStep([{ id: 'r0', name: 'render', input: { attempt: 0 } }]),
        toolCallStep([{ id: 'r1', name: 'render', input: { attempt: 1 } }]),
        toolCallStep([{ id: 'r2', name: 'render', input: { attempt: 2 } }]),
        toolCallStep([{ id: 'r3', name: 'render', input: { attempt: 3 } }]),
        toolCallStep([{ id: 'r4', name: 'render', input: { attempt: 4 } }]),
        textStep('stopped trying render'),
      ],
      onRequest: (request) => {
        const last = request.messages.at(-1);
        if (last?.role === 'tool') {
          for (const part of last.content) {
            if (part.type === 'tool-result' && part.toolName === 'render') {
              const out = part.output;
              wireOutputs.push(
                out.type === 'text' || out.type === 'error-text'
                  ? out.value
                  : JSON.stringify(out),
              );
            }
          }
        }
      },
    });

    const result = await completeText({
      driver,
      prompt: 'Render image',
      tools,
      maxSteps: 8,
      switchOffTool: {
        afterFailures: 2,
        failureOf: (part) => {
          if (part.type !== 'tool-result') return undefined;
          return isRecord(part.output) &&
            part.output.ok === false &&
            typeof part.output.code === 'string'
            ? part.output.code
            : undefined;
        },
      },
    });

    // r0 failed (1), r1 succeeded (reset), r2 failed (1), r3 failed (2 -> switched off), r4 skipped!
    expect(calls).toBe(4);
    expect(wireOutputs[3]).toMatch(/switched off/i);
    expect(wireOutputs[3]).toContain('RENDER_BUSY');
    const r4Error = result.steps[4]?.content.find(
      (part) => part.type === 'tool-error' && part.toolName === 'render',
    );
    expect(r4Error?.type).toBe('tool-error');
    if (r4Error?.type === 'tool-error') {
      const switched = instanceOf(r4Error.error, AgentToolSwitchedOffError);
      expect(switched.reason).toBe('RENDER_BUSY');
      expect(switched.failures).toBe(2);
    }
  });

  test('works in createAgentRuntime loop.switchOffTool and composes with stopPolicies', async () => {
    let brokenCalls = 0;
    const seenToolSpecs: string[][] = [];

    const tools = {
      broken: defineAgentTool({
        description: 'Broken tool',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        execute: () => {
          brokenCalls += 1;
          throw new AppError('SERVICE_DOWN', { message: 'service down' });
        },
      }),
    };

    const driver = createScriptedModelDriver({
      steps: [
        toolCallStep([{ id: 'b1', name: 'broken', input: {} }]),
        toolCallStep([{ id: 'b2', name: 'broken', input: {} }]),
        toolCallStep([{ id: 'b3', name: 'broken', input: {} }]),
        toolCallStep([{ id: 'b4', name: 'broken', input: {} }]),
        textStep('unreachable'),
      ],
      onRequest: (request) => {
        seenToolSpecs.push(request.tools.map((spec) => spec.name));
      },
    });

    const protocol = defineAgentProtocol({
      context: z.object({}),
      inputMetadata: z.object({}).optional(),
    });
    const runtime = createAgentRuntime({
      protocol,
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: () => ({
          driver,
          descriptor: {
            provider: driver.provider,
            modelId: driver.modelId,
            contextWindow: 128_000,
            capabilities: ['tools'],
          },
        }),
      },
      prompt: composeAgentPrompt([]),
      tools: () => tools,
      loop: {
        maxSteps: 10,
        switchOffTool: { afterFailures: 2 },
        stopPolicies: [
          {
            name: 'stop-on-switched-off-retry',
            when: ({ steps }) =>
              steps.some((step) =>
                step.content.some(
                  (part) =>
                    part.type === 'tool-error' &&
                    part.error instanceof AgentToolSwitchedOffError,
                ),
              ),
          },
        ],
      },
    });

    try {
      const ticket = runtime.submit({
        conversationId: 'conv-switch-off',
        idempotencyKey: 'k1',
        context: {},
        parts: [{ type: 'text', text: 'go' }],
      });
      const result = await ticket.result;
      expect(result.reason).toBe('policy_stop');
      expect(result.policyName).toBe('stop-on-switched-off-retry');
      expect(brokenCalls).toBe(2);
      // Tool stayed in specs on every step sent to the model.
      expect(seenToolSpecs).toEqual([['broken'], ['broken'], ['broken']]);
    } finally {
      await runtime.close();
    }
  });

  test('validates afterFailures eagerly in completeText and createAgentRuntime', async () => {
    const driver = createScriptedModelDriver({ steps: [textStep('hi')] });
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      await expect(
        completeText({
          driver,
          prompt: 'hi',
          switchOffTool: { afterFailures: invalid },
        }),
      ).rejects.toThrow(RangeError);

      expect(() =>
        createAgentRuntime({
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
                contextWindow: 128_000,
                capabilities: ['tools'],
              },
            }),
          },
          prompt: composeAgentPrompt([]),
          tools: () => ({}),
          loop: { switchOffTool: { afterFailures: invalid } },
        }),
      ).toThrow(RangeError);
    }
  });
});
