import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createAgentRaceBarrier } from '../src/agent-runtime/testing/testing';
import {
  AgentCompactionIncompleteError,
  type AgentCompactionUsageEvent,
  AgentContextOverflowError,
  type AgentMessage,
  AgentMessageSchema,
  AgentRunSchema,
  type AgentRuntimeStore,
  AgentSnapshotSchema,
  type AgentStepSpend,
  type AgentUsage,
  boundCompactionToolResults,
  createAgentRuntime,
  createCompactionPolicy,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createSqliteAgentRuntimeStore } from '../src/entrypoints/agent-runtime/sqlite/bun';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { defineAgentTool } from '../src/entrypoints/tools';
import { appendCompletedTurn } from './support/completed-turn';
import { instanceOf } from './support/narrow';

const timestamp = '2026-09-07T00:00:00.000Z';
const SummarySchema = z.object({ summary: z.string().min(1) });

function makeMessage(id: string, role: AgentMessage['role'], text: string): AgentMessage {
  return AgentMessageSchema.parse({
    schemaVersion: 1,
    id,
    conversationId: 'conversation-1',
    role,
    status: 'committed',
    parts: [{ type: 'text', text }],
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}

function makeSummaryMessage(
  conversationId: string,
  id: string,
  text: string,
): AgentMessage {
  return AgentMessageSchema.parse({
    schemaVersion: 1,
    id,
    conversationId,
    role: 'summary',
    status: 'committed',
    parts: [{ type: 'text', text }],
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}

async function appendCustomTurn(
  store: AgentRuntimeStore,
  input: {
    idempotencyKey: string;
    runId: string;
    user: AgentMessage;
    assistant: AgentMessage;
  },
): Promise<void> {
  const run = AgentRunSchema.parse({
    schemaVersion: 1,
    id: input.runId,
    conversationId: 'conversation-1',
    inputMessageIds: [input.user.id],
    assistantMessageId: input.assistant.id,
    state: 'queued',
    revision: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await store.acceptInputAndAssignRun({
    idempotencyKey: input.idempotencyKey,
    input: input.user,
    run,
  });
  const acquired = await store.acquireRun({
    conversationId: 'conversation-1',
    runId: run.id,
    expectedRevision: 0,
    ownerId: 'test-runtime',
  });
  if (acquired.outcome !== 'applied') throw new Error('fixture run was not acquired');
  const current = acquired.snapshot.runs.find((candidate) => candidate.id === run.id);
  if (!current) throw new Error('fixture run missing');
  await store.commitRunTerminal({
    conversationId: 'conversation-1',
    runId: run.id,
    expectedRevision: current.revision,
    ownerId: 'test-runtime',
    assistant: input.assistant,
    reason: 'success',
  });
}

function readSummaryText(message: AgentMessage): { summary: string } {
  return {
    summary: message.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n'),
  };
}

/** Simple deterministic character-based size estimator for tests. */
function charSize(messages: readonly AgentMessage[]): number {
  return messages.reduce(
    (total, message) => total + JSON.stringify(message.parts).length,
    0,
  );
}

/** One finished turn fills the window by itself; `question` is asked after it and has no answer. */
function oneHugeTurnConversation(options: {
  question?: 'running' | 'idle';
  olderTurns?: number;
}) {
  let snapshot = AgentSnapshotSchema.parse({
    schemaVersion: 1,
    conversationId: 'conversation-1',
    version: 1,
    messages: [
      ...Array.from({ length: options.olderTurns ?? 0 }, (_, index) => [
        makeMessage(`old-ask-${index}`, 'user', `Old ask ${' detail'.repeat(300)}`),
        makeMessage(`old-answer-${index}`, 'assistant', 'Old answer'),
      ]).flat(),
      makeMessage('ask', 'user', 'Read the whole log'),
      makeMessage(
        'answer',
        'assistant',
        `EVIDENCE ${' line'.repeat(options.olderTurns ? 10 : 1_500)}`,
      ),
      ...(options.question ? [makeMessage('question', 'user', 'What next?')] : []),
    ],
    runs:
      options.question === 'running'
        ? [
            {
              schemaVersion: 1,
              id: 'run-1',
              conversationId: 'conversation-1',
              inputMessageIds: ['question'],
              assistantMessageId: 'next',
              state: 'running',
              revision: 1,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ]
        : [],
  });
  let replaceCalls = 0;
  const store: AgentRuntimeStore = {
    ...createMemoryAgentRuntimeStore(),
    loadSnapshot: async () => snapshot,
    replaceCompactedRange: async (input) => {
      replaceCalls += 1;
      if (input.expectedVersion !== snapshot.version) {
        return { outcome: 'conflict', actualVersion: snapshot.version };
      }
      snapshot = {
        ...snapshot,
        version: snapshot.version + 1,
        messages: [
          input.summary,
          ...snapshot.messages.filter(
            (item) => !input.replacedMessageIds.includes(item.id),
          ),
        ],
      };
      return { outcome: 'applied', snapshot };
    },
  };
  const left = () =>
    snapshot.messages.map((item) => (item.role === 'summary' ? 'summary' : item.id));
  return { store, left, getReplaceCalls: () => replaceCalls };
}

function createFixturePolicy(thresholdLimit = 4_000) {
  let summaryCounter = 0;
  return createCompactionPolicy({
    schema: SummarySchema,
    measure: charSize,
    threshold: () => thresholdLimit,
    evidencePolicy: { failedAssistant: 'assistant-marked' },
    readPreviousSummary: readSummaryText,
    summarize: () => ({
      summary: { summary: 'The log was read.' },
      finishReason: 'stop',
      usage: {
        inputTokens: { value: 100, provenance: 'provider-reported' },
        outputTokens: { value: 20, provenance: 'provider-reported' },
      },
    }),
    createSummaryMessage: ({ conversationId, summary }) => {
      summaryCounter += 1;
      return makeSummaryMessage(
        conversationId,
        `summary-${summaryCounter}`,
        summary.summary,
      );
    },
  });
}

const signal = new AbortController().signal;

describe('compaction policy: one huge turn cascade (threshold + manual)', () => {
  test('a full window with one huge finished turn is compacted, and the question stays', async () => {
    const { store, left } = oneHugeTurnConversation({ question: 'running' });
    const compact = createFixturePolicy(4_000);
    const result = await compact({ conversationId: 'conversation-1', store, signal });

    expect(result.outcome).toBe('applied');
    expect(result.mode).toBe('threshold');
    expect(result.appliedKeepRecentTurns).toBe(0);
    expect(left()).toEqual(['summary', 'question']);
  });

  test('manual compaction takes the only finished turn', async () => {
    const { store, left } = oneHugeTurnConversation({});
    const compact = createFixturePolicy(4_000);
    const result = await compact({
      conversationId: 'conversation-1',
      store,
      signal,
      mode: 'manual',
    });

    expect(result.outcome).toBe('applied');
    expect(result.mode).toBe('manual');
    expect(result.appliedKeepRecentTurns).toBe(0);
    expect(left()).toEqual(['summary']);
  });

  test('manual compaction keeps a question nobody answered', async () => {
    const { store, left } = oneHugeTurnConversation({ question: 'idle' });
    const compact = createFixturePolicy(4_000);
    const result = await compact({
      conversationId: 'conversation-1',
      store,
      signal,
      mode: 'manual',
    });

    expect(result.outcome).toBe('applied');
    expect(result.mode).toBe('manual');
    expect(result.appliedKeepRecentTurns).toBe(0);
    expect(left()).toEqual(['summary', 'question']);
  });

  test('two recent turns that fit are left alone', async () => {
    const { store, left } = oneHugeTurnConversation({
      question: 'running',
      olderTurns: 3,
    });
    const compact = createFixturePolicy(4_000);
    const result = await compact({ conversationId: 'conversation-1', store, signal });

    expect(result.outcome).toBe('applied');
    expect(result.appliedKeepRecentTurns).toBe(2);
    expect(left()).toEqual([
      'summary',
      'old-ask-2',
      'old-answer-2',
      'ask',
      'answer',
      'question',
    ]);
  });
});

describe('compaction policy: multi-step cascade, usage, failures, concurrency, atomicity', () => {
  test('multi-step cascade reports every call usage via onUsage and keeps cost unavailable when any call omits cost', async () => {
    const store = createMemoryAgentRuntimeStore();
    await appendCompletedTurn(store, 1);
    // Turn 2 is huge so keeping 2 recent turns still leaves history over threshold.
    const t2User = makeMessage('u-2', 'user', 'Second ask');
    const t2Assistant = AgentMessageSchema.parse({
      schemaVersion: 1,
      id: 'a-2',
      conversationId: 'conversation-1',
      runId: 'run-2-huge',
      role: 'assistant',
      status: 'completed',
      parts: [{ type: 'text', text: `HUGE ${' data'.repeat(1_200)}` }],
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    await appendCustomTurn(store, {
      idempotencyKey: 'turn-2-huge',
      runId: 'run-2-huge',
      user: t2User,
      assistant: t2Assistant,
    });
    await appendCompletedTurn(store, 3);

    const events: AgentCompactionUsageEvent[] = [];
    const seenPrevious: Array<string | undefined> = [];
    let callNum = 0;

    const compact = createCompactionPolicy({
      schema: SummarySchema,
      measure: charSize,
      threshold: () => 1_500,
      readPreviousSummary: readSummaryText,
      summarize: ({ previousSummary, keepRecentTurns }) => {
        callNum += 1;
        seenPrevious.push(previousSummary?.summary);
        const usage: AgentUsage =
          callNum === 1
            ? {
                inputTokens: { value: 200, provenance: 'provider-reported' },
                outputTokens: { value: 40, provenance: 'provider-reported' },
                cost: { value: 0.01, currency: 'USD', provenance: 'provider-reported' },
              }
            : {
                inputTokens: { value: 500, provenance: 'provider-reported' },
                outputTokens: { value: 60, provenance: 'provider-reported' },
                cost: { provenance: 'unavailable' },
              };
        return {
          summary: { summary: `pass-${callNum}-keep-${keepRecentTurns}` },
          finishReason: 'stop',
          responseId: `resp-${callNum}`,
          modelId: 'summary-model',
          usage,
        };
      },
      createSummaryMessage: ({ conversationId, summary }) =>
        makeSummaryMessage(conversationId, `sum-${callNum}`, summary.summary),
      onUsage: (event) => {
        events.push(event);
      },
    });

    const result = await compact({ conversationId: 'conversation-1', store, signal });

    expect(result.outcome).toBe('applied');
    expect(result.appliedKeepRecentTurns).toBe(1);
    expect(seenPrevious).toEqual([undefined, 'pass-1-keep-2']);
    expect(events).toHaveLength(2);
    expect(
      events.map((event) => [event.keepRecentTurns, event.cascadeStep, event.responseId]),
    ).toEqual([
      [2, 1, 'resp-1'],
      [1, 2, 'resp-2'],
    ]);
    expect(result.calls).toHaveLength(2);
    expect(result.usage?.inputTokens).toEqual({ value: 700, provenance: 'computed' });
    expect(result.usage?.outputTokens).toEqual({ value: 100, provenance: 'computed' });
    expect(result.usage?.cost).toEqual({ provenance: 'unavailable' });
  });

  test('incomplete summary leaves canonical history untouched while still reporting spend to onUsage', async () => {
    const store = createMemoryAgentRuntimeStore();
    await appendCompletedTurn(store, 1);
    await appendCompletedTurn(store, 2);
    await appendCompletedTurn(store, 3);
    const before = await store.loadSnapshot('conversation-1');
    const reported: AgentCompactionUsageEvent[] = [];

    const compact = createCompactionPolicy({
      schema: SummarySchema,
      measure: charSize,
      threshold: () => 1,
      summarize: () => ({
        summary: { summary: '' },
        finishReason: 'length',
        responseId: 'resp-truncated',
        usage: {
          inputTokens: { value: 300, provenance: 'provider-reported' },
          outputTokens: { value: 100, provenance: 'provider-reported' },
          cost: { value: 0.004, currency: 'USD', provenance: 'provider-reported' },
        },
      }),
      createSummaryMessage: () => {
        throw new Error('createSummaryMessage must not run on incomplete summary');
      },
      onUsage: (event) => {
        reported.push(event);
      },
    });

    let caught: unknown;
    try {
      await compact({ conversationId: 'conversation-1', store, signal });
    } catch (error) {
      caught = error;
    }

    const err = instanceOf(caught, AgentCompactionIncompleteError);
    expect(err.finishReason).toBe('length');
    expect(err.usage?.inputTokens).toEqual({
      value: 300,
      provenance: 'provider-reported',
    });
    expect(reported).toHaveLength(1);
    expect(reported[0]?.completed).toBeFalse();
    expect(reported[0]?.finishReason).toBe('length');
    expect(reported[0]?.responseId).toBe('resp-truncated');
    expect(await store.loadSnapshot('conversation-1')).toEqual(before);
  });

  test('a new message arriving during compaction is preserved via CAS retry and both calls report usage', async () => {
    const store = createMemoryAgentRuntimeStore();
    await appendCompletedTurn(store, 1);
    await appendCompletedTurn(store, 2);
    await appendCompletedTurn(store, 3);

    const barrier = createAgentRaceBarrier();
    const events: AgentCompactionUsageEvent[] = [];
    let summarizeCalls = 0;

    // Threshold fits 1 summary + 1 recent turn, but triggers when 3+ turns are present.
    const initialSize = charSize((await store.loadSnapshot('conversation-1')).messages);
    const compact = createCompactionPolicy({
      schema: SummarySchema,
      measure: charSize,
      threshold: () => initialSize - 20,
      keepRecentTurns: [1, 0],
      maxAttempts: 2,
      summarize: async ({ eligibleMessages }) => {
        summarizeCalls += 1;
        if (summarizeCalls === 1) await barrier.wait();
        return {
          summary: { summary: `c:${eligibleMessages.length}` },
          finishReason: 'stop',
          usage: {
            inputTokens: { value: 100 * summarizeCalls, provenance: 'provider-reported' },
            outputTokens: { value: 10 * summarizeCalls, provenance: 'provider-reported' },
          },
        };
      },
      createSummaryMessage: ({ conversationId, summary }) =>
        makeSummaryMessage(
          conversationId,
          `summary-race-${summarizeCalls}`,
          summary.summary,
        ),
      onUsage: (event) => {
        events.push(event);
      },
    });

    const pending = compact({ conversationId: 'conversation-1', store, signal });
    await barrier.reached;
    await appendCompletedTurn(store, 4);
    barrier.release();

    const result = await pending;
    expect(result.outcome).toBe('applied');
    expect(result.appliedKeepRecentTurns).toBe(1);
    expect(summarizeCalls).toBe(2);
    expect(events.map((event) => event.attempt)).toEqual([1, 2]);
    const finalSnapshot = await store.loadSnapshot('conversation-1');
    expect(finalSnapshot.messages[0]?.role).toBe('summary');
    expect(finalSnapshot.messages.some((message) => message.id === 'input-4')).toBeTrue();
    expect(
      finalSnapshot.messages.some((message) => message.id === 'assistant-4'),
    ).toBeTrue();
  });

  test('summary insert and old message removal commit atomically in one real SQLite transaction (trigger-induced rollback leaves history intact)', async () => {
    const database = new Database(':memory:');
    database.exec('PRAGMA foreign_keys = ON;');
    const sqliteHandle = createSqliteAgentRuntimeStore({
      database: {
        exec: (sql) => database.exec(sql),
        prepare(sql) {
          const statement = database.query(sql);
          return {
            get: (...parameters) => statement.get(...parameters),
            all: (...parameters) => statement.all(...parameters),
            run: (...parameters) => ({ changes: statement.run(...parameters).changes }),
          };
        },
        close: () => database.close(),
      },
    });
    const sqliteStore = sqliteHandle.store;
    try {
      await appendCompletedTurn(sqliteStore, 1);
      await appendCompletedTurn(sqliteStore, 2);
      await appendCompletedTurn(sqliteStore, 3);
      const before = await sqliteStore.loadSnapshot('conversation-1');

      const observedTransactions: Array<{
        replacedIds: readonly string[];
        summaryId: string;
      }> = [];
      const observedStore: AgentRuntimeStore = {
        ...sqliteStore,
        replaceCompactedRange: async (input) => {
          observedTransactions.push({
            replacedIds: [...input.replacedMessageIds],
            summaryId: input.summary.id,
          });
          return sqliteStore.replaceCompactedRange(input);
        },
      };

      const compact = createCompactionPolicy({
        schema: SummarySchema,
        measure: charSize,
        threshold: () => charSize(before.messages) - 20,
        keepRecentTurns: [1],
        summarize: () => ({
          summary: { summary: 'atomic summary' },
          finishReason: 'stop',
        }),
        createSummaryMessage: ({ conversationId, summary }) =>
          makeSummaryMessage(conversationId, 'atomic-sum-1', summary.summary),
      });

      // Induce a real database failure on the summary insert inside the transaction:
      // the DELETE of replaced messages in the same transaction must roll back completely.
      database.exec(`
        CREATE TRIGGER fail_atomic_summary_insert
        BEFORE INSERT ON stitchkit_agent_runtime_messages
        WHEN NEW.id = 'atomic-sum-1'
        BEGIN
          SELECT RAISE(ABORT, 'induced sqlite rollback on summary insert');
        END;
      `);
      try {
        await expect(
          compact({ conversationId: 'conversation-1', store: observedStore, signal }),
        ).rejects.toThrow('induced sqlite rollback on summary insert');
      } finally {
        database.exec('DROP TRIGGER IF EXISTS fail_atomic_summary_insert;');
      }
      expect(await sqliteStore.loadSnapshot('conversation-1')).toEqual(before);

      observedTransactions.length = 0;
      const applied = await compact({
        conversationId: 'conversation-1',
        store: observedStore,
        signal,
      });
      expect(applied.outcome).toBe('applied');
      expect(observedTransactions).toEqual([
        {
          replacedIds: ['input-1', 'assistant-1', 'input-2', 'assistant-2'],
          summaryId: 'atomic-sum-1',
        },
      ]);
      const after = await sqliteStore.loadSnapshot('conversation-1');
      expect(after.messages.map((message) => message.id)).toEqual([
        'atomic-sum-1',
        'input-3',
        'assistant-3',
      ]);
    } finally {
      sqliteHandle.close();
    }
  });

  test('enabled: false refuses with AgentContextOverflowError only past overflowThreshold in threshold mode, always in manual mode, never in idle mode', async () => {
    const store = createMemoryAgentRuntimeStore();
    await appendCompletedTurn(store, 1);
    await appendCompletedTurn(store, 2);
    const currentSize = charSize((await store.loadSnapshot('conversation-1')).messages);
    let summarizeCalls = 0;

    const makeDisabledPolicy = (overflowLimit: number) =>
      createCompactionPolicy({
        schema: SummarySchema,
        measure: charSize,
        threshold: () => Math.max(1, currentSize - 50),
        overflowThreshold: () => overflowLimit,
        overflowMessage: 'Custom overflow refusal',
        enabled: false,
        summarize: () => {
          summarizeCalls += 1;
          return { summary: 'never called' };
        },
        createSummaryMessage: ({ conversationId, summary }) =>
          makeSummaryMessage(conversationId, 'never', summary.summary),
      });

    // Between threshold and overflowThreshold: threshold mode does nothing.
    const withinOverflow = await makeDisabledPolicy(currentSize + 500)({
      conversationId: 'conversation-1',
      store,
      signal,
    });
    expect(withinOverflow.outcome).toBe('not_needed');

    // Past overflowThreshold: threshold mode throws AgentContextOverflowError with custom overflowMessage.
    await expect(
      makeDisabledPolicy(currentSize - 10)({
        conversationId: 'conversation-1',
        store,
        signal,
      }),
    ).rejects.toThrow('Custom overflow refusal');

    // Manual mode refuses immediately when disabled.
    await expect(
      makeDisabledPolicy(currentSize + 500)({
        conversationId: 'conversation-1',
        store,
        signal,
        mode: 'manual',
      }),
    ).rejects.toThrow(AgentContextOverflowError);

    // Idle mode quietly skips when disabled.
    const idleResult = await makeDisabledPolicy(currentSize - 10)({
      conversationId: 'conversation-1',
      store,
      signal,
      mode: 'idle',
    });
    expect(idleResult.outcome).toBe('not_needed');
    expect(summarizeCalls).toBe(0);
  });

  test('idle mode respects active runs, minNonSummaryMessages, and minGain', async () => {
    // 1. Active run blocks idle compaction.
    const { store: busyStore } = oneHugeTurnConversation({ question: 'running' });
    let summarizeCalls = 0;
    const idlePolicy = (minGain: number, minNonSummaryMessages = 2) =>
      createCompactionPolicy({
        schema: SummarySchema,
        measure: charSize,
        threshold: () => 10_000,
        manualKeepRecentTurns: [1, 0],
        minNonSummaryMessages,
        minGain,
        summarize: () => {
          summarizeCalls += 1;
          return { summary: { summary: 'idle summary' }, finishReason: 'stop' };
        },
        createSummaryMessage: ({ conversationId, summary }) =>
          makeSummaryMessage(
            conversationId,
            `idle-sum-${summarizeCalls}`,
            summary.summary,
          ),
      });

    const skippedBusy = await idlePolicy(10)({
      conversationId: 'conversation-1',
      store: busyStore,
      signal,
      mode: 'idle',
    });
    expect(skippedBusy.outcome).toBe('not_needed');
    expect(summarizeCalls).toBe(0);

    // 2. Idle conversation below minNonSummaryMessages skips.
    const smallStore = createMemoryAgentRuntimeStore();
    await appendCompletedTurn(smallStore, 1);
    const skippedFew = await idlePolicy(
      10,
      4,
    )({
      conversationId: 'conversation-1',
      store: smallStore,
      signal,
      mode: 'idle',
    });
    expect(skippedFew.outcome).toBe('nothing_eligible');
    expect(summarizeCalls).toBe(0);

    // 3. Idle conversation below minGain skips, at/above minGain compacts.
    const skippedLowGain = await idlePolicy(10_000)({
      conversationId: 'conversation-1',
      store: smallStore,
      signal,
      mode: 'idle',
    });
    expect(skippedLowGain.outcome).toBe('not_needed');
    expect(summarizeCalls).toBe(0);

    const appliedIdle = await idlePolicy(10)({
      conversationId: 'conversation-1',
      store: smallStore,
      signal,
      mode: 'idle',
    });
    expect(appliedIdle.outcome).toBe('applied');
    expect(appliedIdle.mode).toBe('idle');
    expect(summarizeCalls).toBe(1);
  });

  test('boundCompactionToolResults discloses omitted tool-result size with preview and toolResultBounds option controls boundedMessages', async () => {
    const bigPayload = 'X'.repeat(200);
    const shortPayload = 'short';
    const messageWithTools = AgentMessageSchema.parse({
      schemaVersion: 1,
      id: 'tool-msg',
      conversationId: 'conversation-1',
      runId: 'run-tool',
      role: 'assistant',
      status: 'completed',
      parts: [
        { type: 'text', text: 'Inspecting output' },
        {
          type: 'tool-call',
          callId: 'c1',
          toolName: 'read_log',
          input: {},
        },
        {
          type: 'tool-result',
          callId: 'c1',
          toolName: 'read_log',
          outcome: 'success',
          output: bigPayload,
        },
        {
          type: 'tool-call',
          callId: 'c2',
          toolName: 'ping',
          input: {},
        },
        {
          type: 'tool-result',
          callId: 'c2',
          toolName: 'ping',
          outcome: 'success',
          output: shortPayload,
        },
      ],
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    const bounded = boundCompactionToolResults([messageWithTools], {
      maxChars: 50,
      previewChars: 12,
    });
    const boundedPart = bounded[0]?.parts[2];
    expect(boundedPart?.type).toBe('tool-result');
    if (boundedPart?.type === 'tool-result') {
      expect(boundedPart.output).toEqual({
        omitted: true,
        totalChars: 200,
        preview: 'X'.repeat(12),
      });
    }
    const shortPart = bounded[0]?.parts[4];
    expect(shortPart?.type === 'tool-result' ? shortPart.output : undefined).toBe(
      'short',
    );
    // Original message was not mutated.
    expect(
      messageWithTools.parts[2]?.type === 'tool-result'
        ? messageWithTools.parts[2].output
        : undefined,
    ).toBe(bigPayload);

    // Inside createCompactionPolicy: toolResultBounds vs toolResultBounds: false.
    const store = createMemoryAgentRuntimeStore();
    await appendCustomTurn(store, {
      idempotencyKey: 'tool-turn',
      runId: 'run-tool',
      user: makeMessage('u-tool', 'user', 'Check log'),
      assistant: messageWithTools,
    });

    const seenBoundedOutputs: unknown[] = [];
    const policyBounded = createCompactionPolicy({
      schema: SummarySchema,
      measure: charSize,
      threshold: () => 1,
      keepRecentTurns: [0],
      toolResultBounds: { maxChars: 50, previewChars: 10 },
      summarize: ({ boundedMessages }) => {
        const part = boundedMessages.find((m) => m.id === 'tool-msg')?.parts[2];
        seenBoundedOutputs.push(part?.type === 'tool-result' ? part.output : undefined);
        return { summary: { summary: 'done' }, finishReason: 'stop' };
      },
      createSummaryMessage: ({ conversationId, summary }) =>
        makeSummaryMessage(conversationId, 'sum-b', summary.summary),
    });
    await policyBounded({ conversationId: 'conversation-1', store, signal });
    expect(seenBoundedOutputs[0]).toEqual({
      omitted: true,
      totalChars: 200,
      preview: 'X'.repeat(10),
    });

    // toolResultBounds: false passes full output untouched.
    const rawStore = createMemoryAgentRuntimeStore();
    await appendCustomTurn(rawStore, {
      idempotencyKey: 'tool-turn-raw',
      runId: 'run-tool',
      user: makeMessage('u-tool', 'user', 'Check log'),
      assistant: messageWithTools,
    });
    const seenRawOutputs: unknown[] = [];
    const policyUnbounded = createCompactionPolicy({
      schema: SummarySchema,
      measure: charSize,
      threshold: () => 1,
      keepRecentTurns: [0],
      toolResultBounds: false,
      summarize: ({ boundedMessages }) => {
        const part = boundedMessages.find((m) => m.id === 'tool-msg')?.parts[2];
        seenRawOutputs.push(part?.type === 'tool-result' ? part.output : undefined);
        return { summary: { summary: 'done' }, finishReason: 'stop' };
      },
      createSummaryMessage: ({ conversationId, summary }) =>
        makeSummaryMessage(conversationId, 'sum-raw', summary.summary),
    });
    await policyUnbounded({ conversationId: 'conversation-1', store: rawStore, signal });
    expect(seenRawOutputs[0]).toBe(bigPayload);

    // Negative control: previewChars > maxChars is refused.
    expect(() =>
      boundCompactionToolResults([messageWithTools], { maxChars: 10, previewChars: 20 }),
    ).toThrow(RangeError);
  });

  test('createCompactionPolicy integrates with createAgentRuntime, records compaction spend, and preserves narrow CONTEXT/TOOLS inference', async () => {
    const store = createMemoryAgentRuntimeStore();
    await appendCompletedTurn(store, 1);
    await appendCompletedTurn(store, 2);
    await appendCompletedTurn(store, 3);

    const spendFacts: AgentStepSpend[] = [];
    const seenContexts: string[] = [];
    let summarySeq = 0;

    const compact = createCompactionPolicy({
      schema: SummarySchema,
      measure: charSize,
      threshold: () => 220,
      keepRecentTurns: [1, 0],
      summarize: () => ({
        summary: { summary: 'runtime policy summary' },
        finishReason: 'stop',
        usage: {
          inputTokens: { value: 40, provenance: 'provider-reported' },
          outputTokens: { value: 12, provenance: 'provider-reported' },
        },
      }),
      createSummaryMessage: ({ conversationId, summary }) => {
        summarySeq += 1;
        return makeSummaryMessage(
          conversationId,
          `sum-rt-policy-${summarySeq}`,
          summary.summary,
        );
      },
    });

    const driver = createScriptedModelDriver({
      provider: 'test',
      modelId: 'm-policy',
      steps: [
        [
          { type: 'text-delta', id: 't', delta: 'ok' },
          {
            type: 'finish',
            finishReason: 'stop',
            usage: {
              inputTokens: { value: 15, provenance: 'provider-reported' },
              outputTokens: { value: 5, provenance: 'provider-reported' },
            },
          },
        ],
      ],
    });

    const runtime = createAgentRuntime({
      protocol: defineAgentProtocol({
        context: z.object({ tenantId: z.string() }),
        inputMetadata: z.object({}),
      }),
      store,
      models: {
        resolve: ({ context }) => {
          seenContexts.push(context.tenantId);
          return {
            descriptor: {
              provider: 'test',
              modelId: 'm-policy',
              contextWindow: 32_000,
              capabilities: [],
            },
            driver,
          };
        },
      },
      prompt: () => ({
        instructions: 'sys',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: () => ({
        lookup: defineAgentTool({
          description: 'lookup',
          input: z.object({ key: z.string() }),
          execute: async ({ key }) => key,
        }),
      }),
      history: { compact },
      onStepSpend: (fact) => {
        spendFacts.push(fact);
      },
    });

    const result = await runtime.submit({
      conversationId: 'conversation-1',
      idempotencyKey: 'k-policy-rt',
      context: { tenantId: 'acme' },
      parts: [{ type: 'text', text: 'next' }],
      metadata: {},
    }).result;
    await runtime.close();

    expect(result.reason).toBe('success');
    expect(seenContexts).toEqual(['acme']);
    expect(spendFacts.map((fact) => fact.phase)).toEqual(['compaction', 'step']);
    expect(result.run.usage?.inputTokens).toEqual({ value: 55, provenance: 'computed' });
    expect(result.run.usage?.outputTokens).toEqual({ value: 17, provenance: 'computed' });
  });
});
