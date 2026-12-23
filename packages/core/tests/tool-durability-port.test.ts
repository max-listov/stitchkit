import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type { McpProgressUpdate } from '../src/contract/runtime-context';
import {
  type AgentRuntimeEvent,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { fromAiSdkTools } from '../src/entrypoints/agent-runtime/ai-sdk';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import {
  type AgentStoreEventEnvelope,
  type AgentToolSet,
  createLocalStepDurability,
  defineRuntimeTool,
  mountAgentTools,
  type StepDurabilityLedger,
  type ToolDurability,
} from '../src/entrypoints/tools';
import { mountAgent } from '../src/entrypoints/tools/agent';
import type { MethodDef } from '../src/server/types';

/*
 * `mountAgent` could already put `step` / `sleep` / `waitFor` into a tool body — but only
 * `agent-runtime` could supply them, because the only implementation is built over the agent
 * store. So a capability designed for mounted tools was reachable only by adopting a different
 * product whole, and an application running its own loop wrote the same durable bookkeeping
 * beside its tools instead of inside them.
 *
 * Publishing the factory agent-runtime uses would not have fixed that: its parameter is a type
 * only the store constructs, so the export would be public and unusable — the shape ADR 0142
 * refuses by name. The port goes the other way: the tools layer states what it needs, and
 * whoever already has a ledger satisfies it.
 */

/** The mounted tool's executor, narrowed once — the shape every agent test uses. */
function executable(tools: AgentToolSet, name: string) {
  const execute = tools[name]?.execute;
  if (!execute) throw new Error(`expected executable tool ${name}`);
  return execute;
}

const method: MethodDef<unknown, unknown, unknown> = {
  method: 'POST',
  path: '/',
  serviceName: 'media',
  key: 'render',
  desc: 'Render one asset',
  inputSchema: z.object({ prompt: z.string() }),
  outputSchema: z.object({ asset: z.string() }),
  handler: async (ctx) => {
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    const durability: ToolDurability['step'] | undefined = ctx.step;
    if (!durability) return { asset: 'no-durability' };
    const asset = await durability('render', () => `asset-for-${String(ctx.input)}`);
    return { asset };
  },
};

const service = {
  name: 'media',
  prefix: 'media',
  scope: 'public',
  methods: { render: method },
};

function ledger(): { durability: ToolDurability; ran: string[] } {
  const recorded = new Map<string, unknown>();
  const ran: string[] = [];
  return {
    ran,
    durability: {
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      step: async (name, body) => {
        if (recorded.has(name)) return recorded.get(name);
        ran.push(name);
        const value = await body();
        recorded.set(name, value);
        return value;
      },
      sleep: async () => undefined,
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      waitFor: async () => undefined,
    },
  };
}

describe('a mounted tool body can be made restartable without agent-runtime', () => {
  test('a declared factory puts step into the handler context', async () => {
    const { durability, ran } = ledger();
    const tools = mountAgentTools(service, {
      access: { open: 'local-operator' },
      durability: () => durability,
    });
    const execute = executable(tools, 'render_media');

    const result = await execute(
      { prompt: 'forest' },
      { toolCallId: 'call-1', messages: [] },
    );
    expect(result).toEqual({ asset: 'asset-for-[object Object]' });
    expect(ran).toEqual(['render']);
  });

  test('a replay returns the record instead of running the body again', async () => {
    const { durability, ran } = ledger();
    const tools = mountAgentTools(service, {
      access: { open: 'local-operator' },
      durability: () => durability,
    });
    const execute = executable(tools, 'render_media');

    await execute({ prompt: 'forest' }, { toolCallId: 'call-1', messages: [] });
    await execute({ prompt: 'forest' }, { toolCallId: 'call-1', messages: [] });
    // The whole point: the second call did not re-run the effectful body.
    expect(ran).toEqual(['render']);
  });

  test('the factory is given the provider call id, so a ledger can key by it', async () => {
    const seen: string[] = [];
    const { durability } = ledger();
    const tools = mountAgentTools(service, {
      access: { open: 'local-operator' },
      durability: (toolCallId) => {
        seen.push(toolCallId);
        return durability;
      },
    });
    const execute = executable(tools, 'render_media');
    await execute({ prompt: 'a' }, { toolCallId: 'call-7', messages: [] });
    expect(seen).toEqual(['call-7']);
  });

  test('the call signal reaches the factory, so a park can end when the call does', async () => {
    let seen: AbortSignal | undefined;
    const { durability } = ledger();
    const tools = mountAgentTools(service, {
      access: { open: 'local-operator' },
      durability: (_toolCallId, signal) => {
        seen = signal;
        return durability;
      },
    });
    const execute = executable(tools, 'render_media');
    const controller = new AbortController();
    await execute(
      { prompt: 'a' },
      {
        toolCallId: 'call-8',
        messages: [],
        abortSignal: controller.signal,
      },
    );
    expect(seen).toBe(controller.signal);
  });

  test("the runtime's own durability wins over a declared factory", async () => {
    // When `agent-runtime` drives the call it passes its durability directly on
    // `AgentToolCall.durability`. That one is the run's ledger, and the run is
    // recorded there — a declared factory must not silently redirect its steps elsewhere.
    const fromRuntime = ledger();
    const fromFactory = ledger();
    const tools = mountAgentTools(service, {
      access: { open: 'local-operator' },
      durability: () => fromFactory.durability,
    });
    const execute = executable(tools, 'render_media');
    await execute(
      { prompt: 'a' },
      {
        toolCallId: 'call-10',
        messages: [],
        durability: fromRuntime.durability,
      },
    );
    expect(fromRuntime.ran).toEqual(['render']);
    expect(fromFactory.ran).toEqual([]);
  });

  test('without the option the tool body sees no durability at all', async () => {
    const tools = mountAgentTools(service, { access: { open: 'local-operator' } });
    const execute = executable(tools, 'render_media');
    expect(
      await execute({ prompt: 'a' }, { toolCallId: 'call-9', messages: [] }),
    ).toEqual({
      asset: 'no-durability',
    });
  });
});

/*
 * The engine, not only the port.
 *
 * A port alone would have handed the consumer a seam and left them to write replay,
 * absolute deadlines and park/deliver themselves — more code than the sixty lines they
 * already had beside their tools. The engine is self-contained (its runtime closure is
 * itself and zod; the ledger it needs is two methods), so it ships from `stitchkit/tools`
 * and the consumer supplies the two methods over the database they already have.
 */
describe('the durability engine runs over a two-method ledger the application owns', () => {
  /** A ledger written from scratch — the shape a consumer would put over their own table. */
  function twoMethodLedger(): StepDurabilityLedger & { rows: AgentStoreEventEnvelope[] } {
    const rows: AgentStoreEventEnvelope[] = [];
    return {
      rows,
      appendEvent: async (input) => {
        const row: AgentStoreEventEnvelope = {
          schemaVersion: 1,
          eventId: `e${rows.length + 1}`,
          conversationId: input.conversationId,
          seq: rows.length + 1,
          kind: input.kind,
          occurredAt: new Date().toISOString(),
          payload: input.payload,
          ...(input.ignorable && { ignorable: true }),
        };
        rows.push(row);
        return row;
      },
      readEvents: async (input) => {
        const from = input.fromSeq ?? 1;
        const items = rows.filter(
          (row) =>
            row.conversationId === input.conversationId &&
            row.seq >= from &&
            (input.toSeq === undefined || row.seq <= input.toSeq),
        );
        return { items };
      },
    };
  }

  test('a replay in a fresh engine over the same ledger skips the body', async () => {
    const ledger = twoMethodLedger();
    let bodies = 0;
    const method: MethodDef<unknown, unknown, unknown> = {
      method: 'POST',
      path: '/',
      serviceName: 'media',
      key: 'render',
      desc: 'Render one asset',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.object({ asset: z.string() }),
      handler: async (ctx) => {
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        const step: ToolDurability['step'] = ctx.step;
        const asset = await step('render', () => {
          bodies += 1;
          return 'asset-1';
        });
        return { asset };
      },
    };
    const tools = mountAgentTools(
      { name: 'media', prefix: 'media', scope: 'public', methods: { render: method } },
      {
        // A fresh engine per call, as a restarted host would build one — the
        // ledger is the only thing that survives, and it is what makes replay work.
        access: { open: 'local-operator' },
        durability: (toolCallId) =>
          createLocalStepDurability({
            store: ledger,
            conversationId: 'conversation-1',
            runId: toolCallId,
          }),
      },
    );
    const execute = executable(tools, 'render_media');
    const call = { toolCallId: 'call-1', messages: [] };

    expect(await execute({ prompt: 'forest' }, call)).toEqual({ asset: 'asset-1' });
    expect(await execute({ prompt: 'forest' }, call)).toEqual({ asset: 'asset-1' });

    expect(bodies).toBe(1);
    // The proof is in the ledger the application owns: one recorded step.
    expect(ledger.rows.map((row) => row.kind)).toEqual(['durability/step']);
  });
});

function steppingClock(): () => Date {
  let at = Date.UTC(2026, 10, 29);
  return () => {
    at += 1_000;
    return new Date(at);
  };
}

function scriptedToolDriver(toolName: string, toolCallId: string, inputJson: string) {
  const usage = {
    inputTokens: { value: 1, provenance: 'provider-reported' as const },
    outputTokens: { value: 1, provenance: 'provider-reported' as const },
  };
  return createScriptedModelDriver({
    provider: 'test',
    modelId: 'compat-durable',
    steps: [
      [
        { type: 'tool-call', toolCallId, toolName, input: inputJson },
        { type: 'finish', finishReason: 'tool-calls', usage },
      ],
      [
        { type: 'text-start', id: 'answer' },
        { type: 'text-delta', id: 'answer', delta: 'done' },
        { type: 'text-end', id: 'answer' },
        { type: 'finish', finishReason: 'stop', usage },
      ],
    ],
  });
}

describe('fromAiSdkTools(mountAgent(...)) preserves durability and progress', () => {
  test('replays a completed step after mid-tool interrupt and delivers progress inside createAgentRuntime', async () => {
    const store = createMemoryAgentRuntimeStore();
    const events: AgentRuntimeEvent[] = [];
    const observedCapabilities: Array<{
      step: boolean;
      sleep: boolean;
      waitFor: boolean;
    }> = [];
    const firstStepDone = Promise.withResolvers<void>();
    const crashGate = Promise.withResolvers<void>();
    let attempts = 0;
    let firstExecutions = 0;
    let secondExecutions = 0;

    const durableWork = defineRuntimeTool({
      name: 'render_work',
      description: 'Render durable work through mountAgent compatibility path',
      identity: { serviceName: 'media', action: 'render_work', method: 'POST' },
      input: z.object({ prompt: z.string() }),
      output: z.object({ asset: z.string() }),
      handler: async (ctx) => {
        const attempt = ++attempts;
        observedCapabilities.push({
          step: typeof ctx.step === 'function',
          sleep: typeof ctx.sleep === 'function',
          waitFor: typeof ctx.waitFor === 'function',
        });
        await ctx.reportProgress?.({ message: 'step-one', progress: 1, total: 2 });
        const runFirst = () => {
          firstExecutions += 1;
          return `first-${ctx.input.prompt}`;
        };
        const first = ctx.step ? await ctx.step('first', runFirst) : runFirst();
        if (attempt === 1) {
          firstStepDone.resolve();
          // Hold attempt 1 mid-tool to simulate a crash before step 2 starts.
          await crashGate.promise;
          throw new Error('simulated mid-tool crash');
        }
        const runSecond = () => {
          secondExecutions += 1;
          return 'second-ok';
        };
        const second = ctx.step ? await ctx.step('second', runSecond) : runSecond();
        await ctx.reportProgress?.({ message: 'step-two', progress: 2, total: 2 });
        return { asset: `${first}:${second}` };
      },
    });

    const adaptedTools = await fromAiSdkTools(
      mountAgent([], {
        access: { open: 'local-operator' },
        runtimeTools: [durableWork],
      }),
    );

    const makeRuntime = () => {
      const driver = scriptedToolDriver(
        'render_work',
        'call-durable-1',
        '{"prompt":"forest"}',
      );
      return createAgentRuntime({
        protocol: defineAgentProtocol({
          context: z.object({}),
          inputMetadata: z.object({}),
        }),
        store,
        durability: true,
        models: {
          resolve: () => ({
            descriptor: {
              provider: 'test',
              modelId: 'compat-durable',
              contextWindow: 4096,
              capabilities: ['tools'],
            },
            driver,
          }),
        },
        prompt: () => ({
          instructions: 'Test',
          instructionTokens: { value: 1, provenance: 'computed' },
          contextDecision: 'fits',
          availableHistoryTokens: 1000,
          sections: [],
        }),
        tools: () => adaptedTools,
        publish: (event) => void events.push(event),
        loop: { maxSteps: 2 },
        now: steppingClock(),
      });
    };

    const runtime1 = makeRuntime();
    const runtime2 = makeRuntime();
    try {
      const ticket1 = runtime1.submit({
        conversationId: 'compat-durable-conv',
        idempotencyKey: 'req-1',
        context: {},
        parts: [{ type: 'text', text: 'render' }],
        metadata: {},
      });
      void ticket1.result.catch(() => undefined);

      await firstStepDone.promise;

      const outcomes = await runtime2.recover({
        resolveContext: () => ({}),
        decide: () => ({ action: 'requeue', replaySafe: true }),
      });
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.outcome).toBe('requeued');
      const resumedResult = outcomes[0]?.result;
      if (!resumedResult) throw new Error('expected requeued recovery result');
      expect((await resumedResult).reason).toBe('success');
    } finally {
      crashGate.resolve();
      await runtime1.close({ forceTimeoutMs: 1_000 });
      await runtime2.close({ forceTimeoutMs: 1_000 });
    }

    const recorded = await store.readEvents({
      conversationId: 'compat-durable-conv',
      limit: 100,
    });
    const durableStepCount = recorded.items.filter(
      (event) => event.kind === 'durability/step',
    ).length;
    const progress = events.filter((event) => event.type === 'tool-progress');

    expect({
      observedCapabilities,
      firstExecutions,
      secondExecutions,
      durableStepCount,
      progressMessages: progress.map((event) => event.message),
    }).toEqual({
      observedCapabilities: [
        { step: true, sleep: true, waitFor: true },
        { step: true, sleep: true, waitFor: true },
      ],
      firstExecutions: 1,
      secondExecutions: 1,
      durableStepCount: 2,
      progressMessages: ['step-one', 'step-one', 'step-two'],
    });
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'tool-progress',
        callId: 'call-durable-1',
        toolName: 'render_work',
        message: 'step-one',
        progress: 1,
        total: 2,
      }),
    );
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'tool-progress',
        callId: 'call-durable-1',
        toolName: 'render_work',
        message: 'step-two',
        progress: 2,
        total: 2,
      }),
    );
  });

  test('runtime durability wins over mountAgent({ durability }) while standalone mountAgent keeps its factory', async () => {
    const standaloneFactory = ledger();
    const standaloneSdkTools = mountAgent(service, {
      access: { open: 'local-operator' },
      durability: () => standaloneFactory.durability,
    });
    const standaloneExec = standaloneSdkTools.render_media?.execute;
    if (!standaloneExec) throw new Error('expected standalone render_media execute');

    expect(
      await standaloneExec(
        { prompt: 'standalone' },
        { toolCallId: 'standalone-call', messages: [], context: undefined },
      ),
    ).toEqual({ asset: 'asset-for-[object Object]' });
    expect(standaloneFactory.ran).toEqual(['render']);

    const fromRuntime = ledger();
    const fromFactory = ledger();
    const progressUpdates: McpProgressUpdate[] = [];
    const reportingTool = defineRuntimeTool({
      name: 'render_reported',
      description: 'Render with progress and durability',
      identity: { serviceName: 'media', action: 'render_reported', method: 'POST' },
      input: z.object({ prompt: z.string() }),
      output: z.object({ asset: z.string() }),
      handler: async (ctx) => {
        await ctx.reportProgress?.({ message: 'working', progress: 1, total: 1 });
        const asset = ctx.step
          ? await ctx.step('render', () => `asset-${ctx.input.prompt}`)
          : 'no-durability';
        return { asset };
      },
    });
    const adapted = await fromAiSdkTools(
      mountAgent([], {
        access: { open: 'local-operator' },
        runtimeTools: [reportingTool],
        durability: () => fromFactory.durability,
      }),
    );
    const execute = executable(adapted, 'render_reported');

    expect(
      await execute(
        { prompt: 'compat' },
        {
          toolCallId: 'runtime-call',
          messages: [],
          durability: fromRuntime.durability,
          reportProgress: async (update) => {
            progressUpdates.push(update);
          },
        },
      ),
    ).toEqual({ asset: 'asset-compat' });
    expect(fromRuntime.ran).toEqual(['render']);
    expect(fromFactory.ran).toEqual([]);
    expect(progressUpdates).toEqual([{ message: 'working', progress: 1, total: 1 }]);
  });

  test('nested mountAgent tool calls with a different toolCallId do not inherit outer durability or progress', async () => {
    const outerLedger = ledger();
    const innerOwnLedger = ledger();
    const outerProgress: McpProgressUpdate[] = [];
    const innerObservations: Array<{
      label: string;
      step: boolean;
      sleep: boolean;
      waitFor: boolean;
    }> = [];

    const innerDef = defineRuntimeTool({
      name: 'inner_work',
      description: 'Inner mounted tool',
      identity: { serviceName: 'nested', action: 'inner_work', method: 'POST' },
      input: z.object({ label: z.string() }),
      output: z.object({ ok: z.boolean() }),
      handler: async (ctx) => {
        innerObservations.push({
          label: ctx.input.label,
          step: typeof ctx.step === 'function',
          sleep: typeof ctx.sleep === 'function',
          waitFor: typeof ctx.waitFor === 'function',
        });
        await ctx.step?.(`inner-step-${ctx.input.label}`, () => 'inner-value');
        await ctx.reportProgress?.({ message: `inner-progress-${ctx.input.label}` });
        return { ok: true };
      },
    });

    const innerDirectSdk = mountAgent([], {
      access: { open: 'local-operator' },
      runtimeTools: [innerDef],
    });
    const innerDirectExec = innerDirectSdk.inner_work?.execute;
    if (!innerDirectExec) throw new Error('expected inner_work direct execute');

    const innerAdapted = await fromAiSdkTools(
      mountAgent([], {
        access: { open: 'local-operator' },
        runtimeTools: [innerDef],
      }),
    );
    const innerAdaptedExec = executable(innerAdapted, 'inner_work');

    const innerWithOwnDurabilitySdk = mountAgent([], {
      access: { open: 'local-operator' },
      runtimeTools: [innerDef],
      durability: () => innerOwnLedger.durability,
    });
    const innerOwnExec = innerWithOwnDurabilitySdk.inner_work?.execute;
    if (!innerOwnExec) throw new Error('expected inner_work own-durability execute');

    const outerDef = defineRuntimeTool({
      name: 'outer_work',
      description: 'Outer mounted tool that invokes inner tools',
      identity: { serviceName: 'nested', action: 'outer_work', method: 'POST' },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handler: async (ctx) => {
        await ctx.step?.('outer-step', () => 'outer-value');
        await ctx.reportProgress?.({ message: 'outer-progress' });
        await innerDirectExec(
          { label: 'direct' },
          { toolCallId: 'inner', messages: [], context: undefined },
        );
        await innerAdaptedExec(
          { label: 'adapted' },
          { toolCallId: 'inner-adapted', messages: [] },
        );
        await innerOwnExec(
          { label: 'own' },
          { toolCallId: 'inner-own', messages: [], context: undefined },
        );
        return { ok: true };
      },
    });

    const outerAdapted = await fromAiSdkTools(
      mountAgent([], {
        access: { open: 'local-operator' },
        runtimeTools: [outerDef],
      }),
    );
    const outerExec = executable(outerAdapted, 'outer_work');

    expect(
      await outerExec(
        {},
        {
          toolCallId: 'outer',
          messages: [],
          durability: outerLedger.durability,
          reportProgress: async (update) => {
            outerProgress.push(update);
          },
        },
      ),
    ).toEqual({ ok: true });

    expect(outerLedger.ran).toEqual(['outer-step']);
    expect(outerProgress).toEqual([{ message: 'outer-progress' }]);
    expect(innerOwnLedger.ran).toEqual(['inner-step-own']);
    expect(innerObservations).toEqual([
      { label: 'direct', step: false, sleep: false, waitFor: false },
      { label: 'adapted', step: false, sleep: false, waitFor: false },
      { label: 'own', step: true, sleep: true, waitFor: true },
    ]);
  });
});
