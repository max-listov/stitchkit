import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { AgentMessageSchema, AgentRunSchema } from 'stitchkit/agent-runtime';
import { runAgentStoreConformance } from 'stitchkit/agent-runtime/testing';
import {
  postgresConnectionConfig,
  withSerializedPrismaTransactions,
} from 'stitchkit/postgres';
import { createPrismaAgentStoreFixture } from './adapter';
import { PrismaClient } from './generated/client';

const connectionString = process.env.AGENT_STORE_DATABASE_URL;
if (connectionString && !new URL(connectionString).pathname.startsWith('/sk_lane_')) {
  throw new Error('Prisma agent-store proof refuses a non-disposable database');
}
const fixture = connectionString
  ? createPrismaAgentStoreFixture({ connectionString })
  : undefined;

describe.skipIf(!fixture)('Prisma/PostgreSQL agent store reference', () => {
  beforeEach(async () => {
    if (!fixture) return;
    // The store's own tables, emptied between cases; the schema stays.
    await fixture.store.readEvents({ conversationId: 'warm-up', limit: 1 });
    await fixture.prisma.$executeRawUnsafe(
      `TRUNCATE ${[
        'heads',
        'runs',
        'admissions',
        'messages',
        'seeds',
        'events',
        'event_seq',
        'projections',
        'spills',
        'schedules',
        'children',
        'purged',
      ]
        .map((table) => `${fixture.prefix}_${table}`)
        .join(', ')}`,
    );
  });

  afterAll(async () => {
    await fixture?.prisma.$disconnect();
  });

  test('passes the reusable store conformance contract', async () => {
    if (!fixture) return;
    await runAgentStoreConformance({
      createStore: () => fixture.store,
      capabilities: {
        branch: true,
        planBranch: true,
        archive: true,
        historyRestore: true,
      },
      commitConflict: { arm: fixture.armCommitConflict },
    });
  });

  test('rolls state CAS back when history persistence fails', async () => {
    if (!connectionString || !fixture) return;
    const failing = createPrismaAgentStoreFixture({
      connectionString,
      failAfterHistoryApply: true,
    });
    const input = AgentMessageSchema.parse({
      schemaVersion: 1,
      id: 'rollback-input',
      conversationId: 'rollback-conversation',
      role: 'user',
      status: 'committed',
      parts: [{ type: 'text', text: 'rollback' }],
      createdAt: '2026-08-22T00:00:00.000Z',
      updatedAt: '2026-08-22T00:00:00.000Z',
    });
    const run = AgentRunSchema.parse({
      schemaVersion: 1,
      id: 'rollback-run',
      conversationId: input.conversationId,
      inputMessageIds: [input.id],
      assistantMessageId: 'rollback-assistant',
      state: 'queued',
      revision: 0,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    });
    await expect(
      failing.store.acceptInputAndAssignRun({
        idempotencyKey: 'rollback-request',
        input,
        run,
      }),
    ).rejects.toThrow('Injected failure');
    await failing.prisma.$disconnect();
    expect(await fixture.store.loadSnapshot(input.conversationId)).toMatchObject({
      version: 0,
      messages: [],
      runs: [],
    });
  });

  test('serializes competing admissions into one winner and one durable duplicate', async () => {
    if (!fixture) return;
    const makeAssignment = (suffix: string) => {
      const input = AgentMessageSchema.parse({
        schemaVersion: 1,
        id: `race-input-${suffix}`,
        conversationId: 'race-conversation',
        role: 'user',
        status: 'committed',
        parts: [{ type: 'text', text: suffix }],
        createdAt: '2026-08-22T00:00:00.000Z',
        updatedAt: '2026-08-22T00:00:00.000Z',
      });
      return {
        idempotencyKey: 'race-request',
        input,
        run: AgentRunSchema.parse({
          schemaVersion: 1,
          id: `race-run-${suffix}`,
          conversationId: input.conversationId,
          inputMessageIds: [input.id],
          assistantMessageId: `race-assistant-${suffix}`,
          state: 'queued',
          revision: 0,
          createdAt: input.createdAt,
          updatedAt: input.updatedAt,
        }),
      };
    };
    const results = await Promise.all([
      fixture.store.acceptInputAndAssignRun(makeAssignment('a')),
      fixture.store.acceptInputAndAssignRun(makeAssignment('b')),
    ]);
    expect(results.map((result) => result.outcome).sort()).toEqual([
      'applied',
      'duplicate',
    ]);
    const snapshot = await fixture.store.loadSnapshot('race-conversation');
    expect(snapshot).toMatchObject({ version: 1 });
    expect(snapshot.messages).toHaveLength(1);
    expect(snapshot.runs).toHaveLength(1);
  });

  test('serializes a terminal race and reports the current run revision', async () => {
    if (!connectionString || !fixture) return;
    const input = AgentMessageSchema.parse({
      schemaVersion: 1,
      id: 'terminal-input',
      conversationId: 'terminal-race',
      role: 'user',
      status: 'committed',
      parts: [{ type: 'text', text: 'race' }],
      createdAt: '2026-08-22T00:00:00.000Z',
      updatedAt: '2026-08-22T00:00:00.000Z',
    });
    const admitted = await fixture.store.acceptInputAndAssignRun({
      idempotencyKey: 'terminal-request',
      input,
      run: AgentRunSchema.parse({
        schemaVersion: 1,
        id: 'terminal-run',
        conversationId: input.conversationId,
        inputMessageIds: [input.id],
        assistantMessageId: 'terminal-assistant',
        state: 'queued',
        revision: 0,
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
      }),
    });
    if (admitted.outcome !== 'applied') throw new Error('fixture admission failed');
    const acquired = await fixture.store.acquireRun({
      conversationId: input.conversationId,
      runId: 'terminal-run',
      expectedRevision: 0,
      ownerId: 'terminal-owner',
    });
    if (acquired.outcome !== 'applied') throw new Error('fixture acquisition failed');
    const competing = createPrismaAgentStoreFixture({ connectionString });
    const terminal = {
      conversationId: input.conversationId,
      runId: 'terminal-run',
      expectedRevision: 1,
      ownerId: 'terminal-owner',
      reason: 'success',
      assistant: AgentMessageSchema.parse({
        schemaVersion: 1,
        id: 'terminal-assistant',
        conversationId: input.conversationId,
        runId: 'terminal-run',
        role: 'assistant',
        status: 'completed',
        parts: [{ type: 'text', text: 'done' }],
        createdAt: input.createdAt,
        updatedAt: '2026-08-22T00:00:01.000Z',
      }),
    } satisfies Parameters<typeof fixture.store.commitRunTerminal>[0];
    const results = await Promise.all([
      fixture.store.commitRunTerminal(terminal),
      competing.store.commitRunTerminal(terminal),
    ]);
    await competing.prisma.$disconnect();
    expect(results.map((result) => result.outcome).sort()).toEqual([
      'applied',
      'conflict',
    ]);
    expect(results.find((result) => result.outcome === 'conflict')).toMatchObject({
      actualVersion: 2,
    });
  });

  test('rolls compaction history and state back together', async () => {
    if (!connectionString || !fixture) return;
    const conversationId = 'compaction-rollback';
    for (const suffix of ['a', 'b']) {
      const input = AgentMessageSchema.parse({
        schemaVersion: 1,
        id: `compact-input-${suffix}`,
        conversationId,
        role: 'user',
        status: 'committed',
        parts: [{ type: 'text', text: suffix }],
        createdAt: '2026-08-22T00:00:00.000Z',
        updatedAt: '2026-08-22T00:00:00.000Z',
      });
      await fixture.store.acceptInputAndAssignRun({
        idempotencyKey: `compact-${suffix}`,
        input,
        run: AgentRunSchema.parse({
          schemaVersion: 1,
          id: `compact-run-${suffix}`,
          conversationId,
          inputMessageIds: [input.id],
          assistantMessageId: `compact-assistant-${suffix}`,
          state: 'queued',
          revision: 0,
          createdAt: input.createdAt,
          updatedAt: input.updatedAt,
        }),
      });
    }
    const before = await fixture.store.loadSnapshot(conversationId);
    const failing = createPrismaAgentStoreFixture({
      connectionString,
      failAfterHistoryApply: true,
    });
    await expect(
      failing.store.replaceCompactedRange({
        conversationId,
        expectedVersion: before.version,
        replacedMessageIds: ['compact-input-a', 'compact-input-b'],
        summary: AgentMessageSchema.parse({
          schemaVersion: 1,
          id: 'compact-summary',
          conversationId,
          role: 'summary',
          status: 'committed',
          parts: [{ type: 'text', text: 'summary' }],
          createdAt: '2026-08-22T00:00:01.000Z',
          updatedAt: '2026-08-22T00:00:01.000Z',
        }),
      }),
    ).rejects.toThrow('Injected failure');
    await failing.prisma.$disconnect();
    expect(await fixture.store.loadSnapshot(conversationId)).toEqual(before);
  });

  test('reconstructs bounded recovery after a fresh adapter process', async () => {
    if (!connectionString || !fixture) return;
    const conversationId = 'restart\u00e9conversation';
    const input = AgentMessageSchema.parse({
      schemaVersion: 1,
      id: 'restart\u00e9input',
      conversationId,
      role: 'user',
      status: 'committed',
      parts: [{ type: 'text', text: 'restart' }],
      createdAt: '2026-08-22T00:00:00.000Z',
      updatedAt: '2026-08-22T00:00:00.000Z',
    });
    await fixture.store.acceptInputAndAssignRun({
      idempotencyKey: 'restart-request',
      input,
      run: AgentRunSchema.parse({
        schemaVersion: 1,
        id: 'restart\u00e9run',
        conversationId,
        inputMessageIds: [input.id],
        assistantMessageId: 'restart\u00e9assistant',
        state: 'queued',
        revision: 0,
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
      }),
    });
    const restarted = createPrismaAgentStoreFixture({ connectionString });
    const page = await restarted.store.scanRecoverable({ limit: 1 });
    expect(page).toMatchObject({
      items: [{ conversationId, run: { id: 'restart\u00e9run', state: 'queued' } }],
    });
    expect(await restarted.store.loadSnapshot(conversationId)).toMatchObject({
      messages: [{ id: 'restart\u00e9input' }],
      runs: [{ id: 'restart\u00e9run' }],
    });
    await restarted.prisma.$disconnect();
  });

  /**
   * Bounded by an explicit budget, because what it asserts is SIZE, not speed.
   *
   * It walks 64 admissions, acquisitions, terminals and compactions — 256 real
   * transactions — and then checks that the head is one row, the active history
   * is one message and nothing is left recoverable. Under Bun's default 5 s it
   * failed at 5008 ms on a loaded machine: a size guarantee refused for a
   * timing reason nobody chose for it. On the release commit that red run
   * cannot be repaired in place, so the clock gets a number on purpose. A
   * genuinely unbounded head would still be caught — by the assertions.
   */
  test('keeps the runtime head constant-size across a long compacted conversation', async () => {
    if (!fixture) return;
    const conversationId = 'bounded-conversation';
    let previousSummaryId: string | undefined;
    for (let index = 0; index < 64; index += 1) {
      const createdAt = new Date(Date.UTC(2026, 7, 23, 0, 0, index)).toISOString();
      const input = AgentMessageSchema.parse({
        schemaVersion: 1,
        id: `bounded-input-${index}`,
        conversationId,
        role: 'user',
        status: 'committed',
        parts: [{ type: 'text', text: `${index}` }],
        createdAt,
        updatedAt: createdAt,
      });
      const run = AgentRunSchema.parse({
        schemaVersion: 1,
        id: `bounded-run-${index}`,
        conversationId,
        inputMessageIds: [input.id],
        assistantMessageId: `bounded-assistant-${index}`,
        state: 'queued',
        revision: 0,
        createdAt,
        updatedAt: createdAt,
      });
      const admitted = await fixture.store.acceptInputAndAssignRun({
        idempotencyKey: `bounded-request-${index}`,
        input,
        run,
      });
      if (admitted.outcome !== 'applied') throw new Error('bounded admission failed');
      const acquired = await fixture.store.acquireRun({
        conversationId,
        runId: run.id,
        expectedRevision: 0,
        ownerId: 'bounded-owner',
      });
      if (acquired.outcome !== 'applied') throw new Error('bounded acquisition failed');
      const terminal = await fixture.store.commitRunTerminal({
        conversationId,
        runId: run.id,
        expectedRevision: 1,
        ownerId: 'bounded-owner',
        reason: 'success',
        assistant: AgentMessageSchema.parse({
          schemaVersion: 1,
          id: run.assistantMessageId,
          conversationId,
          runId: run.id,
          role: 'assistant',
          status: 'completed',
          parts: [{ type: 'text', text: `done-${index}` }],
          createdAt,
          updatedAt: createdAt,
        }),
      });
      if (terminal.outcome !== 'applied') throw new Error('bounded terminal failed');
      const summaryId = `bounded-summary-${index}`;
      const compacted = await fixture.store.replaceCompactedRange({
        conversationId,
        expectedVersion: terminal.snapshot.version,
        replacedMessageIds: [
          ...(previousSummaryId ? [previousSummaryId] : []),
          input.id,
          run.assistantMessageId,
        ],
        summary: AgentMessageSchema.parse({
          schemaVersion: 1,
          id: summaryId,
          conversationId,
          role: 'summary',
          status: 'committed',
          parts: [{ type: 'text', text: `through-${index}` }],
          createdAt,
          updatedAt: createdAt,
        }),
      });
      if (compacted.outcome !== 'applied') throw new Error('bounded compaction failed');
      previousSummaryId = summaryId;
    }

    const [head, runCount, admissionCount, activeHistoryCount, recoverableCount] =
      await Promise.all([
        fixture.prisma.$queryRawUnsafe<{ version: number }[]>(
          `SELECT version FROM ${fixture.prefix}_heads WHERE conversation_id = $1`,
          conversationId,
        ),
        fixture.count('runs', conversationId),
        fixture.count('admissions', conversationId),
        fixture.count('messages', conversationId, 'AND active = 1'),
        fixture.count(
          'runs',
          conversationId,
          "AND state IN ('queued', 'running', 'interrupt_requested')",
        ),
      ]);
    expect(head).toEqual([{ version: 256 }]);
    expect({ runCount, admissionCount, activeHistoryCount, recoverableCount }).toEqual({
      runCount: 64,
      admissionCount: 64,
      activeHistoryCount: 1,
      recoverableCount: 0,
    });
  }, 120_000);

  test('a duplicate eventId is refused at once, not retried as a sequence collision', async () => {
    if (!connectionString || !fixture) return;
    const conversationId = `dup-${crypto.randomUUID()}`;
    await fixture.store.appendEvent({
      conversationId,
      kind: 'state/set',
      payload: { n: 1 },
    });
    const archive = await fixture.store.exportConversation(conversationId);
    // A fresh conversation id, the same event ids: refused by eventId uniqueness.
    const copied = new TextDecoder()
      .decode(archive)
      .replaceAll(conversationId, `${conversationId}-copy`);
    const startedAt = performance.now();
    await expect(
      fixture.store.importConversation(new TextEncoder().encode(copied)),
    ).rejects.toThrow(/event_id|unique constraint/i);
    // One transaction, not thirty-two serializable attempts.
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  test('withSerializedPrismaTransactions works inside PrismaClient.$transaction and across $disconnect', async () => {
    if (!connectionString) return;
    const proto = pg.Client.prototype;
    const original: (...args: unknown[]) => unknown = Reflect.get(proto, 'query');
    const busy = new WeakMap<object, number>();
    let overlaps = 0;
    let queryCount = 0;
    let serialized: PrismaClient | undefined;
    Reflect.set(proto, 'query', function (this: object, ...args: unknown[]) {
      const running = busy.get(this) ?? 0;
      if (running > 0) overlaps += 1;
      queryCount += 1;
      busy.set(this, running + 1);
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        busy.set(this, Math.max(0, (busy.get(this) ?? 1) - 1));
      };
      const last = args.at(-1);
      if (typeof last === 'function') {
        const wrappedArgs = [
          ...args.slice(0, -1),
          (...cbArgs: unknown[]) => {
            done();
            return Reflect.apply(last, undefined, cbArgs);
          },
        ];
        try {
          return Reflect.apply(original, this, wrappedArgs);
        } catch (error) {
          done();
          throw error;
        }
      }
      try {
        const result = Reflect.apply(original, this, args);
        if (result instanceof Promise) return result.finally(done);
        done();
        return result;
      } catch (error) {
        done();
        throw error;
      }
    });
    try {
      serialized = new PrismaClient({
        adapter: withSerializedPrismaTransactions(
          new PrismaPg(postgresConnectionConfig(connectionString)),
        ),
      });
      const runInTx = (client: PrismaClient) =>
        client.$transaction((tx) =>
          Promise.all(
            [1, 2, 3].map((n) =>
              tx.$queryRawUnsafe<{ n: number }[]>(
                'SELECT $1::int AS n FROM pg_sleep(0.02)',
                n,
              ),
            ),
          ),
        );
      const first = await runInTx(serialized);
      expect(first.map((rows) => rows[0]?.n)).toEqual([1, 2, 3]);
      expect(overlaps).toBe(0);

      // Reconnect after $disconnect keeps the wrapped PrismaPg operational with zero overlaps.
      await serialized.$disconnect();
      const afterReconnect = await runInTx(serialized);
      expect(afterReconnect.map((rows) => rows[0]?.n)).toEqual([1, 2, 3]);
      expect(queryCount).toBeGreaterThanOrEqual(6);
      expect(overlaps).toBe(0);
    } finally {
      Reflect.set(proto, 'query', original);
      await serialized?.$disconnect();
    }
  });
});
