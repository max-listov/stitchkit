import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { z } from 'zod';
import {
  type AgentModelDriver,
  type AgentModelStreamPart,
  type AgentRuntimeEvent,
  type AgentStepBarriers,
  type AgentStepToolCallBatchHook,
  AgentToolApprovalError,
  type AgentToolCallRepairFunction,
  type AgentUsage,
  type CompleteStreamPart,
  completeObject,
  completeText,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
  streamComplete,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import {
  AgentToolError,
  type AgentToolSet,
  defineAgentTool,
} from '../src/entrypoints/tools';

const AGENT_RUNTIME_SRC = resolve(import.meta.dir, '../src/agent-runtime');
/** The step sequence written out: a step loop, or a call that runs or assembles one step. */
const STEP_SEQUENCE_PATTERN =
  /for \(let stepNumber\b|(?<!function )\b(?:executeStepToolCalls|assembleStepResult|buildActiveToolSpecs|isStepUnsafeForClientTools)\(/;

const TOOL_EXECUTE_CALL_PATTERN = /\b(?:tool\.execute\s*\(|execute\.(?:call|apply)\s*\()/;

function* walkTypeScriptFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name);
    if (statSync(fullPath).isDirectory()) {
      yield* walkTypeScriptFiles(fullPath);
    } else if (/\.tsx?$/.test(name) && !name.endsWith('.d.ts')) {
      yield fullPath;
    }
  }
}

function reportedUsage(input: number, output: number): AgentUsage {
  return {
    inputTokens: { value: input, provenance: 'provider-reported' },
    outputTokens: { value: output, provenance: 'provider-reported' },
  };
}

async function runDurableScenario(input: {
  readonly steps: readonly (readonly AgentModelStreamPart[])[];
  readonly tools: AgentToolSet;
  readonly instructions?: string;
  readonly activeTools?: readonly string[];
  readonly beforeStepToolCalls?: AgentStepToolCallBatchHook<Record<string, never>>;
  readonly stepBarriers?: AgentStepBarriers;
  readonly repairToolCall?: AgentToolCallRepairFunction;
}) {
  const driver = createScriptedModelDriver({ steps: input.steps });
  const events: AgentRuntimeEvent[] = [];
  const store = createMemoryAgentRuntimeStore();
  const runtime = createAgentRuntime({
    protocol: defineAgentProtocol({ context: z.object({}), inputMetadata: z.object({}) }),
    store,
    models: {
      resolve: () => ({
        descriptor: {
          provider: 'test',
          modelId: 'm-1',
          contextWindow: 4_000,
          capabilities: ['tools'],
        },
        driver,
      }),
    },
    prompt: () => ({
      instructions: input.instructions ?? 'test instructions',
      sections: [],
      instructionTokens: { provenance: 'unavailable' as const },
      contextDecision: 'unavailable' as const,
    }),
    tools: () => input.tools,
    publish: (event) => void events.push(event),
    loop: {
      maxSteps: 4,
      ...(input.activeTools !== undefined && {
        prepareStep: () => ({ activeTools: input.activeTools }),
      }),
      ...(input.beforeStepToolCalls !== undefined && {
        beforeStepToolCalls: input.beforeStepToolCalls,
      }),
      ...(input.stepBarriers !== undefined && { stepBarriers: input.stepBarriers }),
      ...(input.repairToolCall !== undefined && { repairToolCall: input.repairToolCall }),
    },
  });
  const conversationId = `conv-${crypto.randomUUID()}`;
  const result = await runtime.submit({
    conversationId,
    idempotencyKey: `key-${crypto.randomUUID()}`,
    context: {},
    parts: [{ type: 'text', text: 'go' }],
    metadata: {},
  }).result;
  const snapshot = await store.loadSnapshot(conversationId);
  await runtime.close();
  return { driver, events, result, snapshot };
}

describe('single step tool executor ratchet & standalone approval preflight', () => {
  test('strictly one agent-runtime source file invokes AgentTool.execute (recursive ratchet)', () => {
    const scannedFiles = [...walkTypeScriptFiles(AGENT_RUNTIME_SRC)];
    expect(scannedFiles.length).toBeGreaterThan(0);
    expect(existsSync(join(AGENT_RUNTIME_SRC, 'run-complete-tools.ts'))).toBe(false);

    const executors = scannedFiles
      .map((file) => ({
        rel: relative(AGENT_RUNTIME_SRC, file).replaceAll('\\', '/'),
        text: readFileSync(file, 'utf8'),
      }))
      // Exclude ai-sdk-tools.ts which wraps AI SDK's foreign sdkTool.execute inside fromAiSdkTools.
      .filter(({ rel }) => !/(?:^|\/)ai-sdk-tools\.ts$/.test(rel))
      .filter(({ text }) => TOOL_EXECUTE_CALL_PATTERN.test(text))
      .map(({ rel }) => rel)
      .sort();

    expect(executors).toHaveLength(1);
    expect(executors[0]).toMatch(/(?:^|\/)run-tool-call\.ts$/);

    // Negative controls: pattern catches both direct and .call/.apply tool execution while ignoring non-tool execute().
    expect(
      TOOL_EXECUTE_CALL_PATTERN.test('await execute.call(tool, parsedInput, call)'),
    ).toBe(true);
    expect(
      TOOL_EXECUTE_CALL_PATTERN.test('await execute.apply(tool, [parsedInput, call])'),
    ).toBe(true);
    expect(TOOL_EXECUTE_CALL_PATTERN.test('await tool.execute(parsedInput, call)')).toBe(
      true,
    );
    expect(TOOL_EXECUTE_CALL_PATTERN.test('await coordinated.execute()')).toBe(false);
  });

  test('strictly one agent-runtime source file runs the sequence of model steps (recursive ratchet)', () => {
    const sources = [...walkTypeScriptFiles(AGENT_RUNTIME_SRC)].map((file) => ({
      rel: relative(AGENT_RUNTIME_SRC, file).replaceAll('\\', '/'),
      text: readFileSync(file, 'utf8'),
    }));
    expect(sources.length).toBeGreaterThan(0);
    const owners = sources
      .filter(({ text }) => STEP_SEQUENCE_PATTERN.test(text))
      .map(({ rel }) => rel)
      .sort();
    expect(owners).toEqual(['loop/run-step-loop.ts']);
    for (const removed of ['loop/run-model-attempts.ts', 'loop/run-complete-retry.ts']) {
      expect(existsSync(join(AGENT_RUNTIME_SRC, removed))).toBe(false);
    }
    // Negative controls: a step loop, a step's tool execution or assembly is a copy; a definition is not.
    expect(
      STEP_SEQUENCE_PATTERN.test('for (let stepNumber = 0; ; stepNumber += 1) {'),
    ).toBe(true);
    expect(
      STEP_SEQUENCE_PATTERN.test('const toolExecution = await executeStepToolCalls({'),
    ).toBe(true);
    expect(STEP_SEQUENCE_PATTERN.test('const built = assembleStepResult({')).toBe(true);
    expect(
      STEP_SEQUENCE_PATTERN.test('export function assembleStepResult(input: {'),
    ).toBe(false);
  });

  test('standalone approval preflight rejects before any earlier safe tool executes across completeText, streamComplete, and completeObject', async () => {
    let chargeExecutions = 0;
    let deleteExecutions = 0;
    let predicateCalls = 0;
    const tools = {
      safeCharge: defineAgentTool({
        description: 'Side-effecting tool without approval requirement',
        input: z.object({ amount: z.number() }),
        execute: async ({ amount }) => {
          chargeExecutions += 1;
          return { charged: amount };
        },
      }),
      protectedDelete: defineAgentTool({
        description: 'Protected tool requiring static approval',
        input: z.object({ target: z.string() }),
        needsApproval: true,
        execute: async ({ target }) => {
          deleteExecutions += 1;
          return { deleted: target };
        },
      }),
      conditionalDelete: defineAgentTool({
        description: 'Tool with dynamic async needsApproval predicate',
        input: z.object({ mode: z.enum(['safe', 'danger', 'boom']) }),
        needsApproval: async ({ mode }) => {
          predicateCalls += 1;
          await Bun.sleep(1);
          if (mode === 'boom') throw new Error('policy lookup offline');
          return mode === 'danger';
        },
        execute: async ({ mode }) => {
          deleteExecutions += 1;
          return { mode };
        },
      }),
      clientOnlyGated: defineAgentTool({
        description: 'Non-executable client-handled tool with needsApproval',
        input: z.object({ note: z.string() }),
        needsApproval: true,
      }),
    };

    const makeStaticStep = (): AgentModelStreamPart[] => [
      {
        type: 'tool-call',
        toolCallId: 'c-charge',
        toolName: 'safeCharge',
        input: '{"amount":500}',
      },
      {
        type: 'tool-call',
        toolCallId: 'c-delete',
        toolName: 'protectedDelete',
        input: '{"target":"prod-db"}',
      },
      { type: 'finish', finishReason: 'tool-calls', usage: reportedUsage(10, 5) },
    ];
    const makeDynamicStep = (
      mode: 'safe' | 'danger' | 'boom',
    ): AgentModelStreamPart[] => [
      {
        type: 'tool-call',
        toolCallId: 'c-charge',
        toolName: 'safeCharge',
        input: '{"amount":250}',
      },
      {
        type: 'tool-call',
        toolCallId: 'c-cond',
        toolName: 'conditionalDelete',
        input: JSON.stringify({ mode }),
      },
      { type: 'finish', finishReason: 'tool-calls', usage: reportedUsage(10, 5) },
    ];

    // 1. Static needsApproval: true after safeCharge fails before safeCharge runs across all 3 standalone APIs.
    await expect(
      completeText({
        driver: createScriptedModelDriver({ steps: [makeStaticStep()] }),
        prompt: 'charge then delete',
        tools,
      }),
    ).rejects.toMatchObject({
      name: 'AgentToolApprovalError',
      reason: 'approval-unsupported',
    });
    expect(chargeExecutions).toBe(0);
    expect(deleteExecutions).toBe(0);

    const staticStream = streamComplete({
      driver: createScriptedModelDriver({ steps: [makeStaticStep()] }),
      prompt: 'charge then delete stream',
      tools,
    });
    await expect(staticStream.result).rejects.toBeInstanceOf(AgentToolApprovalError);
    await expect(staticStream.result).rejects.toMatchObject({
      reason: 'approval-unsupported',
    });
    await expect(
      (async () => {
        for await (const _part of staticStream.parts) {
          // drain
        }
      })(),
    ).rejects.toMatchObject({
      name: 'AgentToolApprovalError',
      reason: 'approval-unsupported',
    });
    expect(chargeExecutions).toBe(0);
    expect(deleteExecutions).toBe(0);

    await expect(
      completeObject({
        driver: createScriptedModelDriver({ steps: [makeStaticStep()] }),
        prompt: 'charge then delete object',
        schema: z.object({ ok: z.boolean() }),
        tools,
      }),
    ).rejects.toMatchObject({
      name: 'AgentToolApprovalError',
      reason: 'approval-unsupported',
    });
    expect(chargeExecutions).toBe(0);
    expect(deleteExecutions).toBe(0);

    // 2. Dynamic async needsApproval returning true fails before safeCharge runs across all 3 standalone APIs.
    await expect(
      completeText({
        driver: createScriptedModelDriver({ steps: [makeDynamicStep('danger')] }),
        prompt: 'dynamic danger text',
        tools,
      }),
    ).rejects.toMatchObject({
      name: 'AgentToolApprovalError',
      reason: 'approval-unsupported',
    });
    expect(chargeExecutions).toBe(0);
    expect(deleteExecutions).toBe(0);

    const dynStream = streamComplete({
      driver: createScriptedModelDriver({ steps: [makeDynamicStep('danger')] }),
      prompt: 'dynamic danger stream',
      tools,
    });
    await expect(dynStream.result).rejects.toMatchObject({
      name: 'AgentToolApprovalError',
      reason: 'approval-unsupported',
    });
    await expect(
      (async () => {
        for await (const _part of dynStream.parts) {
          // drain
        }
      })(),
    ).rejects.toMatchObject({
      name: 'AgentToolApprovalError',
      reason: 'approval-unsupported',
    });
    expect(chargeExecutions).toBe(0);

    await expect(
      completeObject({
        driver: createScriptedModelDriver({ steps: [makeDynamicStep('danger')] }),
        prompt: 'dynamic danger object',
        schema: z.object({ ok: z.boolean() }),
        tools,
      }),
    ).rejects.toMatchObject({
      name: 'AgentToolApprovalError',
      reason: 'approval-unsupported',
    });
    expect(chargeExecutions).toBe(0);

    // 3. Throwing async needsApproval predicate also aborts before safeCharge runs.
    await expect(
      completeText({
        driver: createScriptedModelDriver({ steps: [makeDynamicStep('boom')] }),
        prompt: 'dynamic boom',
        tools,
      }),
    ).rejects.toThrow('policy lookup offline');
    expect(chargeExecutions).toBe(0);

    // 4. Negative control: dynamic needsApproval returning false evaluates once and allows both tools to run.
    predicateCalls = 0;
    const allowedRes = await completeText({
      driver: createScriptedModelDriver({
        steps: [
          makeDynamicStep('safe'),
          [
            { type: 'text-delta', id: 't1', delta: 'Allowed.' },
            { type: 'finish', finishReason: 'stop', usage: reportedUsage(12, 3) },
          ],
        ],
      }),
      prompt: 'dynamic safe',
      tools,
    });
    expect(allowedRes.text).toBe('Allowed.');
    expect(predicateCalls).toBe(1);
    expect(chargeExecutions).toBe(1);
    expect(deleteExecutions).toBe(1);

    // 5. Negative control: non-executable client-only tool with needsApproval: true does not throw.
    const handoffRes = await completeText({
      driver: createScriptedModelDriver({
        steps: [
          [
            {
              type: 'tool-call',
              toolCallId: 'c-charge-2',
              toolName: 'safeCharge',
              input: '{"amount":10}',
            },
            {
              type: 'tool-call',
              toolCallId: 'c-client',
              toolName: 'clientOnlyGated',
              input: '{"note":"confirm"}',
            },
            { type: 'finish', finishReason: 'tool-calls', usage: reportedUsage(8, 3) },
          ],
        ],
      }),
      prompt: 'client handoff',
      tools,
    });
    expect(handoffRes.steps).toHaveLength(1);
    expect(chargeExecutions).toBe(2);

    // 6. Negative control: approval-gated call refused by beforeStepToolCalls does not throw approval error.
    const refusedRes = await completeText({
      driver: createScriptedModelDriver({
        steps: [
          makeStaticStep(),
          [
            { type: 'text-delta', id: 't2', delta: 'Refused cleanly.' },
            { type: 'finish', finishReason: 'stop', usage: reportedUsage(12, 4) },
          ],
        ],
      }),
      prompt: 'batch refuse gated',
      tools,
      beforeStepToolCalls: () => ({
        refuse: new Map([
          [
            'c-delete',
            new AgentToolError({
              code: 'POLICY_DENIED',
              message: 'Denied by batch hook',
            }),
          ],
        ]),
      }),
    });
    expect(refusedRes.text).toBe('Refused cleanly.');
    expect(chargeExecutions).toBe(3);
    expect(deleteExecutions).toBe(1);

    // 7. Negative control: approval-gated call past maxToolCallsPerStep is refused with limit error, not approval error.
    const cappedRes = await completeText({
      driver: createScriptedModelDriver({
        steps: [
          makeStaticStep(),
          [
            { type: 'text-delta', id: 't3', delta: 'Capped cleanly.' },
            { type: 'finish', finishReason: 'stop', usage: reportedUsage(12, 4) },
          ],
        ],
      }),
      prompt: 'cap gated',
      tools,
      stepBarriers: { maxToolCallsPerStep: 1 },
    });
    expect(cappedRes.text).toBe('Capped cleanly.');
    expect(chargeExecutions).toBe(4);
    expect(deleteExecutions).toBe(1);
    const cappedToolMsg = cappedRes.steps[0]?.response.messages.find(
      (m) => m.role === 'tool',
    );
    expect(JSON.stringify(cappedToolMsg)).toContain('STEP_TOOL_CALL_LIMIT');
  });

  test('parity: beforeStepToolCalls allows and refuses calls with safe error redaction across createAgentRuntime, completeText, streamComplete, and completeObject', async () => {
    const runVariant = async (variant: 'durable' | 'text' | 'stream' | 'object') => {
      const executed: string[] = [];
      const seenBatch: { stepNumber: number; ids: string[]; instructionCount: number }[] =
        [];
      const tools = {
        allowed: defineAgentTool({
          description: 'Allowed tool',
          input: z.object({ id: z.string() }),
          execute: async ({ id }) => {
            executed.push(`allowed:${id}`);
            return { ok: id };
          },
        }),
        typedRefused: defineAgentTool({
          description: 'Refused with AgentToolError',
          input: z.object({ id: z.string() }),
          execute: async ({ id }) => {
            executed.push(`typedRefused:${id}`);
            return { ok: id };
          },
        }),
        plainRefused: defineAgentTool({
          description: 'Refused with plain Error',
          input: z.object({ id: z.string() }),
          execute: async ({ id }) => {
            executed.push(`plainRefused:${id}`);
            return { ok: id };
          },
        }),
      };
      const steps: AgentModelStreamPart[][] = [
        [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'allowed',
            input: '{"id":"1"}',
          },
          {
            type: 'tool-call',
            toolCallId: 'c2',
            toolName: 'typedRefused',
            input: '{"id":"2"}',
          },
          {
            type: 'tool-call',
            toolCallId: 'c3',
            toolName: 'plainRefused',
            input: '{"id":"3"}',
          },
          { type: 'finish', finishReason: 'tool-calls', usage: reportedUsage(10, 5) },
        ],
        [
          { type: 'text-delta', id: 't1', delta: '{"done":true}' },
          { type: 'finish', finishReason: 'stop', usage: reportedUsage(15, 5) },
        ],
      ];
      const hook: AgentStepToolCallBatchHook = ({ stepNumber, calls, instructions }) => {
        seenBatch.push({
          stepNumber,
          ids: calls.map((c) => `${c.toolCallId}:${c.toolName}`),
          instructionCount: instructions.length,
        });
        return {
          refuse: new Map<string, AgentToolError | Error>([
            [
              'c2',
              new AgentToolError({
                code: 'POLICY_BLOCK',
                message: 'Blocked by batch policy',
              }),
            ],
            ['c3', new Error('SECRET_INTERNAL_TOKEN_999')],
          ]),
        };
      };

      let step2ToolMsg: unknown;
      let streamErrorText = '';
      if (variant === 'durable') {
        const { driver, result } = await runDurableScenario({
          steps,
          tools,
          instructions: 'durable policy',
          beforeStepToolCalls: hook,
        });
        expect(result.reason).toBe('success');
        step2ToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      } else if (variant === 'text') {
        const driver = createScriptedModelDriver({ steps });
        const res = await completeText({
          driver,
          instructions: 'standalone policy',
          prompt: 'go',
          tools,
          beforeStepToolCalls: hook,
        });
        expect(res.text).toBe('{"done":true}');
        step2ToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      } else if (variant === 'stream') {
        const driver = createScriptedModelDriver({ steps });
        const stream = streamComplete({
          driver,
          instructions: 'stream policy',
          prompt: 'go',
          tools,
          beforeStepToolCalls: hook,
        });
        const parts: CompleteStreamPart[] = [];
        for await (const part of stream.parts) {
          parts.push(part);
        }
        expect((await stream.result).text).toBe('{"done":true}');
        streamErrorText = JSON.stringify(
          parts
            .filter((p) => p.type === 'tool-error')
            .map((p) => (p.error instanceof Error ? p.error.message : String(p.error))),
        );
        step2ToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      } else {
        const driver = createScriptedModelDriver({ steps });
        const res = await completeObject({
          driver,
          instructions: 'object policy',
          prompt: 'go',
          schema: z.object({ done: z.boolean() }),
          tools,
          beforeStepToolCalls: hook,
        });
        expect(res.object).toEqual({ done: true });
        step2ToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      }

      expect(seenBatch).toEqual([
        {
          stepNumber: 0,
          ids: ['c1:allowed', 'c2:typedRefused', 'c3:plainRefused'],
          instructionCount: 1,
        },
      ]);
      expect(executed).toEqual(['allowed:1']);
      const wireJson = JSON.stringify(step2ToolMsg);
      expect(wireJson).toContain('POLICY_BLOCK');
      expect(wireJson).toContain('Blocked by batch policy');
      expect(wireJson).toContain('Tool execution failed');
      expect(wireJson).not.toContain('SECRET_INTERNAL_TOKEN_999');
      expect(streamErrorText).not.toContain('SECRET_INTERNAL_TOKEN_999');
    };

    await runVariant('durable');
    await runVariant('text');
    await runVariant('stream');
    await runVariant('object');
  });

  test('parity: stepBarriers enforces maxToolCallsPerStep, toolDependencies ordering, and onPredecessorFailure refuse across createAgentRuntime, completeText, streamComplete, and completeObject', async () => {
    const entityDeps: NonNullable<AgentStepBarriers['toolDependencies']> = ({
      toolName,
      input,
    }) => {
      const entity =
        typeof input === 'object' && input !== null && 'entity' in input
          ? String(Reflect.get(input, 'entity'))
          : undefined;
      if (!entity) return undefined;
      return toolName.startsWith('write') ? { writes: [entity] } : { reads: [entity] };
    };

    const runBarriersSuite = async (
      variant: 'durable' | 'text' | 'stream' | 'object',
    ) => {
      // A. maxToolCallsPerStep caps at 1 and refuses extra call with STEP_TOOL_CALL_LIMIT.
      const cappedRan: string[] = [];
      const cappedTools = {
        ping: defineAgentTool({
          description: 'Ping',
          input: z.object({ n: z.number() }),
          execute: async ({ n }) => {
            cappedRan.push(`ping:${n}`);
            return { n };
          },
        }),
      };
      const capSteps: AgentModelStreamPart[][] = [
        [
          { type: 'tool-call', toolCallId: 'k1', toolName: 'ping', input: '{"n":1}' },
          { type: 'tool-call', toolCallId: 'k2', toolName: 'ping', input: '{"n":2}' },
          { type: 'finish', finishReason: 'tool-calls', usage: reportedUsage(8, 4) },
        ],
        [
          { type: 'text-delta', id: 't1', delta: '{"ok":true}' },
          { type: 'finish', finishReason: 'stop', usage: reportedUsage(10, 4) },
        ],
      ];
      let capToolMsg: unknown;
      if (variant === 'durable') {
        const { driver, result } = await runDurableScenario({
          steps: capSteps,
          tools: cappedTools,
          stepBarriers: { maxToolCallsPerStep: 1 },
        });
        expect(result.reason).toBe('success');
        capToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      } else if (variant === 'text') {
        const driver = createScriptedModelDriver({ steps: capSteps });
        await completeText({
          driver,
          prompt: 'cap',
          tools: cappedTools,
          stepBarriers: { maxToolCallsPerStep: 1 },
        });
        capToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      } else if (variant === 'stream') {
        const driver = createScriptedModelDriver({ steps: capSteps });
        const s = streamComplete({
          driver,
          prompt: 'cap',
          tools: cappedTools,
          stepBarriers: { maxToolCallsPerStep: 1 },
        });
        for await (const _part of s.parts) {
          // drain
        }
        await s.result;
        capToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      } else {
        const driver = createScriptedModelDriver({ steps: capSteps });
        const res = await completeObject({
          driver,
          prompt: 'cap',
          schema: z.object({ ok: z.boolean() }),
          tools: cappedTools,
          stepBarriers: { maxToolCallsPerStep: 1 },
        });
        expect(res.object).toEqual({ ok: true });
        capToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      }
      expect(cappedRan).toEqual(['ping:1']);
      expect(JSON.stringify(capToolMsg)).toContain('STEP_TOOL_CALL_LIMIT');

      // B. toolDependencies orders write -> read on same entity and onPredecessorFailure: 'refuse' blocks dependent read after failure.
      const timeline: string[] = [];
      const depTools = {
        writeDoc: defineAgentTool({
          description: 'Write document',
          input: z.object({ entity: z.string(), fail: z.boolean().optional() }),
          execute: async ({ entity, fail }) => {
            timeline.push(`write:${entity}:start`);
            await Bun.sleep(15);
            timeline.push(`write:${entity}:end`);
            if (fail) throw new Error('disk write error');
            return { written: entity };
          },
        }),
        readDoc: defineAgentTool({
          description: 'Read document',
          input: z.object({ entity: z.string() }),
          execute: async ({ entity }) => {
            timeline.push(`read:${entity}`);
            return { read: entity };
          },
        }),
      };
      const depSteps: AgentModelStreamPart[][] = [
        [
          {
            type: 'tool-call',
            toolCallId: 'w-ok',
            toolName: 'writeDoc',
            input: '{"entity":"doc-a"}',
          },
          {
            type: 'tool-call',
            toolCallId: 'r-ok',
            toolName: 'readDoc',
            input: '{"entity":"doc-a"}',
          },
          {
            type: 'tool-call',
            toolCallId: 'w-fail',
            toolName: 'writeDoc',
            input: '{"entity":"doc-b","fail":true}',
          },
          {
            type: 'tool-call',
            toolCallId: 'r-blocked',
            toolName: 'readDoc',
            input: '{"entity":"doc-b"}',
          },
          { type: 'finish', finishReason: 'tool-calls', usage: reportedUsage(12, 6) },
        ],
        [
          { type: 'text-delta', id: 't2', delta: '{"ok":true}' },
          { type: 'finish', finishReason: 'stop', usage: reportedUsage(16, 4) },
        ],
      ];
      const barriers = {
        toolDependencies: entityDeps,
        onPredecessorFailure: 'refuse' as const,
      };
      let depToolMsg: unknown;
      if (variant === 'durable') {
        const { driver, result } = await runDurableScenario({
          steps: depSteps,
          tools: depTools,
          stepBarriers: barriers,
        });
        expect(result.reason).toBe('success');
        depToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      } else if (variant === 'text') {
        const driver = createScriptedModelDriver({ steps: depSteps });
        await completeText({
          driver,
          prompt: 'deps',
          tools: depTools,
          stepBarriers: barriers,
        });
        depToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      } else if (variant === 'stream') {
        const driver = createScriptedModelDriver({ steps: depSteps });
        const s = streamComplete({
          driver,
          prompt: 'deps',
          tools: depTools,
          stepBarriers: barriers,
        });
        for await (const _part of s.parts) {
          // drain
        }
        await s.result;
        depToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      } else {
        const driver = createScriptedModelDriver({ steps: depSteps });
        const res = await completeObject({
          driver,
          prompt: 'deps',
          schema: z.object({ ok: z.boolean() }),
          tools: depTools,
          stepBarriers: barriers,
        });
        expect(res.object).toEqual({ ok: true });
        depToolMsg = driver.requests[1]?.messages.find((m) => m.role === 'tool');
      }

      // On doc-a: write finished strictly before read ran.
      expect(timeline.indexOf('write:doc-a:end')).toBeLessThan(
        timeline.indexOf('read:doc-a'),
      );
      // On doc-b: read was refused because write failed.
      expect(timeline).not.toContain('read:doc-b');
      expect(JSON.stringify(depToolMsg)).toContain('STEP_PREDECESSOR_FAILED');
    };

    await runBarriersSuite('durable');
    await runBarriersSuite('text');
    await runBarriersSuite('stream');
    await runBarriersSuite('object');
  });

  test('standalone stepBarriers fails fast with TypeError on runtime-stream-only barrier keys', async () => {
    let driverCalls = 0;
    const guardDriver: AgentModelDriver = {
      provider: 'test',
      modelId: 'never-called',
      async stream() {
        driverCalls += 1;
        return {
          parts: (async function* () {
            yield {
              type: 'finish' as const,
              finishReason: 'stop' as const,
              usage: reportedUsage(1, 1),
            };
          })(),
        };
      },
    };

    const runtimeOnlyEntries: readonly [string, unknown][] = [
      ['stepText', 'after-tools'],
      ['maxReasoningCharsPerStep', 100],
      ['onMaxReasoningChars', 'finish-length'],
      ['stepTextOnInterrupt', 'flush'],
      ['filterStepText', (text: string) => text],
    ];

    for (const [key, value] of runtimeOnlyEntries) {
      const badBarriers = Object.assign({ maxToolCallsPerStep: 2 }, { [key]: value });
      await expect(
        completeText({
          driver: guardDriver,
          prompt: 'hi',
          stepBarriers: badBarriers,
        }),
      ).rejects.toThrow(TypeError);

      const badStream = streamComplete({
        driver: guardDriver,
        prompt: 'hi',
        stepBarriers: badBarriers,
      });
      await expect(badStream.result).rejects.toThrow(TypeError);
      await expect(
        (async () => {
          for await (const _part of badStream.parts) {
            // drain
          }
        })(),
      ).rejects.toThrow(TypeError);

      await expect(
        completeObject({
          driver: guardDriver,
          prompt: 'hi',
          schema: z.object({ ok: z.boolean() }),
          stepBarriers: badBarriers,
        }),
      ).rejects.toThrow(TypeError);
    }

    // Invalid shared numeric bound fails fast with RangeError before invoking the driver.
    await expect(
      completeText({
        driver: guardDriver,
        prompt: 'hi',
        stepBarriers: { maxToolCallsPerStep: 0 },
      }),
    ).rejects.toThrow(RangeError);
    expect(driverCalls).toBe(0);
  });

  test('parity: repairToolCall and approval enforcement match across createAgentRuntime, completeText, and streamComplete', async () => {
    // A. repairToolCall repairs unknown tool name + invalid input, while fencing inactive tools.
    const runRepair = async (variant: 'durable' | 'text' | 'stream') => {
      const ran: Array<{ tool: string; id: number }> = [];
      const tools = {
        lookup: defineAgentTool({
          description: 'Lookup by positive integer id',
          input: z.object({ id: z.number().int().positive() }),
          execute: async ({ id }) => {
            ran.push({ tool: 'lookup', id });
            return { found: id };
          },
        }),
        inactiveSecret: defineAgentTool({
          description: 'Inactive tool blocked by activeTools',
          input: z.object({ id: z.number() }),
          execute: async ({ id }) => {
            ran.push({ tool: 'inactiveSecret', id });
            return { leaked: id };
          },
        }),
      };
      const repair: AgentToolCallRepairFunction = ({ toolCall, error }) => {
        if (error.kind === 'unknown-tool' && toolCall.toolName === 'lookup_typo') {
          return {
            toolCallId: toolCall.toolCallId,
            toolName: 'lookup',
            input: toolCall.input,
          };
        }
        if (error.kind === 'invalid-input' && toolCall.toolName === 'lookup') {
          return {
            toolCallId: toolCall.toolCallId,
            toolName: 'lookup',
            input: '{"id":42}',
          };
        }
        if (toolCall.toolName === 'inactiveSecret') {
          return {
            toolCallId: toolCall.toolCallId,
            toolName: 'inactiveSecret',
            input: toolCall.input,
          };
        }
        return null;
      };
      const steps: AgentModelStreamPart[][] = [
        [
          {
            type: 'tool-call',
            toolCallId: 'r1',
            toolName: 'lookup_typo',
            input: '{"id":7}',
          },
          { type: 'tool-call', toolCallId: 'r2', toolName: 'lookup', input: '{"id":-1}' },
          {
            type: 'tool-call',
            toolCallId: 'r3',
            toolName: 'inactiveSecret',
            input: '{"id":9}',
          },
          { type: 'finish', finishReason: 'tool-calls', usage: reportedUsage(10, 5) },
        ],
        [
          { type: 'text-delta', id: 't1', delta: 'Repaired.' },
          { type: 'finish', finishReason: 'stop', usage: reportedUsage(14, 3) },
        ],
      ];

      if (variant === 'durable') {
        const { result } = await runDurableScenario({
          steps,
          tools,
          activeTools: ['lookup'],
          repairToolCall: repair,
        });
        expect(result.reason).toBe('success');
      } else if (variant === 'text') {
        const res = await completeText({
          driver: createScriptedModelDriver({ steps }),
          prompt: 'repair',
          tools,
          prepareStep: () => ({ activeTools: ['lookup'] }),
          repairToolCall: repair,
        });
        expect(res.text).toBe('Repaired.');
      } else {
        const s = streamComplete({
          driver: createScriptedModelDriver({ steps }),
          prompt: 'repair',
          tools,
          prepareStep: () => ({ activeTools: ['lookup'] }),
          repairToolCall: repair,
        });
        for await (const _part of s.parts) {
          // drain
        }
        expect((await s.result).text).toBe('Repaired.');
      }
      expect(ran).toEqual([
        { tool: 'lookup', id: 7 },
        { tool: 'lookup', id: 42 },
      ]);
    };

    await runRepair('durable');
    await runRepair('text');
    await runRepair('stream');

    // B. Approval enforcement parity: needsApproval: true blocks execution on all three paths.
    let protectedRuns = 0;
    const approvalTools = {
      protectedTool: defineAgentTool({
        description: 'Requires approval',
        input: z.object({ target: z.string() }),
        needsApproval: true,
        execute: async ({ target }) => {
          protectedRuns += 1;
          return { target };
        },
      }),
    };
    const approvalStep: AgentModelStreamPart[] = [
      {
        type: 'tool-call',
        toolCallId: 'a1',
        toolName: 'protectedTool',
        input: '{"target":"prod"}',
      },
      { type: 'finish', finishReason: 'tool-calls', usage: reportedUsage(6, 3) },
    ];

    const durableApproval = await runDurableScenario({
      steps: [approvalStep],
      tools: approvalTools,
    });
    expect(durableApproval.result.reason).toBe('provider_stop');
    expect(protectedRuns).toBe(0);
    const approvalParts = durableApproval.snapshot.messages.flatMap((message) =>
      message.parts.filter((part) => part.type === 'tool-approval-request'),
    );
    expect(approvalParts).toHaveLength(1);
    expect(approvalParts[0]).toMatchObject({
      type: 'tool-approval-request',
      callId: 'a1',
    });

    await expect(
      completeText({
        driver: createScriptedModelDriver({ steps: [approvalStep] }),
        prompt: 'approve',
        tools: approvalTools,
      }),
    ).rejects.toMatchObject({
      name: 'AgentToolApprovalError',
      reason: 'approval-unsupported',
    });
    expect(protectedRuns).toBe(0);

    const approvalStream = streamComplete({
      driver: createScriptedModelDriver({ steps: [approvalStep] }),
      prompt: 'approve stream',
      tools: approvalTools,
    });
    await expect(approvalStream.result).rejects.toMatchObject({
      name: 'AgentToolApprovalError',
      reason: 'approval-unsupported',
    });
    expect(protectedRuns).toBe(0);
  });
});
