import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { toAiSdkModelMessages } from '../src/agent-runtime/providers/ai-sdk-convert';
import { normalizeProviderHistory } from '../src/agent-runtime/providers/provider-history';
import { createSocketIOClient } from '../src/browser/socket-io';
import {
  AgentConversationArchiveSchema,
  type AgentModelStreamPart,
  type AgentRuntimeConfig,
  type AgentRuntimeStore,
  AgentToolInputError,
  type AgentUsage,
  completeText,
  createAgentObservability,
  createMemoryAgentRuntimeStore,
  decodeAgentConversationArchive,
  defineAgentProtocol,
  encodeAgentConversationArchive,
} from '../src/entrypoints/agent-runtime';
import {
  createAgentController,
  createAgentControlView,
  deriveAgentConversationActivity,
  deriveAgentConversationState,
  deriveAgentPendingInputs,
  reduceAgentControlSnapshot,
} from '../src/entrypoints/agent-runtime/browser';
import {
  AgentHarnessInputRejectedError,
  createAgentHarnessControlServer,
  createHeadlessAgentHarness,
  type HeadlessAgentHarnessConfig,
} from '../src/entrypoints/agent-runtime/harness';
import { bindAgentHarnessRealtime } from '../src/entrypoints/agent-runtime/realtime';
import { createBunSqliteAgentRuntimeStore } from '../src/entrypoints/agent-runtime/sqlite/bun';
import {
  createScriptedModelDriver,
  inspectAgentRun,
} from '../src/entrypoints/agent-runtime/testing';
import {
  type AgentInputAnswer,
  type AgentToolInputPrompt,
  type AgentToolSet,
  defineAgentTool,
} from '../src/entrypoints/tools';
import { createServer } from '../src/server/bun';
import { createSocketIOServer } from '../src/server/socket-io';
import { eventually } from './support/agent-composition';

const USAGE: AgentUsage = {
  inputTokens: { value: 4, provenance: 'provider-reported' },
  outputTokens: { value: 2, provenance: 'provider-reported' },
};

function finish(finishReason: 'stop' | 'tool-calls'): AgentModelStreamPart {
  return { type: 'finish', finishReason, usage: USAGE };
}

function textTurn(text: string): readonly AgentModelStreamPart[] {
  return [
    { type: 'text-start', id: 'txt' },
    { type: 'text-delta', id: 'txt', delta: text },
    { type: 'text-end', id: 'txt' },
    finish('stop'),
  ];
}

function toolCallTurn(
  ...calls: readonly {
    readonly id: string;
    readonly name: string;
    readonly input: unknown;
  }[]
): readonly AgentModelStreamPart[] {
  return [
    ...calls.map(
      (call): AgentModelStreamPart => ({
        type: 'tool-call',
        toolCallId: call.id,
        toolName: call.name,
        input: JSON.stringify(call.input),
      }),
    ),
    finish('tool-calls'),
  ];
}

const ContextSchema = z.object({ owner: z.string() });
type TestContext = z.infer<typeof ContextSchema>;

function makeHarness<TOOLS extends AgentToolSet>(options: {
  readonly store?: AgentRuntimeStore;
  readonly driver: ReturnType<typeof createScriptedModelDriver>;
  readonly tools: () => TOOLS;
  readonly loop?: AgentRuntimeConfig<TestContext, TOOLS>['loop'];
  readonly runs?: AgentRuntimeConfig<TestContext, TOOLS>['runs'];
  readonly terminalAcceptance?: 'require-output';
  readonly blockingPresentation?: 'local' | 'parent';
  readonly publish?: HeadlessAgentHarnessConfig<TestContext, TOOLS>['publish'];
  readonly observe?: HeadlessAgentHarnessConfig<TestContext, TOOLS>['observe'];
  readonly authorizeApprovalResponse?: HeadlessAgentHarnessConfig<
    TestContext,
    TOOLS
  >['authorizeApprovalResponse'];
  readonly authorizeInputResponse?: HeadlessAgentHarnessConfig<
    TestContext,
    TOOLS
  >['authorizeInputResponse'];
}) {
  const store = options.store ?? createMemoryAgentRuntimeStore();
  const harness = createHeadlessAgentHarness({
    store,
    protocol: defineAgentProtocol({
      context: ContextSchema,
      inputMetadata: z.object({}),
      ...(options.terminalAcceptance !== undefined && {
        terminalAcceptance: options.terminalAcceptance,
      }),
    }),
    models: {
      resolve: () => ({
        descriptor: {
          provider: 'scripted',
          modelId: 'scripted-model',
          contextWindow: 32_000,
          capabilities: ['tools'],
        },
        driver: options.driver,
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
    tools: options.tools,
    ...(options.loop !== undefined && { loop: options.loop }),
    ...(options.runs !== undefined && { runs: options.runs }),
    ...(options.blockingPresentation !== undefined && {
      blockingPresentation: options.blockingPresentation,
    }),
    ...(options.publish !== undefined && { publish: options.publish }),
    ...(options.observe !== undefined && { observe: options.observe }),
    ...(options.authorizeApprovalResponse !== undefined && {
      authorizeApprovalResponse: options.authorizeApprovalResponse,
    }),
    ...(options.authorizeInputResponse !== undefined && {
      authorizeInputResponse: options.authorizeInputResponse,
    }),
  });
  return { store, harness };
}

describe('headless agent harness native structured user input (respond-input / waiting-input)', () => {
  test('defineAgentTool needsInput pauses in waiting-input, delivers verified userInput to execute, and continues the turn cleanly', async () => {
    const receivedInputs: Array<{
      readonly topic: string;
      readonly userInput: AgentInputAnswer;
    }> = [];
    const askUser = defineAgentTool({
      description: 'Ask structured clarifying questions',
      input: z.object({ topic: z.string() }),
      output: z.object({
        chosenEnv: z.string(),
        regions: z.array(z.string()),
        note: z.string(),
      }),
      needsInput: ({ topic }) => ({
        prompt: `Configure ${topic}`,
        questions: [
          {
            id: 'env',
            prompt: 'Target environment',
            options: [
              { id: 'staging', label: 'Staging' },
              { id: 'prod', label: 'Production' },
            ],
          },
          {
            id: 'regions',
            prompt: 'Regions',
            multiSelect: true,
            options: [
              { id: 'eu', label: 'EU' },
              { id: 'us', label: 'US' },
              { id: 'ap', label: 'AP' },
            ],
          },
          {
            id: 'note',
            prompt: 'Release note',
            allowFreeText: true,
          },
        ],
      }),
      execute: ({ topic }, call) => {
        if (!call.userInput) throw new Error('Expected verified userInput');
        receivedInputs.push({ topic, userInput: call.userInput });
        const env = call.userInput.answers?.env;
        const regions = call.userInput.answers?.regions;
        const note = call.userInput.answers?.note;
        return {
          chosenEnv: typeof env === 'string' ? env : '',
          regions: Array.isArray(regions) ? regions : [],
          note: typeof note === 'string' ? note : '',
        };
      },
    });

    const driver = createScriptedModelDriver({
      steps: [
        toolCallTurn({ id: 'call-1', name: 'ask_user', input: { topic: 'deploy' } }),
        textTurn('Deployed to staging in eu and us.'),
      ],
    });
    const { harness } = makeHarness({
      driver,
      tools: () => ({ ask_user: askUser }),
      terminalAcceptance: 'require-output',
      loop: { toolApprovalSecret: 'fallback-hmac-secret' },
    });

    try {
      const initial = await harness.submit({
        conversationId: 'conv-input',
        idempotencyKey: 'turn-1',
        context: { owner: 'alice' },
        parts: [{ type: 'text', text: 'Deploy the service' }],
        metadata: {},
      }).result;
      expect(initial.run.terminalReason).toBe('provider_stop');
      expect(receivedInputs).toHaveLength(0);
      expect(driver.requests).toHaveLength(1);

      const pending = await harness.pendingInputs('conv-input');
      expect(pending).toHaveLength(1);
      const [item] = pending;
      if (!item) throw new Error('Expected pending input');
      expect(item.callId).toBe('call-1');
      expect(item.toolName).toBe('ask_user');
      expect(item.input).toEqual({ topic: 'deploy' });
      expect(item.prompt).toBe('Configure deploy');
      expect(item.questions).toHaveLength(3);
      expect(item.signature).toBeDefined();

      // Browser projection derives waiting-input from the durable snapshot while keeping pendingInputs absent on AgentConversationView.
      const snapshot = await harness.snapshot('conv-input');
      const view = reduceAgentControlSnapshot(createAgentControlView(), snapshot);
      const conv = view.conversations['conv-input'];
      expect(conv?.pendingInputs).toBeUndefined();
      expect(deriveAgentPendingInputs(conv)).toHaveLength(1);
      expect(deriveAgentConversationActivity(conv)).toBe('waiting-input');
      expect(deriveAgentConversationState(conv)).toBe('waiting-input');

      // No approval request was created (no approval.reason workaround).
      expect(await harness.pendingApprovals('conv-input')).toEqual([]);

      const resumed = await (
        await harness.respondToInput({
          conversationId: 'conv-input',
          inputId: item.inputId,
          answer: {
            answers: {
              env: 'staging',
              regions: ['eu', 'us'],
              note: 'Canary rollout',
            },
          },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(resumed.run.terminalReason).toBe('success');
      expect(receivedInputs).toEqual([
        {
          topic: 'deploy',
          userInput: {
            answers: {
              env: 'staging',
              regions: ['eu', 'us'],
              note: 'Canary rollout',
            },
          },
        },
      ]);
      expect(await harness.pendingInputs('conv-input')).toEqual([]);

      // Both native provider history prep and AI SDK conversion strip tool-input-* parts before wire send.
      expect(driver.requests).toHaveLength(2);
      const secondMessages = driver.requests[1]?.messages ?? [];
      const nativeWireJson = JSON.stringify(normalizeProviderHistory(secondMessages));
      const aiSdkWireJson = JSON.stringify(toAiSdkModelMessages(secondMessages));
      expect(nativeWireJson).not.toContain('tool-input-request');
      expect(nativeWireJson).not.toContain('tool-input-response');
      expect(nativeWireJson).toContain('Canary rollout');
      expect(aiSdkWireJson).not.toContain('tool-input-request');
      expect(aiSdkWireJson).not.toContain('tool-input-response');
      expect(aiSdkWireJson).toContain('Canary rollout');

      const finalSnapshot = await harness.snapshot('conv-input');
      inspectAgentRun(finalSnapshot, resumed.run.id).completed();
      inspectAgentRun(finalSnapshot, resumed.run.id).toolSucceeded('ask_user');
      const finalView = reduceAgentControlSnapshot(
        createAgentControlView(),
        finalSnapshot,
      );
      expect(deriveAgentConversationActivity(finalView.conversations['conv-input'])).toBe(
        'idle',
      );
    } finally {
      await harness.close();
    }
  });

  test('cancelled user input skips tool.execute, persists cancellation reason across replay, and lets the turn continue', async () => {
    let executed = 0;
    const askUser = defineAgentTool({
      description: 'Ask before running',
      input: z.object({ action: z.string() }),
      needsInput: ({ action }) => ({ prompt: `Provide details for ${action}` }),
      execute: () => {
        executed += 1;
        return { ran: true };
      },
    });
    const driver = createScriptedModelDriver({
      steps: [
        toolCallTurn({
          id: 'call-cancel',
          name: 'ask_user',
          input: { action: 'migrate' },
        }),
        textTurn('Understood, skipped migration.'),
      ],
    });
    const { harness } = makeHarness({
      driver,
      tools: () => ({ ask_user: askUser }),
      loop: { toolInputSecret: 'cancel-secret' },
    });

    try {
      await harness.submit({
        conversationId: 'conv-cancel',
        idempotencyKey: 'turn-1',
        context: { owner: 'alice' },
        parts: [{ type: 'text', text: 'Run migration' }],
        metadata: {},
      }).result;

      const [pending] = await harness.pendingInputs('conv-cancel');
      if (!pending) throw new Error('Expected pending input');
      const resumed = await (
        await harness.respondToInput({
          conversationId: 'conv-cancel',
          inputId: pending.inputId,
          answer: { cancelled: true, text: 'Not now, wait for Friday' },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;

      expect(resumed.run.terminalReason).toBe('success');
      expect(executed).toBe(0);
      expect(await harness.pendingInputs('conv-cancel')).toEqual([]);

      const snapshot = await harness.snapshot('conv-cancel');
      const toolResult = snapshot.messages
        .flatMap((m) => m.parts)
        .find((p) => p.type === 'tool-result' && p.callId === 'call-cancel');
      expect(toolResult).toMatchObject({
        type: 'tool-result',
        callId: 'call-cancel',
        outcome: 'error',
        output: { message: 'Not now, wait for Friday' },
      });

      // The cancellation reason reaches the model in step 2.
      expect(JSON.stringify(driver.requests[1]?.messages ?? [])).toContain(
        'Not now, wait for Friday',
      );
      inspectAgentRun(snapshot, resumed.run.id).completed();
    } finally {
      await harness.close();
    }
  });

  test('combined needsApproval + needsInput on one tool resolves cross-message tool-call cleanly', async () => {
    const log: string[] = [];
    const gatedAsk = defineAgentTool({
      description: 'Approval-gated interactive action',
      input: z.object({ target: z.string() }),
      needsApproval: true,
      needsInput: ({ target }) => ({ prompt: `Confirm label for ${target}` }),
      execute: ({ target }, call) => {
        log.push(`exec:${target}:${call.userInput?.text ?? ''}`);
        return { ok: true };
      },
    });
    const driver = createScriptedModelDriver({
      steps: [
        toolCallTurn({
          id: 'call-combo',
          name: 'gated_ask',
          input: { target: 'db-main' },
        }),
        textTurn('Completed gated action.'),
      ],
    });
    const { harness } = makeHarness({
      driver,
      tools: () => ({ gated_ask: gatedAsk }),
      terminalAcceptance: 'require-output',
      loop: { toolApprovalSecret: 'combo-secret' },
    });

    try {
      await harness.submit({
        conversationId: 'conv-combo',
        idempotencyKey: 'turn-1',
        context: { owner: 'alice' },
        parts: [{ type: 'text', text: 'Run gated action' }],
        metadata: {},
      }).result;

      const [approval] = await harness.pendingApprovals('conv-combo');
      if (!approval) throw new Error('Expected pending approval');
      expect(await harness.pendingInputs('conv-combo')).toEqual([]);

      const afterApproval = await (
        await harness.respondToApproval({
          conversationId: 'conv-combo',
          approvalId: approval.approvalId,
          approved: true,
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(afterApproval.run.terminalReason).toBe('provider_stop');
      expect(log).toEqual([]);
      expect(driver.requests).toHaveLength(1);

      const pendingInputs = await harness.pendingInputs('conv-combo');
      expect(pendingInputs).toHaveLength(1);
      const [inputReq] = pendingInputs;
      if (!inputReq) throw new Error('Expected pending input after approval');
      expect(inputReq.callId).toBe('call-combo');
      expect(inputReq.toolName).toBe('gated_ask');
      expect(inputReq.input).toEqual({ target: 'db-main' });

      const snapMid = await harness.snapshot('conv-combo');
      const midView = reduceAgentControlSnapshot(createAgentControlView(), snapMid);
      expect(deriveAgentPendingInputs(midView.conversations['conv-combo'])).toEqual([
        {
          inputId: inputReq.inputId,
          runId: inputReq.runId,
          callId: 'call-combo',
          toolName: 'gated_ask',
          prompt: 'Confirm label for db-main',
          requestedAt: inputReq.requestedAt,
          signature: inputReq.signature,
        },
      ]);
      expect(deriveAgentConversationActivity(midView.conversations['conv-combo'])).toBe(
        'waiting-input',
      );

      const afterInput = await (
        await harness.respondToInput({
          conversationId: 'conv-combo',
          inputId: inputReq.inputId,
          answer: { text: 'blue-green' },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(afterInput.run.terminalReason).toBe('success');
      expect(log).toEqual(['exec:db-main:blue-green']);
      expect(driver.requests).toHaveLength(2);

      // Native provider normalization and AI SDK conversion must not emit spurious orphan errors,
      // duplicate tool-results, or empty assistant messages for the intermediate tool-input-request.
      const comboStepMessages = driver.requests[1]?.messages ?? [];
      const comboNative = normalizeProviderHistory(comboStepMessages);
      const comboNativeJson = JSON.stringify(comboNative);
      expect(comboNativeJson).not.toContain('tool-input-request');
      expect(comboNativeJson).not.toContain('tool-input-response');
      expect(comboNativeJson).not.toContain('Tool result missing');
      const comboResults = comboNative.flatMap((m) =>
        m.role === 'tool'
          ? m.content.filter(
              (p) => p.type === 'tool-result' && p.toolCallId === 'call-combo',
            )
          : [],
      );
      expect(comboResults).toHaveLength(1);
      expect(comboResults[0]).toMatchObject({
        type: 'tool-result',
        toolCallId: 'call-combo',
        output: { type: 'json', value: { ok: true } },
      });

      const comboAiSdk = toAiSdkModelMessages(comboStepMessages);
      expect(
        comboAiSdk.some(
          (m) =>
            m.role === 'assistant' && Array.isArray(m.content) && m.content.length === 0,
        ),
      ).toBe(false);
    } finally {
      await harness.close();
    }
  });

  test('automatic approval + needsInput and same-entity stepBarriers inside executeApprovalContinuations preserve ordering and wire cleanliness', async () => {
    // 1. Automatic approval ('approved') + needsInput produces zero orphan errors on normalizeProviderHistory.
    const autoLog: string[] = [];
    const autoAsk = defineAgentTool({
      description: 'Auto-approved interactive tool',
      input: z.object({ id: z.string() }),
      needsInput: ({ id }) => ({ prompt: `Confirm ${id}` }),
      execute: ({ id }, call) => {
        autoLog.push(`${id}:${call.userInput?.text ?? ''}`);
        return { confirmed: id };
      },
    });
    const autoDriver = createScriptedModelDriver({
      steps: [
        toolCallTurn({ id: 'call-auto', name: 'auto_ask', input: { id: 'item-7' } }),
        textTurn('Auto confirmed.'),
      ],
    });
    const auto = makeHarness({
      driver: autoDriver,
      tools: () => ({ auto_ask: autoAsk }),
      loop: { toolApproval: { auto_ask: 'approved' } },
    });
    try {
      await auto.harness.submit({
        conversationId: 'conv-auto-input',
        idempotencyKey: 'turn-1',
        context: { owner: 'alice' },
        parts: [{ type: 'text', text: 'Go' }],
        metadata: {},
      }).result;
      const [pending] = await auto.harness.pendingInputs('conv-auto-input');
      if (!pending) throw new Error('Expected pending input after automatic approval');
      await (
        await auto.harness.respondToInput({
          conversationId: 'conv-auto-input',
          inputId: pending.inputId,
          answer: { text: 'yes' },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(autoLog).toEqual(['item-7:yes']);
      const normalized = normalizeProviderHistory(autoDriver.requests[1]?.messages ?? []);
      expect(JSON.stringify(normalized)).not.toContain('Tool result missing');
      const autoResults = normalized.flatMap((m) =>
        m.role === 'tool'
          ? m.content.filter(
              (p) => p.type === 'tool-result' && p.toolCallId === 'call-auto',
            )
          : [],
      );
      expect(autoResults).toHaveLength(1);
    } finally {
      await auto.harness.close();
    }

    // 2. Two approved calls touching the same entity under onPredecessorFailure: 'refuse':
    // when call #1 pauses for needsInput during executeApprovalContinuations, call #2 must NOT execute out of order.
    const barrierLog: string[] = [];
    const firstStep = defineAgentTool({
      description: 'First mutation requiring approval then input',
      input: z.object({ entity: z.string() }),
      needsApproval: true,
      needsInput: ({ entity }) => ({ prompt: `Label for ${entity}` }),
      execute: ({ entity }, call) => {
        barrierLog.push(`first:${entity}:${call.userInput?.text ?? ''}`);
        return { step: 1 };
      },
    });
    const secondStep = defineAgentTool({
      description: 'Dependent second mutation on same entity',
      input: z.object({ entity: z.string() }),
      needsApproval: true,
      execute: ({ entity }) => {
        barrierLog.push(`second:${entity}`);
        return { step: 2 };
      },
    });
    const barrierDriver = createScriptedModelDriver({
      steps: [
        toolCallTurn(
          { id: 'b-1', name: 'first_step', input: { entity: 'doc-1' } },
          { id: 'b-2', name: 'second_step', input: { entity: 'doc-1' } },
        ),
        textTurn('Barrier flow done.'),
      ],
    });
    const barrier = makeHarness({
      driver: barrierDriver,
      tools: () => ({ first_step: firstStep, second_step: secondStep }),
      loop: {
        stepBarriers: {
          onPredecessorFailure: 'refuse',
          toolDependencies: ({ input }) => {
            const entity =
              typeof input === 'object' && input !== null && 'entity' in input
                ? String(Reflect.get(input, 'entity'))
                : '';
            return { writes: [entity] };
          },
        },
      },
    });
    try {
      await barrier.harness.submit({
        conversationId: 'conv-barrier',
        idempotencyKey: 'turn-1',
        context: { owner: 'alice' },
        parts: [{ type: 'text', text: 'Mutate in order' }],
        metadata: {},
      }).result;
      const approvals = await barrier.harness.pendingApprovals('conv-barrier');
      expect(approvals).toHaveLength(2);
      const [a1, a2] = approvals;
      if (!a1 || !a2) throw new Error('Expected two approvals');

      // Submit both approvals together on one role: 'tool' message so executeApprovalContinuations processes both in sequence.
      await barrier.harness.submit({
        conversationId: 'conv-barrier',
        idempotencyKey: 'approve-both',
        context: { owner: 'alice' },
        role: 'tool',
        metadata: {},
        parts: [
          { type: 'tool-approval-response', approvalId: a1.approvalId, approved: true },
          { type: 'tool-approval-response', approvalId: a2.approvalId, approved: true },
        ],
      }).result;

      // first_step paused for needsInput, so second_step MUST be refused rather than executing out of order!
      expect(barrierLog).toEqual([]);
      const [pending] = await barrier.harness.pendingInputs('conv-barrier');
      if (!pending) throw new Error('Expected first_step to be awaiting user input');
      const snapMid = await barrier.harness.snapshot('conv-barrier');
      const secondResult = snapMid.messages
        .flatMap((m) => m.parts)
        .find((p) => p.type === 'tool-result' && p.callId === 'b-2');
      expect(secondResult).toMatchObject({
        type: 'tool-result',
        callId: 'b-2',
        outcome: 'error',
      });

      // Answering first_step completes first_step cleanly.
      const finalRes = await (
        await barrier.harness.respondToInput({
          conversationId: 'conv-barrier',
          inputId: pending.inputId,
          answer: { text: 'v2' },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(finalRes.run.terminalReason).toBe('success');
      expect(barrierLog).toEqual(['first:doc-1:v2']);
    } finally {
      await barrier.harness.close();
    }
  });

  test('two parallel needsInput calls pause without invoking model or failing acceptTerminal until both are answered', async () => {
    const results: string[] = [];
    const ask = defineAgentTool({
      description: 'Ask for value',
      input: z.object({ slot: z.string() }),
      needsInput: ({ slot }) => ({ prompt: `Value for ${slot}` }),
      execute: ({ slot }, call) => {
        const value = `${slot}=${call.userInput?.text ?? ''}`;
        results.push(value);
        return { value };
      },
    });
    const driver = createScriptedModelDriver({
      steps: [
        toolCallTurn(
          { id: 'call-a', name: 'ask', input: { slot: 'alpha' } },
          { id: 'call-b', name: 'ask', input: { slot: 'beta' } },
        ),
        textTurn('Both alpha and beta collected.'),
      ],
    });
    const { harness } = makeHarness({
      driver,
      tools: () => ({ ask }),
      terminalAcceptance: 'require-output',
      loop: { toolInputSecret: 'parallel-secret' },
    });

    try {
      await harness.submit({
        conversationId: 'conv-parallel',
        idempotencyKey: 'turn-1',
        context: { owner: 'alice' },
        parts: [{ type: 'text', text: 'Ask both' }],
        metadata: {},
      }).result;

      const pending = await harness.pendingInputs('conv-parallel');
      expect(pending).toHaveLength(2);
      const [first, second] = pending;
      if (!first || !second) throw new Error('Expected two pending inputs');

      // Answering only #1 runs #1 and pauses cleanly without calling the model or failing require-output.
      const afterFirst = await (
        await harness.respondToInput({
          conversationId: 'conv-parallel',
          inputId: first.inputId,
          answer: { text: 'one' },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(afterFirst.run.terminalReason).toBe('provider_stop');
      expect(results).toEqual(['alpha=one']);
      expect(driver.requests).toHaveLength(1);
      expect(
        (await harness.pendingInputs('conv-parallel')).map((p) => p.inputId),
      ).toEqual([second.inputId]);

      // Answering #2 executes #2 and then invokes the model with BOTH results and zero orphan errors.
      const afterSecond = await (
        await harness.respondToInput({
          conversationId: 'conv-parallel',
          inputId: second.inputId,
          answer: { text: 'two' },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(afterSecond.run.terminalReason).toBe('success');
      expect(results).toEqual(['alpha=one', 'beta=two']);
      expect(driver.requests).toHaveLength(2);
      const normalizedParallel = normalizeProviderHistory(
        driver.requests[1]?.messages ?? [],
      );
      const secondMessages = JSON.stringify(normalizedParallel);
      expect(secondMessages).toContain('alpha=one');
      expect(secondMessages).toContain('beta=two');
      expect(secondMessages).not.toContain('Tool result missing');
      const parallelResults = normalizedParallel.flatMap((m) =>
        m.role === 'tool' ? m.content.filter((p) => p.type === 'tool-result') : [],
      );
      expect(parallelResults.map((p) => p.toolCallId).sort()).toEqual([
        'call-a',
        'call-b',
      ]);
    } finally {
      await harness.close();
    }
  });

  test('inputPolicy inject/supersede and coalescePending never swallow or coalesce role: tool respondToInput', async () => {
    for (const inputPolicy of ['inject', 'supersede'] as const) {
      const seen: string[] = [];
      let releaseFirst!: () => void;
      const firstRunning = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstStarted!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        firstStarted = resolve;
      });
      const ask = defineAgentTool({
        description: 'Ask',
        input: z.object({ slot: z.string() }),
        needsInput: ({ slot }) => ({ prompt: `Enter ${slot}` }),
        execute: async ({ slot }, call) => {
          if (slot === 'one') {
            firstStarted();
            await firstRunning;
          }
          seen.push(`${slot}:${call.userInput?.text ?? ''}`);
          return { ok: true };
        },
      });
      const driver = createScriptedModelDriver({
        steps: [
          toolCallTurn(
            { id: 'c1', name: 'ask', input: { slot: 'one' } },
            { id: 'c2', name: 'ask', input: { slot: 'two' } },
          ),
          textTurn(`done-${inputPolicy}`),
        ],
      });
      const { harness } = makeHarness({
        driver,
        tools: () => ({ ask }),
        runs: {
          inputPolicy,
          coalescePending: true,
        },
      });
      try {
        await harness.submit({
          conversationId: `conv-${inputPolicy}`,
          idempotencyKey: 'turn-1',
          context: { owner: 'alice' },
          parts: [{ type: 'text', text: 'Go' }],
          metadata: {},
        }).result;
        const [p1, p2] = await harness.pendingInputs(`conv-${inputPolicy}`);
        if (!p1 || !p2) throw new Error('Expected two pending inputs');

        const t1 = await harness.respondToInput({
          conversationId: `conv-${inputPolicy}`,
          inputId: p1.inputId,
          answer: { text: 'first' },
          context: { owner: 'alice' },
          metadata: {},
        });
        await startedPromise;
        // Submit second tool-input-response while first run is active under inject/supersede + coalescePending.
        const t2 = await harness.respondToInput({
          conversationId: `conv-${inputPolicy}`,
          inputId: p2.inputId,
          answer: { text: 'second' },
          context: { owner: 'alice' },
          metadata: {},
        });
        releaseFirst();
        const r1 = await t1.result;
        const r2 = await t2.result;
        expect(r1.run.terminalReason).toBe('provider_stop');
        expect(r2.run.terminalReason).toBe('success');
        expect(seen).toEqual(['one:first', 'two:second']);
      } finally {
        await harness.close();
      }
    }
  });

  test('bindAgentHarnessRealtime + createAgentController complete respond-input end-to-end with waiting-input transitions', async () => {
    const received: AgentInputAnswer[] = [];
    const askUser = defineAgentTool({
      description: 'Ask via realtime',
      input: z.object({}),
      needsInput: () => ({
        prompt: 'Pick mode',
        questions: [
          {
            id: 'mode',
            prompt: 'Execution mode',
            options: [
              { id: 'fast', label: 'Fast' },
              { id: 'safe', label: 'Safe' },
            ],
          },
        ],
      }),
      execute: (_input, call) => {
        if (call.userInput) received.push(call.userInput);
        return { mode: call.userInput?.answers?.mode ?? 'none' };
      },
    });
    const driver = createScriptedModelDriver({
      steps: [
        toolCallTurn({ id: 'call-rt', name: 'ask_user', input: {} }),
        textTurn('Safe mode applied.'),
      ],
    });
    const { harness } = makeHarness({
      driver,
      tools: () => ({ ask_user: askUser }),
      loop: { toolInputSecret: 'realtime-secret' },
    });
    const socket = await createSocketIOServer({});
    const binding = bindAgentHarnessRealtime(harness, socket, {
      authorize: () => ({ context: { owner: 'alice' } }),
    });
    const server = createServer({ port: 0, socket });
    const transport = createSocketIOClient({
      url: `http://localhost:${server.port}`,
      transports: ['websocket'],
    });
    const controller = createAgentController({
      transport,
      conversationId: 'rt-input',
      access: 'control',
    });

    try {
      transport.connect();
      await eventually(() => controller.getSnapshot().status === 'ready');
      await controller.request({
        operation: 'submit',
        idempotencyKey: 'rt-turn-1',
        parts: [{ type: 'text', text: 'Configure' }],
      });
      await eventually(
        () =>
          deriveAgentConversationActivity(
            controller.getSnapshot().view.conversations['rt-input'],
          ) === 'waiting-input',
      );
      const pending = deriveAgentPendingInputs(
        controller.getSnapshot().view.conversations['rt-input'],
      );
      expect(pending).toHaveLength(1);
      const [inputReq] = pending;
      if (!inputReq) throw new Error('Missing derived pending input');

      const ack = await controller.respondInput({
        inputId: inputReq.inputId,
        answer: { answers: { mode: 'safe' } },
      });
      expect(ack.outcome).toBe('ok');
      if (ack.outcome !== 'ok' || !ack.runId) throw new Error('Expected runId');
      const runId = ack.runId;

      await eventually(
        () =>
          controller
            .getSnapshot()
            .view.conversations['rt-input']?.snapshot?.runs.some(
              (r) => r.id === runId && r.terminalReason === 'success',
            ) ?? false,
      );
      expect(received).toEqual([{ answers: { mode: 'safe' } }]);
      expect(
        deriveAgentConversationActivity(
          controller.getSnapshot().view.conversations['rt-input'],
        ),
      ).toBe('idle');
    } finally {
      transport.disconnect();
      await controller.close();
      binding.close();
      await harness.close();
      await server.shutdown({ gracePeriodMs: 0 });
    }
  }, 15_000);

  test('authorizeInputResponse runs before prompt validation (I12), audits input/response-rejected, and keeps request pending', async () => {
    const authCalls: string[] = [];
    const askUser = defineAgentTool({
      description: 'Ask owner',
      input: z.object({}),
      needsInput: () => ({
        prompt: 'Choose option',
        questions: [
          {
            id: 'q1',
            prompt: 'Select',
            options: [{ id: 'yes', label: 'Yes' }],
          },
        ],
      }),
      execute: (_input, call) => ({ chosen: call.userInput?.answers?.q1 ?? '' }),
    });
    const driver = createScriptedModelDriver({
      steps: [
        toolCallTurn({ id: 'call-auth', name: 'ask_user', input: {} }),
        textTurn('Authorized answer recorded.'),
      ],
    });
    const publishedEvents: unknown[] = [];
    const subscribedEvents: unknown[] = [];
    const { store, harness } = makeHarness({
      driver,
      tools: () => ({ ask_user: askUser }),
      blockingPresentation: 'parent',
      publish: (event) => {
        publishedEvents.push(event);
      },
      authorizeInputResponse: ({ responder }) => {
        const parsed = ContextSchema.safeParse(responder);
        authCalls.push(parsed.success ? parsed.data.owner : 'unknown');
        return parsed.success && parsed.data.owner === 'alice'
          ? { status: 'allowed' }
          : { status: 'rejected', reason: 'responder is not conversation owner' };
      },
    });
    const unsubscribe = harness.subscribe((event) => {
      subscribedEvents.push(event);
    });

    try {
      await harness.submit({
        conversationId: 'conv-auth',
        idempotencyKey: 'turn-1',
        context: { owner: 'alice' },
        parts: [{ type: 'text', text: 'Ask' }],
        metadata: {},
      }).result;

      // blockingPresentation: 'parent' hides tool-input-request from published/subscribed events AND harness.snapshot(), while pendingInputs still exposes it.
      expect(JSON.stringify(publishedEvents)).not.toContain('tool-input-request');
      expect(JSON.stringify(subscribedEvents)).not.toContain('tool-input-request');
      const presentedSnap = await harness.snapshot('conv-auth');
      expect(
        presentedSnap.messages.some((m) =>
          m.parts.some((p) => p.type === 'tool-input-request'),
        ),
      ).toBe(false);

      const [pending] = await harness.pendingInputs('conv-auth');
      if (!pending) throw new Error('Expected pending input');

      // Unauthorized responder submits an answer that ALSO violates q1's options — I12 requires
      // authorizeInputResponse to reject BEFORE prompt-question validation runs.
      await expect(
        harness.respondToInput({
          conversationId: 'conv-auth',
          inputId: pending.inputId,
          answer: { answers: { q1: 'not-an-option' } },
          context: { owner: 'mallory' },
          metadata: {},
        }),
      ).rejects.toThrow(AgentHarnessInputRejectedError);
      expect(authCalls).toEqual(['mallory']);

      const events = await store.readEvents({ conversationId: 'conv-auth', limit: 50 });
      const rejectedEvent = events.items.find(
        (e) => e.kind === 'input/response-rejected',
      );
      expect(rejectedEvent?.payload).toMatchObject({
        inputId: pending.inputId,
        callId: 'call-auth',
        toolName: 'ask_user',
        reason: 'responder is not conversation owner',
      });

      // Request remains pending and the authorized owner can still answer it.
      expect(await harness.pendingInputs('conv-auth')).toHaveLength(1);
      const ok = await (
        await harness.respondToInput({
          conversationId: 'conv-auth',
          inputId: pending.inputId,
          answer: { answers: { q1: 'yes' } },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(ok.run.terminalReason).toBe('success');
      expect(authCalls).toEqual(['mallory', 'alice']);
    } finally {
      unsubscribe();
      await harness.close();
    }
  });

  test('HMAC tamper detection refuses modified prompt, questions, or toolInput even when cancelled is true, and validates toolInputSecret eagerly', async () => {
    expect(() =>
      makeHarness({
        driver: createScriptedModelDriver({ steps: [] }),
        tools: () => ({}),
        loop: { toolInputSecret: '' },
      }),
    ).toThrow(TypeError);
    expect(() =>
      makeHarness({
        driver: createScriptedModelDriver({ steps: [] }),
        tools: () => ({}),
        loop: { toolInputSecret: new Uint8Array(0) },
      }),
    ).toThrow(TypeError);

    for (const tamperKind of [
      'prompt',
      'questions',
      'toolInput',
      'cancelled-tamper',
    ] as const) {
      const ask = defineAgentTool({
        description: 'Signed ask',
        input: z.object({ resource: z.string() }),
        needsInput: ({ resource }) => ({
          prompt: `Approve ${resource}`,
          questions: [
            {
              id: 'confirm',
              prompt: 'Proceed?',
              options: [{ id: 'ok', label: 'OK' }],
            },
          ],
        }),
        execute: () => ({ ok: true }),
      });
      const driver = createScriptedModelDriver({
        steps: [
          toolCallTurn({ id: 'call-hmac', name: 'ask', input: { resource: 'staging' } }),
        ],
      });
      const { store, harness } = makeHarness({
        driver,
        tools: () => ({ ask }),
        loop: {
          toolApprovalSecret: 'approval-secret-ignored',
          toolInputSecret: 'dedicated-input-secret',
        },
      });
      try {
        await harness.submit({
          conversationId: `conv-${tamperKind}`,
          idempotencyKey: 'turn-1',
          context: { owner: 'alice' },
          parts: [{ type: 'text', text: 'Ask' }],
          metadata: {},
        }).result;
        const [pending] = await harness.pendingInputs(`conv-${tamperKind}`);
        if (!pending) throw new Error('Expected pending input');

        // Tamper the persisted archive bytes and import into a fresh store so acquireRun reads the tampered snapshot.
        const exported = await store.exportConversation(`conv-${tamperKind}`);
        const archive = decodeAgentConversationArchive(exported);
        const tamperPart = (part: unknown): unknown => {
          if (!part || typeof part !== 'object' || !('type' in part)) return part;
          if (
            part.type === 'tool-input-request' &&
            (tamperKind === 'prompt' || tamperKind === 'cancelled-tamper')
          ) {
            return { ...part, prompt: 'TAMPERED PROMPT' };
          }
          if (part.type === 'tool-input-request' && tamperKind === 'questions') {
            return {
              ...part,
              questions: [
                {
                  id: 'confirm',
                  prompt: 'TAMPERED?',
                  options: [{ id: 'ok', label: 'OK' }],
                },
              ],
            };
          }
          if (part.type === 'tool-call' && tamperKind === 'toolInput') {
            return { ...part, input: { resource: 'PRODUCTION' } };
          }
          return part;
        };
        const tamperMessages = (messages: readonly unknown[]): unknown[] =>
          messages.map((msg) => {
            if (
              !msg ||
              typeof msg !== 'object' ||
              !('parts' in msg) ||
              !Array.isArray(msg.parts)
            ) {
              return msg;
            }
            return { ...msg, parts: msg.parts.map(tamperPart) };
          });
        const tamperedArchive = {
          ...archive,
          projections: archive.projections.map((entry) => {
            if (
              !entry ||
              typeof entry !== 'object' ||
              !('snapshot' in entry) ||
              !entry.snapshot ||
              typeof entry.snapshot !== 'object' ||
              !('messages' in entry.snapshot) ||
              !Array.isArray(entry.snapshot.messages)
            ) {
              return entry;
            }
            return {
              ...entry,
              snapshot: {
                ...entry.snapshot,
                messages: tamperMessages(entry.snapshot.messages),
              },
            };
          }),
          events: archive.events.map((event) => {
            if (
              event.kind !== 'runtime/transition' ||
              !event.payload ||
              typeof event.payload !== 'object' ||
              !('type' in event.payload) ||
              event.payload.type !== 'terminal' ||
              !('input' in event.payload) ||
              !event.payload.input ||
              typeof event.payload.input !== 'object' ||
              !('assistant' in event.payload.input) ||
              !event.payload.input.assistant ||
              typeof event.payload.input.assistant !== 'object' ||
              !('parts' in event.payload.input.assistant) ||
              !Array.isArray(event.payload.input.assistant.parts)
            ) {
              return event;
            }
            return {
              ...event,
              payload: {
                ...event.payload,
                input: {
                  ...event.payload.input,
                  assistant: {
                    ...event.payload.input.assistant,
                    parts: event.payload.input.assistant.parts.map(tamperPart),
                  },
                },
              },
            };
          }),
        };
        const tamperedStore = createMemoryAgentRuntimeStore();
        await tamperedStore.importConversation(
          encodeAgentConversationArchive(
            AgentConversationArchiveSchema.parse(tamperedArchive),
          ),
        );
        const tamperedSnapJson = JSON.stringify(
          await tamperedStore.loadSnapshot(`conv-${tamperKind}`),
        );
        expect(tamperedSnapJson).toContain(
          tamperKind === 'toolInput'
            ? 'PRODUCTION'
            : tamperKind === 'questions'
              ? 'TAMPERED?'
              : 'TAMPERED PROMPT',
        );
        let observedCause: unknown;
        const innerObserve = createAgentObservability({ write: () => undefined });
        const observe = {
          ...innerObserve,
          emit: (event: Parameters<typeof innerObserve.emit>[0]) => {
            if (event.type === 'run-terminal') observedCause = event.internalCause;
            innerObserve.emit(event);
          },
        };
        const verifier = makeHarness({
          store: tamperedStore,
          driver: createScriptedModelDriver({ steps: [textTurn('never reached')] }),
          tools: () => ({ ask }),
          loop: { toolInputSecret: 'dedicated-input-secret' },
          observe,
        });
        try {
          const answer: AgentInputAnswer =
            tamperKind === 'cancelled-tamper'
              ? { cancelled: true, text: 'cancel' }
              : { answers: { confirm: 'ok' } };
          const outcome = await (
            await verifier.harness.respondToInput({
              conversationId: `conv-${tamperKind}`,
              inputId: pending.inputId,
              answer,
              context: { owner: 'alice' },
              metadata: {},
            })
          ).result;
          await observe.close();
          expect(outcome.run.state).toBe('failed');
          expect(outcome.run.terminalReason).toBe('runtime_failure');
          expect(observedCause).toBeInstanceOf(AgentToolInputError);
          expect(
            observedCause instanceof AgentToolInputError
              ? observedCause.reason
              : undefined,
          ).toBe('invalid-signature');
        } finally {
          await verifier.harness.close();
        }
      } finally {
        await harness.close();
      }
    }
  });

  test('negative controls reject unknown/stale/answered inputId, conflicting duplicate, invalid prompts/answers without echoing raw answer values', async () => {
    const ask = defineAgentTool({
      description: 'Strict structured ask',
      input: z.object({
        mode: z.enum(['normal', 'secret', 'empty-options', 'dup-question']),
      }),
      needsInput: ({ mode }): AgentToolInputPrompt => {
        if (mode === 'secret') {
          return {
            prompt: 'Enter token',
            questions: [{ id: 'tok', prompt: 'Token', secret: true }],
          };
        }
        if (mode === 'empty-options') {
          return {
            prompt: 'Pick',
            questions: [{ id: 'q', prompt: 'Empty', options: [] }],
          };
        }
        if (mode === 'dup-question') {
          return {
            prompt: 'Dup',
            questions: [
              { id: 'dup', prompt: 'One' },
              { id: 'dup', prompt: 'Two' },
            ],
          };
        }
        return {
          prompt: 'Answer both',
          questions: [
            {
              id: 'env',
              prompt: 'Env',
              options: [
                { id: 'dev', label: 'Dev' },
                { id: 'prod', label: 'Prod' },
              ],
            },
            {
              id: 'tags',
              prompt: 'Tags',
              multiSelect: true,
              options: [
                { id: 'a', label: 'A' },
                { id: 'b', label: 'B' },
              ],
            },
          ],
        };
      },
      execute: () => ({ ok: true }),
    });

    // 1. Invalid prompts returned by needsInput fail closed.
    for (const badMode of ['secret', 'empty-options', 'dup-question'] as const) {
      const driver = createScriptedModelDriver({
        steps: [
          toolCallTurn({ id: `c-${badMode}`, name: 'ask', input: { mode: badMode } }),
        ],
      });
      const { harness } = makeHarness({ driver, tools: () => ({ ask }) });
      try {
        const res = await harness.submit({
          conversationId: `bad-prompt-${badMode}`,
          idempotencyKey: 'turn-1',
          context: { owner: 'alice' },
          parts: [{ type: 'text', text: 'Go' }],
          metadata: {},
        }).result;
        expect(res.run.state).toBe('failed');
        expect(res.run.terminalReason).toBe('runtime_failure');
      } finally {
        await harness.close();
      }
    }

    // 2. Invalid answers and foreign/already-answered inputIds.
    const driver = createScriptedModelDriver({
      steps: [
        toolCallTurn({ id: 'c-strict', name: 'ask', input: { mode: 'normal' } }),
        textTurn('All valid.'),
      ],
    });
    const { harness } = makeHarness({ driver, tools: () => ({ ask }) });
    const control = createAgentHarnessControlServer(harness);
    const conn = control.connect({
      id: 'neg-ctrl',
      deliver: () => undefined,
      onOverflow: () => undefined,
    });
    try {
      await harness.submit({
        conversationId: 'conv-neg',
        idempotencyKey: 'turn-1',
        context: { owner: 'alice' },
        parts: [{ type: 'text', text: 'Ask' }],
        metadata: {},
      }).result;
      const [pending] = await harness.pendingInputs('conv-neg');
      if (!pending) throw new Error('Expected pending input');

      // Foreign inputId rejected without modifying state.
      await expect(
        harness.respondToInput({
          conversationId: 'conv-neg',
          inputId: 'foreign-input-id',
          answer: { answers: { env: 'dev', tags: ['a'] } },
          context: { owner: 'alice' },
          metadata: {},
        }),
      ).rejects.toThrow('missing, stale or already answered');

      // Control server rejects foreign inputId with REQUEST_REJECTED.
      await conn.request({
        schemaVersion: 1,
        requestId: 'r-attach',
        operation: 'attach',
        conversationId: 'conv-neg',
        access: 'control',
      });
      const badControl = await conn.request({
        schemaVersion: 1,
        requestId: 'r-foreign',
        operation: 'respond-input',
        conversationId: 'conv-neg',
        inputId: 'foreign-input-id',
        answer: { text: 'hello' },
        context: { owner: 'alice' },
      });
      expect(badControl).toMatchObject({
        outcome: 'error',
        error: { code: 'REQUEST_REJECTED' },
      });

      const sensitiveToken = 'TOP_SECRET_VALUE_SHOULD_NOT_ECHO';
      const invalidAnswers: AgentInputAnswer[] = [
        {},
        { text: '   ' },
        { text: sensitiveToken },
        { answers: { env: 'dev' } },
        { answers: { env: 'dev', tags: ['a'], extra: sensitiveToken } },
        { answers: { env: sensitiveToken, tags: ['a'] } },
        { answers: { env: 'dev', tags: 'a' } },
        { answers: { env: 'dev', tags: ['a', 'a'] } },
        { answers: { env: 'dev', tags: [sensitiveToken] } },
      ];
      for (const badAnswer of invalidAnswers) {
        let caught: unknown;
        try {
          await harness.respondToInput({
            conversationId: 'conv-neg',
            inputId: pending.inputId,
            answer: badAnswer,
            context: { owner: 'alice' },
            metadata: {},
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        const msg = caught instanceof Error ? caught.message : '';
        expect(msg).not.toContain(sensitiveToken);
      }

      // Conversation state is completely undamaged; concurrent conflicting respondToInput rejects the second answer while preserving the first.
      const pendingBefore = await harness.pendingInputs('conv-neg');
      expect(pendingBefore).toHaveLength(1);
      const [firstTicket, secondTicket] = await Promise.all([
        harness.respondToInput({
          conversationId: 'conv-neg',
          inputId: pending.inputId,
          answer: { answers: { env: 'dev', tags: ['a', 'b'] } },
          context: { owner: 'alice' },
          metadata: {},
        }),
        harness.respondToInput({
          conversationId: 'conv-neg',
          inputId: pending.inputId,
          answer: { answers: { env: 'prod', tags: ['b'] } },
          context: { owner: 'alice' },
          metadata: {},
        }),
      ]);
      const admissions = await Promise.allSettled([
        firstTicket.admission,
        secondTicket.admission,
      ]);
      expect(admissions.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
      expect(admissions.filter((a) => a.status === 'rejected')).toHaveLength(1);
      const rejectedAdmission = admissions.find((a) => a.status === 'rejected');
      expect(
        rejectedAdmission?.status === 'rejected' &&
          rejectedAdmission.reason instanceof Error
          ? rejectedAdmission.reason.message
          : '',
      ).toContain('conflicts with the durable response');
      await Promise.allSettled([firstTicket.result, secondTicket.result]);

      // Already-answered inputId is rejected cleanly.
      await expect(
        harness.respondToInput({
          conversationId: 'conv-neg',
          inputId: pending.inputId,
          answer: { answers: { env: 'prod', tags: ['b'] } },
          context: { owner: 'alice' },
          metadata: {},
        }),
      ).rejects.toThrow('missing, stale or already answered');
    } finally {
      conn.close();
      control.close();
      await harness.close();
    }
  });

  test('stateless completeText refuses tool returning a prompt from needsInput before running sibling tools, and runs when needsInput returns undefined', async () => {
    let siblingRan = 0;
    const sibling = defineAgentTool({
      description: 'Sibling tool',
      input: z.object({}),
      execute: () => {
        siblingRan += 1;
        return { ok: true };
      },
    });
    const conditionalAsk = defineAgentTool({
      description: 'Conditional input tool',
      input: z.object({ ask: z.boolean() }),
      needsInput: ({ ask }) => (ask ? { prompt: 'Need info' } : undefined),
      execute: ({ ask }) => ({ asked: ask }),
    });

    const refusingDriver = createScriptedModelDriver({
      steps: [
        toolCallTurn(
          { id: 'c1', name: 'sibling', input: {} },
          { id: 'c2', name: 'conditional_ask', input: { ask: true } },
        ),
      ],
    });
    let caught: unknown;
    try {
      await completeText({
        driver: refusingDriver,
        prompt: 'Test refusal',
        tools: { sibling, conditional_ask: conditionalAsk },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentToolInputError);
    expect(caught instanceof AgentToolInputError ? caught.reason : undefined).toBe(
      'input-unsupported',
    );
    expect(siblingRan).toBe(0);

    // When needsInput returns undefined, stateless completeText executes normally.
    const allowedDriver = createScriptedModelDriver({
      steps: [
        toolCallTurn({ id: 'c3', name: 'conditional_ask', input: { ask: false } }),
        textTurn('Completed without input.'),
      ],
    });
    const ok = await completeText({
      driver: allowedDriver,
      prompt: 'Test pass-through',
      tools: { conditional_ask: conditionalAsk },
    });
    expect(ok.text).toBe('Completed without input.');
  });

  test('SQLite store and branchConversation rekey inputId, strip signature, preserve question ids like reference, and rekey input/response-rejected events', async () => {
    const sqlite = createBunSqliteAgentRuntimeStore({ filename: ':memory:' });
    const ask = defineAgentTool({
      description: 'Ask with question id named reference',
      input: z.object({}),
      needsInput: () => ({
        prompt: 'Provide reference',
        questions: [{ id: 'reference', prompt: 'Reference value', allowFreeText: true }],
      }),
      execute: (_input, call) => ({ ref: call.userInput?.answers?.reference ?? '' }),
    });
    const driver = createScriptedModelDriver({
      steps: [
        toolCallTurn({ id: 'call-br', name: 'ask', input: {} }),
        textTurn('Branched ok.'),
      ],
    });
    const { harness } = makeHarness({
      store: sqlite.store,
      driver,
      tools: () => ({ ask }),
      loop: { toolInputSecret: 'branch-secret' },
      authorizeInputResponse: ({ responder }) =>
        ContextSchema.safeParse(responder).data?.owner === 'alice'
          ? { status: 'allowed' }
          : { status: 'rejected', reason: 'not allowed' },
    });

    try {
      await harness.submit({
        conversationId: 'src-branch',
        idempotencyKey: 'turn-1',
        context: { owner: 'alice' },
        parts: [{ type: 'text', text: 'Ask' }],
        metadata: {},
      }).result;
      const [pending] = await harness.pendingInputs('src-branch');
      if (!pending) throw new Error('Expected pending input');

      // Record one input/response-rejected audit event before completing.
      await expect(
        harness.respondToInput({
          conversationId: 'src-branch',
          inputId: pending.inputId,
          answer: { answers: { reference: 'bad' } },
          context: { owner: 'eve' },
          metadata: {},
        }),
      ).rejects.toThrow(AgentHarnessInputRejectedError);

      const completed = await (
        await harness.respondToInput({
          conversationId: 'src-branch',
          inputId: pending.inputId,
          answer: { answers: { reference: 'KEEP_EXACT_REFERENCE_VALUE' } },
          context: { owner: 'alice' },
          metadata: {},
        })
      ).result;
      expect(completed.run.terminalReason).toBe('success');

      const branched = await sqlite.store.branchConversation({
        requestKey: 'branch-input-1',
        destinationConversationId: 'dst-branch',
        source: {
          kind: 'conversation',
          conversationId: 'src-branch',
          throughRunId: completed.run.id,
        },
      });
      expect(branched.outcome).toBe('created');

      const dstSnap = await sqlite.store.loadSnapshot('dst-branch');
      const reqPart = dstSnap.messages
        .flatMap((m) => m.parts)
        .find((p) => p.type === 'tool-input-request');
      const resPart = dstSnap.messages
        .flatMap((m) => m.parts)
        .find((p) => p.type === 'tool-input-response');
      expect(reqPart?.type).toBe('tool-input-request');
      expect(resPart?.type).toBe('tool-input-response');
      if (
        reqPart?.type === 'tool-input-request' &&
        resPart?.type === 'tool-input-response'
      ) {
        expect(reqPart.inputId).not.toBe(pending.inputId);
        expect(resPart.inputId).toBe(reqPart.inputId);
        expect(reqPart.signature).toBeUndefined();
        expect(resPart.answer).toEqual({
          answers: { reference: 'KEEP_EXACT_REFERENCE_VALUE' },
        });
      }

      const dstEvents = await sqlite.store.readEvents({
        conversationId: 'dst-branch',
        limit: 100,
      });
      const dstRejected = dstEvents.items.find(
        (e) =>
          e.kind === 'runtime/branch-observation' &&
          typeof e.payload === 'object' &&
          e.payload !== null &&
          Reflect.get(e.payload, 'sourceKind') === 'input/response-rejected',
      );
      expect(dstRejected).toBeDefined();
      if (reqPart?.type === 'tool-input-request') {
        expect(dstRejected?.payload).toMatchObject({
          sourceKind: 'input/response-rejected',
          payload: {
            inputId: reqPart.inputId,
            toolName: 'ask',
            reason: 'not allowed',
          },
        });
      }
    } finally {
      await harness.close();
      sqlite.close();
    }
  });

  test('re-evaluates dynamic loop.toolApproval on input resume (no TOCTOU bypass), blocks reserved user idempotency keys, and aligns orphan snapshot filtering between browser and harness', async () => {
    let denyNow = false;
    let execCalls = 0;
    const tool = defineAgentTool({
      description: 'Guarded action requiring user confirmation input',
      input: z.object({ target: z.string() }),
      output: z.object({ ok: z.boolean() }),
      needsInput: () => ({ prompt: 'Confirm target' }),
      execute: () => {
        execCalls += 1;
        return { ok: true };
      },
    });
    const driver = createScriptedModelDriver({
      steps: [
        toolCallTurn({ id: 'call-toctou', name: 'guarded', input: { target: 'prod' } }),
        textTurn('Policy denial observed.'),
      ],
    });
    const { harness } = makeHarness({
      driver,
      tools: () => ({ guarded: tool }),
      loop: {
        toolApproval: () =>
          denyNow
            ? { type: 'denied', reason: 'Revoked while awaiting input' }
            : 'approved',
      },
    });
    try {
      // Reserved idempotencyKey prefixes cannot be poisoned by user-role submissions.
      expect(() =>
        harness.submit({
          conversationId: 'conv-toctou',
          idempotencyKey: 'tool-input:forged',
          context: { owner: 'u1' },
          parts: [{ type: 'text', text: 'poison' }],
        }),
      ).toThrow(/reserved/i);
      expect(() =>
        harness.submit({
          conversationId: 'conv-toctou',
          idempotencyKey: 'tool-approval:forged',
          context: { owner: 'u1' },
          parts: [{ type: 'text', text: 'poison' }],
        }),
      ).toThrow(/reserved/i);

      await harness.submit({
        conversationId: 'conv-toctou',
        idempotencyKey: 'turn-1',
        context: { owner: 'u1' },
        parts: [{ type: 'text', text: 'run guarded' }],
      }).result;

      const pending = await harness.pendingInputs('conv-toctou');
      expect(pending).toHaveLength(1);
      const first = pending[0];
      if (!first) throw new Error('Expected pending input');

      // Flip policy to denied BEFORE the user submits the input answer.
      denyNow = true;
      const resumed = await (
        await harness.respondToInput({
          conversationId: 'conv-toctou',
          inputId: first.inputId,
          answer: { text: 'go ahead' },
          context: { owner: 'u1' },
        })
      ).result;
      expect(execCalls).toBe(0);
      expect(resumed.reason).toBe('success');
      const step2Messages = driver.requests[1]?.messages ?? [];
      const deniedPart = step2Messages
        .filter((m) => m.role === 'tool')
        .flatMap((m) => m.content)
        .find((p) => p.type === 'tool-result' && p.toolCallId === 'call-toctou');
      expect(deniedPart).toMatchObject({
        type: 'tool-result',
        toolCallId: 'call-toctou',
        output: { type: 'execution-denied', reason: 'Revoked while awaiting input' },
      });

      // Browser selector ignores orphan tool-input-request without matching tool-call/runId, matching harness.pendingInputs().
      const orphanView = reduceAgentControlSnapshot(createAgentControlView(), {
        schemaVersion: 1,
        conversationId: 'conv-orphan',
        version: 1,
        runs: [],
        messages: [
          {
            schemaVersion: 1,
            id: 'm-orphan',
            conversationId: 'conv-orphan',
            role: 'assistant',
            status: 'committed',
            createdAt: '2026-12-06T12:00:00.000Z',
            updatedAt: '2026-12-06T12:00:00.000Z',
            parts: [
              {
                type: 'tool-input-request',
                inputId: 'inp-orphan',
                callId: 'missing-call',
                prompt: 'Unbound prompt',
              },
            ],
          },
        ],
      });
      expect(deriveAgentPendingInputs(orphanView.conversations['conv-orphan'])).toEqual(
        [],
      );
      expect(
        deriveAgentConversationActivity(orphanView.conversations['conv-orphan']),
      ).toBe('idle');
    } finally {
      await harness.close();
    }
  });
});
