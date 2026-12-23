import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import { createBunSqliteAgentRuntimeStore } from '../src/agent-runtime/stores/sqlite-bun';
import {
  type AgentPromptBudget,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
  projectAgentHistory,
  structuredCompaction,
} from '../src/entrypoints/agent-runtime';
import { fromAiSdkModel } from '../src/entrypoints/agent-runtime/ai-sdk';
import { AgentControlErrorCodeSchema } from '../src/entrypoints/agent-runtime/browser';
import {
  type AgentHarnessProfileEvent,
  createAgentHarnessControlServer,
  createAgentHarnessFileResources,
  createHeadlessAgentHarness,
} from '../src/entrypoints/agent-runtime/harness';
import {
  defineAgentTool,
  defineRuntimeTool,
  mountAgentTools,
} from '../src/entrypoints/tools';
import { sqliteScratchDir } from './support/sqlite-scratch';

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

describe('published headless Agent harness', () => {
  test('control connections isolate observer/controller leases and detach without closing the harness', async () => {
    const model = new MockLanguageModelV4({
      doStream: [textStream('controlled'), textStream('rival'), textStream('direct')],
    });
    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'fixture',
            modelId: 'control',
            contextWindow: 8_000,
            capabilities: [],
          },
          driver: fromAiSdkModel(model),
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      tools: () => ({}),
    });
    const originalSnapshot = harness.snapshot.bind(harness);
    let failNextSnapshot = true;
    const controlledHarness = new Proxy(harness, {
      get(target, property, receiver) {
        if (property !== 'snapshot') return Reflect.get(target, property, receiver);
        return async (conversationId: string) => {
          if (failNextSnapshot) {
            failNextSnapshot = false;
            throw new Error('snapshot unavailable');
          }
          return originalSnapshot(conversationId);
        };
      },
    });
    const server = createAgentHarnessControlServer(controlledHarness);
    const events: string[] = [];
    const terminal = Promise.withResolvers<void>();
    const controller = server.connect({
      id: 'controller',
      deliver: (delivery) => {
        events.push(delivery.type);
        if (delivery.type === 'event' && delivery.event.type === 'terminal')
          terminal.resolve();
      },
      onOverflow: () => undefined,
    });
    const failedAttach = server.connect({
      id: 'failed-attach',
      deliver: () => undefined,
      onOverflow: () => undefined,
    });
    expect(
      await failedAttach.request({
        schemaVersion: 1,
        requestId: 'failed-attach',
        operation: 'attach',
        conversationId: 'controlled',
        access: 'control',
      }),
    ).toMatchObject({ outcome: 'error', error: { code: 'REQUEST_REJECTED' } });
    // Failed initial snapshot must roll back state.attached so the connection is NOT left attached.
    expect(
      await failedAttach.request({
        schemaVersion: 1,
        requestId: 'failed-attach-probe',
        operation: 'snapshot',
        conversationId: 'controlled',
      }),
    ).toMatchObject({ outcome: 'error', error: { code: 'NOT_ATTACHED' } });
    failedAttach.close();
    const rival = server.connect({
      id: 'rival',
      deliver: () => undefined,
      onOverflow: () => undefined,
    });
    expect(
      await controller.request({
        schemaVersion: 1,
        requestId: 'attach-controller',
        operation: 'attach',
        conversationId: 'controlled',
        access: 'control',
      }),
    ).toMatchObject({ outcome: 'ok' });
    // Concurrent control attachments succeed (ADR 0354); LEASE_CONFLICT is retired.
    expect(AgentControlErrorCodeSchema.safeParse('LEASE_CONFLICT').success).toBe(false);
    expect(
      await rival.request({
        schemaVersion: 1,
        requestId: 'attach-rival',
        operation: 'attach',
        conversationId: 'controlled',
        access: 'control',
      }),
    ).toMatchObject({ outcome: 'ok' });
    expect(
      await controller.request({
        schemaVersion: 1,
        requestId: 'submit',
        operation: 'submit',
        conversationId: 'controlled',
        idempotencyKey: 'one',
        context: {},
        parts: [{ type: 'text', text: 'run' }],
        metadata: {},
      }),
    ).toMatchObject({ outcome: 'ok', runId: expect.any(String) });
    await Promise.race([
      terminal.promise,
      Bun.sleep(1_000).then(() => {
        throw new Error('control terminal delivery timed out');
      }),
    ]);
    expect(events).toContain('event');
    expect(
      await controller.request({
        schemaVersion: 1,
        requestId: 'downgrade',
        operation: 'attach',
        conversationId: 'controlled',
        access: 'observe',
      }),
    ).toMatchObject({ outcome: 'ok' });
    // Downgraded connection becomes read-only (LEASE_REQUIRED), while rival keeps control access.
    expect(
      await controller.request({
        schemaVersion: 1,
        requestId: 'submit-after-downgrade',
        operation: 'submit',
        conversationId: 'controlled',
        idempotencyKey: 'denied-after-downgrade',
        context: {},
        parts: [{ type: 'text', text: 'should fail' }],
        metadata: {},
      }),
    ).toMatchObject({ outcome: 'error', error: { code: 'LEASE_REQUIRED' } });
    expect(
      await rival.request({
        schemaVersion: 1,
        requestId: 'submit-from-rival',
        operation: 'submit',
        conversationId: 'controlled',
        idempotencyKey: 'two-from-rival',
        context: {},
        parts: [{ type: 'text', text: 'second screen' }],
        metadata: {},
      }),
    ).toMatchObject({ outcome: 'ok', runId: expect.any(String) });
    controller.close();
    const replacement = server.connect({
      id: 'controller',
      deliver: () => undefined,
      onOverflow: () => undefined,
    });
    expect(
      await controller.request({
        schemaVersion: 1,
        requestId: 'stale-handle',
        operation: 'snapshot',
        conversationId: 'controlled',
      }),
    ).toMatchObject({ outcome: 'error', error: { code: 'CONNECTION_CLOSED' } });
    replacement.close();
    server.close();
    expect(
      (
        await harness.submit({
          conversationId: 'direct-after-control-close',
          idempotencyKey: 'two',
          context: {},
          parts: [{ type: 'text', text: 'still open' }],
          metadata: {},
        }).result
      ).reason,
    ).toBe('success');
    rival.close();
    await harness.close();
  });

  test('attaches before snapshot settlement so a concurrent Agent event is not missed', async () => {
    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'fixture',
            modelId: 'attach-race',
            contextWindow: 8_000,
            capabilities: [],
          },
          driver: fromAiSdkModel(
            new MockLanguageModelV4({ doStream: [textStream('during-attach')] }),
          ),
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      tools: () => ({}),
    });
    const snapshotCaptured = Promise.withResolvers<void>();
    const releaseSnapshot = Promise.withResolvers<void>();
    const closeSnapshotCaptured = Promise.withResolvers<void>();
    const releaseCloseSnapshot = Promise.withResolvers<void>();
    let closeSnapshotCalls = 0;
    const originalSnapshot = harness.snapshot.bind(harness);
    const delayedHarness = new Proxy(harness, {
      get(target, property, receiver) {
        if (property !== 'snapshot') return Reflect.get(target, property, receiver);
        return async (conversationId: string) => {
          const snapshot = await originalSnapshot(conversationId);
          if (conversationId === 'attach-race') {
            snapshotCaptured.resolve();
            await releaseSnapshot.promise;
          }
          if (conversationId === 'close-race') {
            closeSnapshotCalls += 1;
            if (closeSnapshotCalls === 2) {
              closeSnapshotCaptured.resolve();
              await releaseCloseSnapshot.promise;
            }
          }
          return snapshot;
        };
      },
    });
    const delivered: string[] = [];
    const terminal = Promise.withResolvers<void>();
    const server = createAgentHarnessControlServer(delayedHarness, {
      maxPendingAttachments: 1,
    });
    const observer = server.connect({
      id: 'attach-race-observer',
      deliver: ({ event }) => {
        delivered.push(event.type);
        if (event.type === 'terminal') terminal.resolve();
      },
      onOverflow: () => undefined,
    });
    const attaching = observer.request({
      schemaVersion: 1,
      requestId: 'attach-race',
      operation: 'attach',
      conversationId: 'attach-race',
      access: 'observe',
    });
    await snapshotCaptured.promise;
    const capacityProbe = server.connect({
      id: 'capacity-probe',
      deliver: () => undefined,
      onOverflow: () => undefined,
    });
    expect(
      await capacityProbe.request({
        schemaVersion: 1,
        requestId: 'parallel-other-conversation',
        operation: 'attach',
        conversationId: 'another-conversation',
        access: 'observe',
      }),
    ).toMatchObject({ outcome: 'error', error: { code: 'ATTACHMENT_CAPACITY' } });
    capacityProbe.close();
    expect(
      await observer.request({
        schemaVersion: 1,
        requestId: 'parallel-attach',
        operation: 'attach',
        conversationId: 'attach-race',
        access: 'control',
      }),
    ).toMatchObject({ outcome: 'error', error: { code: 'ATTACH_IN_PROGRESS' } });
    expect(
      await observer.request({
        schemaVersion: 1,
        requestId: 'parallel-snapshot',
        operation: 'snapshot',
        conversationId: 'attach-race',
      }),
    ).toMatchObject({ outcome: 'error', error: { code: 'ATTACH_IN_PROGRESS' } });

    const run = harness.submit({
      conversationId: 'attach-race',
      idempotencyKey: 'during-attach',
      context: {},
      parts: [{ type: 'text', text: 'run while snapshot response is delayed' }],
      metadata: {},
    });
    expect((await run.result).reason).toBe('success');
    await terminal.promise;
    releaseSnapshot.resolve();

    expect(await attaching).toMatchObject({ outcome: 'ok' });
    expect(delivered).toContain('terminal');

    const closing = server.connect({
      id: 'closing-during-attach',
      deliver: () => undefined,
      onOverflow: () => undefined,
    });
    expect(
      await closing.request({
        schemaVersion: 1,
        requestId: 'closing-observe',
        operation: 'attach',
        conversationId: 'close-race',
        access: 'observe',
      }),
    ).toMatchObject({ outcome: 'ok' });
    const closingAttach = closing.request({
      schemaVersion: 1,
      requestId: 'closing-attach',
      operation: 'attach',
      conversationId: 'close-race',
      access: 'control',
    });
    await closeSnapshotCaptured.promise;
    closing.close();
    releaseCloseSnapshot.resolve();
    expect(await closingAttach).toMatchObject({
      outcome: 'error',
      error: { code: 'CONNECTION_CLOSED' },
    });
    const replacement = server.connect({
      id: 'replacement-after-pending-close',
      deliver: () => undefined,
      onOverflow: () => undefined,
    });
    expect(
      await replacement.request({
        schemaVersion: 1,
        requestId: 'replacement-attach',
        operation: 'attach',
        conversationId: 'close-race',
        access: 'control',
      }),
    ).toMatchObject({ outcome: 'ok' });
    replacement.close();
    observer.close();
    server.close();
    await harness.close();
  });

  test('discovers explicit roots with lazy exact skill reads and opaque provenance', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'stitchkit-resources-'));
    roots.push(root);
    const skills = path.join(root, 'skills');
    await mkdir(path.join(skills, 'review'), { recursive: true });
    await writeFile(
      path.join(skills, 'review', 'SKILL.md'),
      '---\nname: "review"\ndescription: >\n  Review a change\n  carefully.\n---\n\nSecret body.',
    );
    const discovered = createAgentHarnessFileResources({
      roots: [{ id: 'skills', path: skills, kind: 'skill' }],
    });
    const loaded = await discovered.load();
    expect(loaded.resources).toEqual([
      expect.objectContaining({
        kind: 'skill',
        name: 'review',
        provenance: 'skills:review/SKILL.md',
      }),
    ]);
    expect(loaded.resources[0]?.text).not.toContain('Secret body.');
    await writeFile(
      path.join(skills, 'review', 'SKILL.md'),
      "---\nname: 'changed'\ndescription: changed\n---\n\nChanged body.",
    );
    expect(await discovered.load()).toBe(loaded);
    const tools = mountAgentTools([], {
      access: { open: 'local-operator' },
      runtimeTools: discovered.runtimeTools,
    });
    const execute = tools.read_resource?.execute;
    if (!execute) throw new Error('expected read_resource');
    expect(
      await execute({ name: 'review' }, { toolCallId: 'resource', messages: [] }),
    ).toEqual(
      expect.objectContaining({
        name: 'review',
        text: expect.stringContaining('Secret body.'),
      }),
    );
    const refreshed = createAgentHarnessFileResources({
      roots: [{ id: 'skills', path: skills, kind: 'skill' }],
    });
    expect((await refreshed.load()).resources[0]?.name).toBe('changed');
  });

  if (process.platform !== 'win32') {
    test('resource discovery refuses a symlinked ancestor instead of reading outside its root', async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'stitchkit-resource-containment-'));
      roots.push(root);
      const resources = path.join(root, 'resources');
      const outside = path.join(root, 'outside');
      await mkdir(resources);
      await mkdir(outside);
      await writeFile(path.join(outside, 'secret.md'), 'outside secret');
      await symlink(outside, path.join(resources, 'escaped'), 'dir');
      const discovered = createAgentHarnessFileResources({
        roots: [{ id: 'resources', path: resources, kind: 'resource' }],
      });
      await expect(discovered.load()).rejects.toThrow('refuses symlink');
    });
  }

  test('signals control resync on bounded-delivery overflow without blocking a run', async () => {
    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'fixture',
            modelId: 'overflow',
            contextWindow: 8_000,
            capabilities: [],
          },
          driver: fromAiSdkModel(
            new MockLanguageModelV4({ doStream: [textStream('complete')] }),
          ),
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      tools: () => ({}),
    });
    const blocked = Promise.withResolvers<void>();
    const resync = Promise.withResolvers<void>();
    let deliveries = 0;
    const server = createAgentHarnessControlServer(harness, { maxPendingEvents: 1 });
    const observer = server.connect({
      id: 'slow-observer',
      deliver: () => {
        deliveries += 1;
        if (deliveries === 1) return blocked.promise;
      },
      onOverflow: () => resync.resolve(),
    });
    await observer.request({
      schemaVersion: 1,
      requestId: 'attach',
      operation: 'attach',
      conversationId: 'overflow',
      access: 'observe',
    });
    expect(
      (
        await harness.submit({
          conversationId: 'overflow',
          idempotencyKey: 'run',
          context: {},
          parts: [{ type: 'text', text: 'run' }],
          metadata: {},
        }).result
      ).reason,
    ).toBe('success');
    await expect(
      Promise.race([resync.promise.then(() => true), Bun.sleep(1_000).then(() => false)]),
    ).resolves.toBe(true);
    blocked.resolve();
    observer.close();
    server.close();
    await harness.close();
  });

  test('continues an exact signed tool approval through a durable tool-role message', async () => {
    let effects = 0;
    const dangerous = defineRuntimeTool({
      name: 'dangerous_change',
      description: 'Apply one fixture effect.',
      identity: { serviceName: 'fixture', action: 'dangerous-change', method: 'POST' },
      input: z.object({ value: z.string() }),
      output: z.object({ ok: z.literal(true) }),
      expose: ['AGENT'],
      handler: () => {
        effects += 1;
        return { ok: true as const };
      },
    });
    const model = new MockLanguageModelV4({
      doStream: [
        {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'approval-call',
                toolName: 'dangerous_change',
                input: JSON.stringify({ value: 'exact' }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage,
              },
            ],
          }),
        },
        textStream('approved and complete'),
        textStream('recent answer'),
      ],
    });
    const store = createMemoryAgentRuntimeStore();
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
            provider: 'fixture',
            modelId: 'approval-model',
            contextWindow: 8_000,
            capabilities: ['tools'],
          },
          driver: fromAiSdkModel(model),
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      tools: (context) =>
        mountAgentTools([], {
          runtimeTools: [dangerous],
          access: { gate: context.toolFenceLifecycle },
        }),
      loop: {
        toolApproval: { dangerous_change: 'user-approval' },
        toolApprovalSecret: 'fixture-approval-secret',
      },
    });
    const requested = await harness.submit({
      conversationId: 'approval',
      idempotencyKey: 'request',
      context: {},
      parts: [{ type: 'text', text: 'change it' }],
      metadata: {},
    }).result;
    expect(requested.reason).toBe('provider_stop');
    expect(effects).toBe(0);
    const [pending] = await harness.pendingApprovals('approval');
    expect(pending).toMatchObject({
      callId: 'approval-call',
      toolName: 'dangerous_change',
    });
    expect(pending?.signature).toBeString();
    expect(
      JSON.stringify(
        await projectAgentHistory((await harness.snapshot('approval')).messages),
      ),
    ).toContain(pending?.signature ?? 'missing');
    if (!pending) throw new Error('expected pending approval');
    const continuation = await harness.respondToApproval({
      conversationId: 'approval',
      approvalId: pending.approvalId,
      approved: true,
      context: {},
    });
    const completed = await continuation.result;
    expect(completed.reason).toBe('success');
    expect(effects).toBe(1);
    expect(await harness.pendingApprovals('approval')).toEqual([]);
    await expect(
      harness.respondToApproval({
        conversationId: 'approval',
        approvalId: pending.approvalId,
        approved: true,
        context: {},
      }),
    ).rejects.toThrow('missing, stale or already answered');
    expect(
      (
        await harness.submit({
          conversationId: 'approval',
          idempotencyKey: 'recent',
          context: {},
          parts: [{ type: 'text', text: 'next' }],
          metadata: {},
        }).result
      ).reason,
    ).toBe('success');
    const compact = structuredCompaction({
      schema: z.object({ summary: z.string() }),
      keepRecentTurns: 1,
      threshold: () => true,
      summarize: ({ eligibleMessages }) => ({
        summary: eligibleMessages.map(({ id }) => id).join(','),
      }),
      createSummaryMessage: ({ conversationId, summary }) => ({
        schemaVersion: 1,
        id: 'approval-summary',
        conversationId,
        role: 'summary',
        status: 'committed',
        parts: [{ type: 'text', text: summary.summary }],
        createdAt: '2026-08-30T00:00:00.000Z',
        updatedAt: '2026-08-30T00:00:00.000Z',
      }),
    });
    const compacted = await compact({
      conversationId: 'approval',
      store,
      signal: new AbortController().signal,
    });
    expect(compacted.outcome).toBe('applied');
    expect(compacted.snapshot.messages[0]?.id).toBe('approval-summary');
    await harness.close();
  });

  test('reconstructs a pending approval after SQLite reopen without replaying the effect', async () => {
    const root = await sqliteScratchDir('stitchkit-approval-recovery-');
    roots.push(root);
    const filename = path.join(root, 'runtime.sqlite');
    let effects = 0;
    const effect = defineRuntimeTool({
      name: 'recoverable_change',
      description: 'Apply one recoverable fixture effect.',
      identity: { serviceName: 'fixture', action: 'recoverable-change', method: 'POST' },
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
      expose: ['AGENT'],
      handler: () => {
        effects += 1;
        return { ok: true as const };
      },
    });
    const protocol = defineAgentProtocol({
      context: z.object({}),
      inputMetadata: z.object({}),
      terminalAcceptance: 'allow-empty',
    });
    const firstModel = new MockLanguageModelV4({
      doStream: [
        {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'recovery-call',
                toolName: 'recoverable_change',
                input: '{}',
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage,
              },
            ],
          }),
        },
      ],
    });
    const firstStore = createBunSqliteAgentRuntimeStore({ filename });
    const first = createHeadlessAgentHarness({
      protocol,
      store: firstStore.store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'fixture',
            modelId: 'first',
            contextWindow: 8_000,
            capabilities: ['tools'],
          },
          driver: fromAiSdkModel(firstModel),
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      tools: (context) =>
        mountAgentTools([], {
          runtimeTools: [effect],
          access: { gate: context.toolFenceLifecycle },
        }),
      loop: {
        toolApproval: { recoverable_change: 'user-approval' },
        toolApprovalSecret: 'recovery-secret',
      },
    });
    await first.submit({
      conversationId: 'approval-recovery',
      idempotencyKey: 'request',
      context: {},
      parts: [{ type: 'text', text: 'apply' }],
      metadata: {},
    }).result;
    expect(effects).toBe(0);
    await first.close();
    await firstStore.close();

    const secondStore = createBunSqliteAgentRuntimeStore({ filename });
    const secondModel = new MockLanguageModelV4({ doStream: [textStream('recovered')] });
    const second = createHeadlessAgentHarness({
      protocol,
      store: secondStore.store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'fixture',
            modelId: 'second',
            contextWindow: 8_000,
            capabilities: ['tools'],
          },
          driver: fromAiSdkModel(secondModel),
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      tools: (context) =>
        mountAgentTools([], {
          runtimeTools: [effect],
          access: { gate: context.toolFenceLifecycle },
        }),
      loop: {
        toolApproval: { recoverable_change: 'user-approval' },
        toolApprovalSecret: 'recovery-secret',
      },
    });
    const [pending] = await second.pendingApprovals('approval-recovery');
    if (!pending) throw new Error('expected recovered approval');
    const ticket = await second.respondToApproval({
      conversationId: 'approval-recovery',
      approvalId: pending.approvalId,
      approved: true,
      context: {},
    });
    expect((await ticket.result).reason).toBe('success');
    expect(effects).toBe(1);
    await second.close();
    await secondStore.close();
  });

  test('persists a denied approval as provider-facing evidence without executing the tool', async () => {
    let effects = 0;
    const denied = defineRuntimeTool({
      name: 'denied_change',
      description: 'Must not run after denial.',
      identity: { serviceName: 'fixture', action: 'denied-change', method: 'POST' },
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
      expose: ['AGENT'],
      handler: () => {
        effects += 1;
        return { ok: true as const };
      },
    });
    const model = new MockLanguageModelV4({
      doStream: [
        {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'denied-call',
                toolName: 'denied_change',
                input: '{}',
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage,
              },
            ],
          }),
        },
        textStream('denial observed'),
      ],
    });
    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'fixture',
            modelId: 'denial',
            contextWindow: 8_000,
            capabilities: ['tools'],
          },
          driver: fromAiSdkModel(model),
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      tools: (context) =>
        mountAgentTools([], {
          runtimeTools: [denied],
          access: { gate: context.toolFenceLifecycle },
        }),
      loop: {
        toolApproval: { denied_change: 'user-approval' },
        toolApprovalSecret: 'denial-secret',
      },
    });
    await harness.submit({
      conversationId: 'denial',
      idempotencyKey: 'request',
      context: {},
      parts: [{ type: 'text', text: 'try it' }],
      metadata: {},
    }).result;
    const [pending] = await harness.pendingApprovals('denial');
    if (!pending) throw new Error('expected denied approval request');
    const continuation = await harness.respondToApproval({
      conversationId: 'denial',
      approvalId: pending.approvalId,
      approved: false,
      reason: 'not allowed',
      context: {},
    });
    expect((await continuation.result).reason).toBe('success');
    expect(effects).toBe(0);
    expect(
      JSON.stringify(
        await projectAgentHistory((await harness.snapshot('denial')).messages),
      ),
    ).toContain('not allowed');
    await harness.close();
  });

  test('switches caller-provided models without changing direct tool or resource identity', async () => {
    const calls: string[] = [];
    const lifecycle: string[] = [];
    const profiles: AgentHarnessProfileEvent[] = [];
    const modelA = new MockLanguageModelV4({
      doStream: [
        {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'call-a',
                toolName: 'workspace_echo',
                input: JSON.stringify({ value: 'A' }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage,
              },
            ],
          }),
        },
        textStream('model-a'),
      ],
    });
    const modelB = new MockLanguageModelV4({ doStream: [textStream('model-b')] });
    const echo = defineRuntimeTool({
      name: 'workspace_echo',
      description: 'Echo a workspace value.',
      identity: { serviceName: 'workspace', action: 'echo', method: 'POST' },
      input: z.object({ value: z.string() }),
      output: z.object({ value: z.string() }),
      expose: ['AGENT'],
      handler: ({ input }) => {
        calls.push(input.value);
        return input;
      },
    });
    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({ model: z.enum(['a', 'b']) }),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: ({ context }) => ({
          descriptor: {
            provider: 'fixture',
            modelId: context.model === 'a' ? 'model-a' : 'model-b',
            contextWindow: 8_000,
            capabilities: ['tools'],
          },
          driver: fromAiSdkModel(context.model === 'a' ? modelA : modelB),
        }),
      },
      resources: {
        load: () => ({
          resources: [
            {
              kind: 'skill',
              name: 'workspace-policy',
              text: 'Use direct workspace tools.',
              provenance: 'fixture:skill',
            },
          ],
          diagnostics: [],
        }),
      },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      estimateResourceTokens: () => ({ value: 4, provenance: 'measured' }),
      tools: (context) =>
        mountAgentTools([], {
          runtimeTools: [echo],
          context: context.context,
          access: {
            gate: {
              beforeHandle: (_toolContext, operation) => {
                if (!operation.toolName) throw new Error('expected direct tool identity');
                lifecycle.push(operation.toolName);
              },
            },
          },
        }),
      onProfile: (event) => {
        profiles.push(event);
      },
    });

    const run = (conversationId: string, model: 'a' | 'b') =>
      harness.submit({
        conversationId,
        idempotencyKey: `input-${model}`,
        context: { model },
        parts: [{ type: 'text', text: 'run' }],
        metadata: {},
      }).result;
    const [first, second] = await Promise.all([
      run('conversation-a', 'a'),
      run('conversation-b', 'b'),
    ]);

    expect(first.reason).toBe('success');
    expect(second.reason).toBe('success');
    expect(calls).toEqual(['A']);
    expect(lifecycle).toEqual(['workspace_echo']);
    expect(profiles.map(({ model }) => model.modelId).sort()).toEqual([
      'model-a',
      'model-b',
    ]);
    expect(
      profiles.every(
        ({ resources, toolNames }) =>
          resources[0]?.provenance === 'fixture:skill' &&
          toolNames.includes('workspace_echo'),
      ),
    ).toBe(true);
    expect((await harness.snapshot('conversation-a')).messages.length).toBeGreaterThan(1);
    await harness.close();
  });

  test('store reopen retains completed tool history and recover does not replay it', async () => {
    const root = await sqliteScratchDir('stitchkit-harness-');
    roots.push(root);
    const filename = path.join(root, 'runtime.sqlite');
    let effects = 0;
    const effect = defineRuntimeTool({
      name: 'durable_effect',
      description: 'Record one fixture effect.',
      identity: { serviceName: 'fixture', action: 'effect', method: 'POST' },
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
      expose: ['AGENT'],
      handler: (): { ok: true } => {
        effects += 1;
        return { ok: true };
      },
    });
    const model = new MockLanguageModelV4({
      doStream: [
        {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallId: 'effect-1',
                toolName: 'durable_effect',
                input: '{}',
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage,
              },
            ],
          }),
        },
        textStream('done'),
      ],
    });
    const protocol = defineAgentProtocol({
      context: z.object({}),
      inputMetadata: z.object({}),
      terminalAcceptance: 'require-output',
    });
    const sqlite = createBunSqliteAgentRuntimeStore({ filename });
    const harness = createHeadlessAgentHarness({
      protocol,
      store: sqlite.store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'fixture',
            modelId: 'effect-model',
            contextWindow: 8_000,
            capabilities: ['tools'],
          },
          driver: fromAiSdkModel(model),
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      tools: (context) =>
        mountAgentTools([], {
          runtimeTools: [effect],
          access: { gate: context.toolFenceLifecycle },
        }),
    });
    await harness.submit({
      conversationId: 'durable',
      idempotencyKey: 'one',
      context: {},
      parts: [{ type: 'text', text: 'run' }],
      metadata: {},
    }).result;
    await harness.close();
    await sqlite.close();

    const reopened = createBunSqliteAgentRuntimeStore({ filename });
    const replacementModel = new MockLanguageModelV4({
      doStream: [textStream('unexpected')],
    });
    const restarted = createHeadlessAgentHarness({
      protocol,
      store: reopened.store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'fixture',
            modelId: 'replacement',
            contextWindow: 8_000,
            capabilities: [],
          },
          driver: fromAiSdkModel(replacementModel),
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      tools: () => ({}),
    });
    expect((await restarted.snapshot('durable')).messages).toContainEqual(
      expect.objectContaining({ role: 'assistant', status: 'completed' }),
    );
    expect(await restarted.recover({ resolveContext: () => ({}) })).toEqual([]);
    expect(effects).toBe(1);
    expect(replacementModel.doStreamCalls).toHaveLength(0);
    await restarted.close();
    await reopened.close();
  });

  test('profile observer failures are isolated from execution', async () => {
    let observedError = false;
    const model = new MockLanguageModelV4({ doStream: [textStream('ok')] });
    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
        terminalAcceptance: 'require-output',
      }),
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'fixture',
            modelId: 'observer',
            contextWindow: 8_000,
            capabilities: [],
          },
          driver: fromAiSdkModel(model),
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      tools: () => ({}),
      onProfile: () => {
        throw new Error('observer failed');
      },
      onProfileError: () => {
        observedError = true;
      },
    });
    const result = await harness.submit({
      conversationId: 'observer',
      idempotencyKey: 'one',
      context: {},
      parts: [{ type: 'text', text: 'run' }],
      metadata: {},
    }).result;
    expect(result.reason).toBe('success');
    expect(observedError).toBe(true);
    await harness.close();
  });

  test('regression: concurrent control connections submit, answer approvals/inputs, enforce responder authorization, and interrupt cleanly', async () => {
    const modelCalls: number[] = [];
    const modelGate = Promise.withResolvers<void>();
    const nativeUsage = {
      inputTokens: { value: 1, provenance: 'provider-reported' as const },
      outputTokens: { value: 1, provenance: 'provider-reported' as const },
    };
    const actorContext = z.object({ actor: z.string() });
    const harness = createHeadlessAgentHarness({
      protocol: defineAgentProtocol({
        context: actorContext,
        inputMetadata: z.object({ author: z.string() }),
        terminalAcceptance: 'require-output',
      }),
      store: createMemoryAgentRuntimeStore(),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'fixture',
            modelId: 'multi-writer',
            contextWindow: 8_000,
            capabilities: ['tools'],
          },
          driver: {
            provider: 'fixture',
            modelId: 'multi-writer',
            async stream(_request, signal) {
              const callNo = modelCalls.length + 1;
              modelCalls.push(callNo);
              if (callNo === 1) {
                return {
                  parts: (async function* () {
                    yield {
                      type: 'tool-call' as const,
                      toolCallId: 'call-approval',
                      toolName: 'confirm_action',
                      input: JSON.stringify({ target: 'deploy' }),
                    };
                    yield {
                      type: 'finish' as const,
                      finishReason: 'tool-calls' as const,
                      usage: nativeUsage,
                    };
                  })(),
                };
              }
              if (callNo === 2) {
                return {
                  parts: (async function* () {
                    yield {
                      type: 'tool-call' as const,
                      toolCallId: 'call-input',
                      toolName: 'ask_note',
                      input: JSON.stringify({}),
                    };
                    yield {
                      type: 'finish' as const,
                      finishReason: 'tool-calls' as const,
                      usage: nativeUsage,
                    };
                  })(),
                };
              }
              if (callNo === 3) {
                return {
                  parts: (async function* () {
                    yield { type: 'text-start' as const, id: 't3' };
                    yield { type: 'text-delta' as const, id: 't3', delta: 'done-turn-1' };
                    yield { type: 'text-end' as const, id: 't3' };
                    yield {
                      type: 'finish' as const,
                      finishReason: 'stop' as const,
                      usage: nativeUsage,
                    };
                  })(),
                };
              }
              if (callNo === 4) {
                return {
                  parts: (async function* () {
                    yield { type: 'text-start' as const, id: 't4' };
                    yield { type: 'text-delta' as const, id: 't4', delta: 'done-turn-2' };
                    yield { type: 'text-end' as const, id: 't4' };
                    yield {
                      type: 'finish' as const,
                      finishReason: 'stop' as const,
                      usage: nativeUsage,
                    };
                  })(),
                };
              }
              // Call 5: stays open until aborted by interrupt from second controller.
              return {
                parts: (async function* () {
                  yield { type: 'text-start' as const, id: 't5' };
                  await new Promise<void>((resolve, reject) => {
                    if (signal?.aborted) {
                      reject(new DOMException('aborted', 'AbortError'));
                      return;
                    }
                    signal?.addEventListener(
                      'abort',
                      () => reject(new DOMException('aborted', 'AbortError')),
                      { once: true },
                    );
                    void modelGate.promise.then(resolve);
                  });
                })(),
              };
            },
          },
        }),
      },
      resources: { load: () => ({ resources: [], diagnostics: [] }) },
      promptBudget: ({ contextWindow }) => budget(contextWindow),
      authorizeApprovalResponse: ({ responder }) =>
        actorContext.parse(responder).actor === 'bob'
          ? { status: 'allowed' }
          : { status: 'rejected', reason: 'only bob may approve' },
      authorizeInputResponse: ({ responder }) =>
        actorContext.parse(responder).actor === 'bob'
          ? { status: 'allowed' }
          : { status: 'rejected', reason: 'only bob may answer' },
      loop: {
        toolApproval: { confirm_action: 'user-approval' },
        toolApprovalSecret: 'multi-writer-test-secret-0123456789',
      },
      tools: () => ({
        confirm_action: defineAgentTool({
          description: 'Action requiring approval',
          input: z.object({ target: z.string() }),
          execute: async ({ target }) => ({ applied: target }),
        }),
        ask_note: defineAgentTool({
          description: 'Tool asking for user input',
          input: z.object({}),
          needsInput: () => ({ prompt: 'Enter note' }),
          execute: async (_input, call) => ({ note: call.userInput?.text ?? '' }),
        }),
      }),
    });

    const reported: unknown[] = [];
    const server = createAgentHarnessControlServer(harness, {
      onError: (err) => reported.push(err),
    });
    const alice = server.connect({
      id: 'alice',
      deliver: () => undefined,
      onOverflow: () => undefined,
    });
    const bob = server.connect({
      id: 'bob',
      deliver: () => undefined,
      onOverflow: () => undefined,
    });
    const waitUntil = async (predicate: () => Promise<boolean>) => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await Bun.sleep(15);
      }
      throw new Error('Timed out waiting for multi-writer harness state');
    };

    try {
      expect(
        await alice.request({
          schemaVersion: 1,
          requestId: 'a-attach',
          operation: 'attach',
          conversationId: 'shared',
          access: 'control',
        }),
      ).toMatchObject({ outcome: 'ok' });
      expect(
        await bob.request({
          schemaVersion: 1,
          requestId: 'b-attach',
          operation: 'attach',
          conversationId: 'shared',
          access: 'control',
        }),
      ).toMatchObject({ outcome: 'ok' });

      // Alice submits turn 1 -> pauses for approval.
      expect(
        await alice.request({
          schemaVersion: 1,
          requestId: 'a-submit-1',
          operation: 'submit',
          conversationId: 'shared',
          idempotencyKey: 'turn-1',
          context: { actor: 'alice' },
          parts: [{ type: 'text', text: 'from alice' }],
          metadata: { author: 'alice' },
        }),
      ).toMatchObject({ outcome: 'ok', runId: expect.any(String) });

      await waitUntil(
        async () => (await harness.pendingApprovals('shared')).length === 1,
      );
      const approvalId = (await harness.pendingApprovals('shared'))[0]?.approvalId;
      if (!approvalId) throw new Error('Expected pending approval');

      // Unauthorized responder (alice) is rejected and leaves approval answerable.
      expect(
        await alice.request({
          schemaVersion: 1,
          requestId: 'a-approve-denied',
          operation: 'respond-approval',
          conversationId: 'shared',
          approvalId,
          approved: true,
          context: { actor: 'alice' },
          metadata: { author: 'alice' },
        }),
      ).toMatchObject({ outcome: 'error', error: { code: 'REQUEST_REJECTED' } });
      expect(await harness.pendingApprovals('shared')).toHaveLength(1);

      // Concurrent approval race: one authorized answer wins and a conflicting answer is rejected.
      const [approveFirst, approveSecond] = await Promise.all([
        bob.request({
          schemaVersion: 1,
          requestId: 'b-approve-ok',
          operation: 'respond-approval',
          conversationId: 'shared',
          approvalId,
          approved: true,
          context: { actor: 'bob' },
          metadata: { author: 'bob' },
        }),
        bob.request({
          schemaVersion: 1,
          requestId: 'b-approve-conflict',
          operation: 'respond-approval',
          conversationId: 'shared',
          approvalId,
          approved: false,
          context: { actor: 'bob' },
          metadata: { author: 'bob' },
        }),
      ]);
      expect([approveFirst.outcome, approveSecond.outcome].sort()).toEqual([
        'error',
        'ok',
      ]);
      const failedApprove =
        approveFirst.outcome === 'error' ? approveFirst : approveSecond;
      expect(failedApprove).toMatchObject({
        outcome: 'error',
        error: { code: 'REQUEST_REJECTED' },
      });

      await waitUntil(async () => (await harness.pendingInputs('shared')).length === 1);
      const inputId = (await harness.pendingInputs('shared'))[0]?.inputId;
      if (!inputId) throw new Error('Expected pending input');

      // Unauthorized input responder (alice) is rejected and leaves input open.
      expect(
        await alice.request({
          schemaVersion: 1,
          requestId: 'a-input-denied',
          operation: 'respond-input',
          conversationId: 'shared',
          inputId,
          answer: { text: 'forged' },
          context: { actor: 'alice' },
          metadata: { author: 'alice' },
        }),
      ).toMatchObject({ outcome: 'error', error: { code: 'REQUEST_REJECTED' } });
      expect(await harness.pendingInputs('shared')).toHaveLength(1);

      // Authorized second controller (bob) answers input, and a conflicting second answer fails cleanly.
      const [inputFirst, inputSecond] = await Promise.all([
        bob.request({
          schemaVersion: 1,
          requestId: 'b-input-ok',
          operation: 'respond-input',
          conversationId: 'shared',
          inputId,
          answer: { text: 'confirmed-by-bob' },
          context: { actor: 'bob' },
          metadata: { author: 'bob' },
        }),
        bob.request({
          schemaVersion: 1,
          requestId: 'b-input-conflict',
          operation: 'respond-input',
          conversationId: 'shared',
          inputId,
          answer: { text: 'conflicting-answer' },
          context: { actor: 'bob' },
          metadata: { author: 'bob' },
        }),
      ]);
      expect([inputFirst.outcome, inputSecond.outcome].sort()).toEqual(['error', 'ok']);
      const failedInput = inputFirst.outcome === 'error' ? inputFirst : inputSecond;
      expect(failedInput).toMatchObject({
        outcome: 'error',
        error: { code: 'REQUEST_REJECTED' },
      });

      // Bob submits turn 2 -> both turns complete in the same conversation.
      expect(
        await bob.request({
          schemaVersion: 1,
          requestId: 'b-submit-2',
          operation: 'submit',
          conversationId: 'shared',
          idempotencyKey: 'turn-2',
          context: { actor: 'bob' },
          parts: [{ type: 'text', text: 'from bob' }],
          metadata: { author: 'bob' },
        }),
      ).toMatchObject({ outcome: 'ok', runId: expect.any(String) });

      await waitUntil(async () => {
        const snap = await harness.snapshot('shared');
        return JSON.stringify(snap.messages).includes('done-turn-2');
      });
      const afterTwo = await harness.snapshot('shared');
      expect(
        afterTwo.messages.filter((m) => m.role === 'user').map((m) => m.metadata),
      ).toEqual([{ author: 'alice' }, { author: 'bob' }]);

      // Alice submits a long-running turn 3; both controllers interrupt concurrently -> clean ok & interrupted run.
      const turn3 = await alice.request({
        schemaVersion: 1,
        requestId: 'a-submit-3',
        operation: 'submit',
        conversationId: 'shared',
        idempotencyKey: 'turn-3',
        context: { actor: 'alice' },
        parts: [{ type: 'text', text: 'long turn' }],
        metadata: { author: 'alice' },
      });
      expect(turn3.outcome).toBe('ok');
      const run3Id = turn3.outcome === 'ok' ? turn3.runId : undefined;
      if (!run3Id) throw new Error('Expected runId for turn 3');
      await waitUntil(async () => modelCalls.length >= 5);

      const [intB, intA] = await Promise.all([
        bob.request({
          schemaVersion: 1,
          requestId: 'b-interrupt',
          operation: 'interrupt',
          conversationId: 'shared',
          runId: run3Id,
        }),
        alice.request({
          schemaVersion: 1,
          requestId: 'a-interrupt',
          operation: 'interrupt',
          conversationId: 'shared',
          runId: run3Id,
        }),
      ]);
      expect(intB.outcome).toBe('ok');
      expect(intA.outcome).toBe('ok');
      await waitUntil(async () => {
        const snap = await harness.snapshot('shared');
        return snap.runs.find((r) => r.id === run3Id)?.state === 'interrupted';
      });
      expect(reported.length).toBeGreaterThanOrEqual(3);
    } finally {
      modelGate.resolve();
      alice.close();
      bob.close();
      server.close();
      await harness.close();
    }
  });
});
