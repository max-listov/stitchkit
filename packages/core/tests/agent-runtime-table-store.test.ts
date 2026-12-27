import { describe, expect, test } from 'bun:test';
import {
  AgentMessageSchema,
  type AgentRun,
  AgentRunSchema,
  AgentStoreSeqConflictError,
  type AgentTableHistoryPort,
  type AgentTableStorePort,
  base64UrlAgentPayloadCodec,
  base64UrlAgentRecordIdCodec,
  createAgentStoreTransactionRunner,
  createTableAgentHistory,
  createTableAgentRuntimeStore,
  createTableAgentRuntimeStoreDriver,
  deriveAgentMessageStatus,
  jsonStringAgentPayloadCodec,
} from '../src/entrypoints/agent-runtime';
import {
  isRetryablePostgresConflict,
  postgresErrorState,
} from '../src/entrypoints/agent-runtime/postgres';
import { runAgentStoreConformance } from '../src/entrypoints/agent-runtime/testing';

interface AutoincrementMessageRow {
  id: string;
  conversationId: string;
  seq: number;
  message: ReturnType<typeof AgentMessageSchema.parse>;
}

interface PositionedMessageRow {
  rowId: number;
  id: string;
  runtimeId: string;
  conversationId: string;
  seq: number;
  runtimePosition: number | null;
  runtimeActive: boolean;
  runtimePayload: string;
}

interface FakeTx {
  readonly id: number;
  readonly access: 'read' | 'write';
}

function createAutoincrementTableStore() {
  const heads = new Map<string, number>();
  const runs = new Map<
    string,
    {
      conversationId: string;
      runId: string;
      assistantMessageId: string;
      state: AgentRun['state'];
      createdAt: Date;
      run: unknown;
      terminalAssistant: unknown;
    }
  >();
  const admissions = new Map<
    string,
    {
      conversationId: string;
      idempotencyKey: string;
      inputMessageId: string;
      runId: string;
      assistantMessageId: string;
      input: unknown;
    }
  >();
  const seeds = new Map<string, { receipt: unknown }>();
  const events: Array<{
    conversationId: string;
    seq: number;
    eventId: string;
    schemaVersion: number;
    kind: string;
    occurredAt: Date;
    ignorable: boolean;
    payload: unknown;
  }> = [];
  let messageSeq = 0;
  const messages = new Map<string, AutoincrementMessageRow>();

  const lockCalls: Array<{ txId: number; conversationId: string }> = [];
  const activeLocks = new Map<string, Promise<void>>();
  const txReleases = new WeakMap<FakeTx, Array<() => void>>();
  let txCounter = 0;
  let commitConflictArmed = false;

  const runner = createAgentStoreTransactionRunner<FakeTx>({
    open: async (work, { access }) => {
      const tx: FakeTx = { id: ++txCounter, access };
      const releases: Array<() => void> = [];
      txReleases.set(tx, releases);
      try {
        if (access === 'write' && commitConflictArmed) {
          commitConflictArmed = false;
          throw Object.assign(new Error('TransactionWriteConflict'), {
            name: 'DriverAdapterError',
            cause: { kind: 'TransactionWriteConflict', originalCode: '40001' },
          });
        }
        return await work(tx);
      } finally {
        for (const release of releases) release();
      }
    },
    isRetryable: isRetryablePostgresConflict,
    firstPauseMs: 1,
    lastPauseMs: 4,
    lockConversation: async (tx, conversationId) => {
      lockCalls.push({ txId: tx.id, conversationId });
      while (activeLocks.has(conversationId)) {
        await activeLocks.get(conversationId);
      }
      let releaseLock: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      activeLocks.set(conversationId, held);
      txReleases.get(tx)?.push(() => {
        if (activeLocks.get(conversationId) === held) {
          activeLocks.delete(conversationId);
        }
        releaseLock();
      });
    },
  });

  const historyPort: AgentTableHistoryPort<FakeTx, string> = {
    insertStrategy: 'shift-prefix-down',
    load: async (_tx, conversationId) =>
      [...messages.values()]
        .filter((row) => row.conversationId === conversationId)
        .sort((left, right) => left.seq - right.seq)
        .map((row) => row.message),
    hasMessage: async (_tx, { conversationId, messageId }) => {
      const row = messages.get(messageId);
      return row !== undefined && row.conversationId === conversationId;
    },
    hasCompactedMessage: async (_tx, { conversationId, messageId }) =>
      events.some((event) => {
        if (
          event.conversationId !== conversationId ||
          event.kind !== 'runtime/transition'
        )
          return false;
        if (typeof event.payload !== 'object' || event.payload === null) return false;
        if (Reflect.get(event.payload, 'type') !== 'compact') return false;
        const input = Reflect.get(event.payload, 'input');
        if (typeof input !== 'object' || input === null) return false;
        const replaced = Reflect.get(input, 'replacedMessageIds');
        return Array.isArray(replaced) && replaced.includes(messageId);
      }),
    findExisting: async (_tx, { conversationId, messageId }) => {
      const row = messages.get(messageId);
      return row && row.conversationId === conversationId ? row.id : undefined;
    },
    admit: async (_tx, message) => {
      messages.set(message.id, {
        id: message.id,
        conversationId: message.conversationId,
        seq: ++messageSeq,
        message,
      });
    },
    upsertAssistant: async (_tx, message) => {
      const existing = messages.get(message.id);
      messages.set(message.id, {
        id: message.id,
        conversationId: message.conversationId,
        seq: existing?.seq ?? ++messageSeq,
        message,
      });
    },
    minPosition: async (_tx, conversationId) => {
      const seqs = [...messages.values()]
        .filter((row) => row.conversationId === conversationId)
        .map((row) => row.seq);
      return seqs.length > 0 ? Math.min(...seqs) : undefined;
    },
    insertSeed: async (_tx, { message, position }) => {
      messages.set(message.id, {
        id: message.id,
        conversationId: message.conversationId,
        seq: position,
        message,
      });
    },
    updateExisting: async (_tx, { existing, message }) => {
      const row = messages.get(existing);
      if (!row) throw new Error('Missing existing message');
      messages.set(existing, { ...row, message });
    },
    findActivePosition: async (_tx, { conversationId, messageId }) => {
      const row = messages.get(messageId);
      return row && row.conversationId === conversationId ? row.seq : undefined;
    },
    shiftPositions: async (_tx, { conversationId, anchorPosition, direction }) => {
      if (direction !== 'prefix-down')
        throw new Error(`Unexpected direction ${direction}`);
      for (const row of messages.values()) {
        if (row.conversationId === conversationId && row.seq < anchorPosition) {
          row.seq -= 1;
        }
      }
    },
    insertSettled: async (_tx, { message, position }) => {
      messages.set(message.id, {
        id: message.id,
        conversationId: message.conversationId,
        seq: position ?? ++messageSeq,
        message,
      });
    },
    findActiveRange: async (_tx, { conversationId, messageIds }) => {
      const wanted = new Set(messageIds);
      return [...messages.values()]
        .filter((row) => row.conversationId === conversationId && wanted.has(row.id))
        .sort((left, right) => left.seq - right.seq)
        .map((row) => ({ id: row.id, position: row.seq }));
    },
    replaceRange: async (_tx, { replacedIds, summary, summaryPosition }) => {
      for (const id of replacedIds) messages.delete(id);
      messages.set(summary.id, {
        id: summary.id,
        conversationId: summary.conversationId,
        seq: summaryPosition,
        message: summary,
      });
    },
  };

  const port: AgentTableStorePort<FakeTx> = {
    transaction: runner.run,
    lockConversation: runner.lock,
    head: {
      load: async (_tx, conversationId) => heads.get(conversationId),
      compareAndSwap: async (_tx, { conversationId, expectedVersion, nextVersion }) => {
        const current = heads.get(conversationId) ?? 0;
        if (current !== expectedVersion) return false;
        heads.set(conversationId, nextVersion);
        return true;
      },
    },
    runs: {
      load: async (_tx, { conversationId, runId }) =>
        runs.get(`${conversationId}:${runId}`),
      loadByAssistantMessageId: async (_tx, { conversationId, assistantMessageId }) =>
        [...runs.values()].find(
          (row) =>
            row.conversationId === conversationId &&
            row.assistantMessageId === assistantMessageId,
        ),
      loadMany: async (_tx, { conversationId, runIds }) =>
        runIds
          .map((runId) => runs.get(`${conversationId}:${runId}`))
          .filter((row): row is NonNullable<typeof row> => row !== undefined),
      listActive: async (_tx, { conversationId, states }) =>
        [...runs.values()].filter(
          (row) => row.conversationId === conversationId && states.includes(row.state),
        ),
      save: async (_tx, row) => {
        runs.set(`${row.conversationId}:${row.runId}`, row);
      },
      scanActive: async ({ cursor, states, limit }) =>
        [...runs.values()]
          .filter((row) => states.includes(row.state))
          .filter(
            (row) =>
              !cursor ||
              row.conversationId > cursor.conversationId ||
              (row.conversationId === cursor.conversationId && row.runId > cursor.runId),
          )
          .sort(
            (left, right) =>
              left.conversationId.localeCompare(right.conversationId) ||
              left.runId.localeCompare(right.runId),
          )
          .slice(0, limit)
          .map((row) => ({ conversationId: row.conversationId, run: row.run })),
    },
    admissions: {
      load: async (_tx, { conversationId, idempotencyKey }) =>
        admissions.get(`${conversationId}:${idempotencyKey}`),
      loadByInputMessageId: async (_tx, { conversationId, inputMessageId }) =>
        [...admissions.values()].find(
          (row) =>
            row.conversationId === conversationId &&
            row.inputMessageId === inputMessageId,
        ),
      create: async (_tx, row) => {
        admissions.set(`${row.conversationId}:${row.idempotencyKey}`, row);
      },
    },
    seeds: {
      load: async (_tx, { conversationId, seedKey }) =>
        seeds.get(`${conversationId}:${seedKey}`),
      create: async (_tx, row) => {
        seeds.set(`${row.conversationId}:${row.seedKey}`, { receipt: row.receipt });
      },
    },
    events: {
      maxSeq: async (_tx, conversationId) => {
        const seqs = events
          .filter((event) => event.conversationId === conversationId)
          .map((event) => event.seq);
        return seqs.length > 0 ? Math.max(...seqs) : 0;
      },
      insert: async (_tx, row) => {
        if (
          events.some(
            (event) =>
              event.conversationId === row.conversationId && event.seq === row.seq,
          )
        ) {
          throw Object.assign(new Error('Unique constraint failed on seq'), {
            code: 'P2002',
          });
        }
        events.push({
          conversationId: row.conversationId,
          seq: row.seq,
          eventId: row.eventId,
          schemaVersion: row.schemaVersion,
          kind: row.kind,
          occurredAt: row.occurredAt,
          ignorable: row.ignorable,
          payload: row.payload,
        });
      },
      list: async (_tx, { conversationId, fromSeq, toSeq, limit }) =>
        events
          .filter(
            (event) =>
              event.conversationId === conversationId &&
              (fromSeq === undefined || event.seq >= fromSeq) &&
              (toSeq === undefined || event.seq <= toSeq),
          )
          .sort((left, right) => left.seq - right.seq)
          .slice(0, limit),
      find: async (_tx, { conversationId, eventId }) =>
        events.find(
          (event) => event.conversationId === conversationId && event.eventId === eventId,
        ),
    },
    history: createTableAgentHistory(historyPort),
  };

  return {
    store: createTableAgentRuntimeStore(port),
    driver: createTableAgentRuntimeStoreDriver(port),
    runner,
    messages,
    lockCalls,
    armCommitConflict: () => {
      commitConflictArmed = true;
    },
    seedLegacyRow: (row: AutoincrementMessageRow) => {
      messageSeq = Math.max(messageSeq, row.seq);
      messages.set(row.id, row);
    },
  };
}

function createEncodedPositionedTableStore() {
  const heads = new Map<string, number>();
  const runs = new Map<
    string,
    {
      conversationId: string;
      runId: string;
      assistantMessageId: string;
      state: AgentRun['state'];
      createdAt: Date;
      run: string;
      terminalAssistant: string | null;
    }
  >();
  const admissions = new Map<
    string,
    {
      conversationId: string;
      idempotencyKey: string;
      inputMessageId: string;
      runId: string;
      assistantMessageId: string;
      input: string;
    }
  >();
  const seeds = new Map<string, { messageIds: readonly string[] }>();
  const events: Array<{
    conversationId: string;
    seq: number;
    eventId: string;
    schemaVersion: number;
    kind: string;
    occurredAt: string;
    ignorable: boolean;
    payload: string;
  }> = [];
  let seqCounter = 0;
  let rowCounter = 0;
  const rows: PositionedMessageRow[] = [];

  const posOf = (row: PositionedMessageRow) => row.runtimePosition ?? row.seq;
  let txCounter = 0;
  let commitConflictArmed = false;
  let activeWriter = false;

  const runner = createAgentStoreTransactionRunner<FakeTx>({
    open: async (work, { access }) => {
      const tx: FakeTx = { id: ++txCounter, access };
      if (access === 'write') {
        if (activeWriter) {
          throw Object.assign(new Error('could not serialize access'), { code: '40001' });
        }
        activeWriter = true;
      }
      try {
        if (access === 'write' && commitConflictArmed) {
          commitConflictArmed = false;
          throw Object.assign(new Error('could not serialize access'), { code: '40001' });
        }
        return await work(tx);
      } finally {
        if (access === 'write') activeWriter = false;
      }
    },
    firstPauseMs: 1,
    lastPauseMs: 4,
  });

  const historyPort: AgentTableHistoryPort<FakeTx, number> = {
    insertStrategy: 'shift-suffix-up',
    compactionAnchor: 'last',
    load: async (_tx, conversationId) =>
      rows
        .filter((row) => row.conversationId === conversationId && row.runtimeActive)
        .sort((left, right) => posOf(left) - posOf(right))
        .map((row) =>
          AgentMessageSchema.parse(base64UrlAgentPayloadCodec.decode(row.runtimePayload)),
        ),
    hasMessage: async (_tx, { conversationId, messageId }) => {
      const encoded = base64UrlAgentRecordIdCodec.encode(messageId);
      return rows.some(
        (row) =>
          row.conversationId === conversationId &&
          (row.runtimeId === encoded || row.id === messageId),
      );
    },
    findExisting: async (_tx, { conversationId, messageId }) => {
      const encoded = base64UrlAgentRecordIdCodec.encode(messageId);
      return rows.find(
        (row) => row.conversationId === conversationId && row.runtimeId === encoded,
      )?.rowId;
    },
    admit: async (_tx, message) => {
      const activePositions = rows
        .filter(
          (row) => row.conversationId === message.conversationId && row.runtimeActive,
        )
        .map(posOf);
      rows.push({
        rowId: ++rowCounter,
        id: `row-${rowCounter}`,
        runtimeId: base64UrlAgentRecordIdCodec.encode(message.id),
        conversationId: message.conversationId,
        seq: ++seqCounter,
        runtimePosition: Math.max(-1, ...activePositions) + 1,
        runtimeActive: true,
        runtimePayload: base64UrlAgentPayloadCodec.encode(message),
      });
    },
    upsertAssistant: async (_tx, message) => {
      const encoded = base64UrlAgentRecordIdCodec.encode(message.id);
      const existing = rows.find(
        (row) =>
          row.conversationId === message.conversationId && row.runtimeId === encoded,
      );
      if (existing) {
        existing.runtimePayload = base64UrlAgentPayloadCodec.encode(message);
        existing.runtimeActive = true;
        return;
      }
      const activePositions = rows
        .filter(
          (row) => row.conversationId === message.conversationId && row.runtimeActive,
        )
        .map(posOf);
      rows.push({
        rowId: ++rowCounter,
        id: `row-${rowCounter}`,
        runtimeId: encoded,
        conversationId: message.conversationId,
        seq: ++seqCounter,
        runtimePosition: Math.max(-1, ...activePositions) + 1,
        runtimeActive: true,
        runtimePayload: base64UrlAgentPayloadCodec.encode(message),
      });
    },
    minPosition: async (_tx, conversationId) => {
      const positions = rows
        .filter((row) => row.conversationId === conversationId)
        .map(posOf);
      return positions.length > 0 ? Math.min(...positions) : undefined;
    },
    insertSeed: async (_tx, { message, position }) => {
      rows.push({
        rowId: ++rowCounter,
        id: `row-${rowCounter}`,
        runtimeId: base64UrlAgentRecordIdCodec.encode(message.id),
        conversationId: message.conversationId,
        seq: ++seqCounter,
        runtimePosition: position,
        runtimeActive: true,
        runtimePayload: base64UrlAgentPayloadCodec.encode(message),
      });
    },
    updateExisting: async (_tx, { existing, message }) => {
      const row = rows.find((item) => item.rowId === existing);
      if (!row) throw new Error('Missing existing row');
      row.runtimePayload = base64UrlAgentPayloadCodec.encode(message);
      row.runtimeActive = true;
    },
    findActivePosition: async (_tx, { conversationId, messageId }) => {
      const encoded = base64UrlAgentRecordIdCodec.encode(messageId);
      const row = rows.find(
        (item) =>
          item.conversationId === conversationId &&
          item.runtimeActive &&
          (item.runtimeId === encoded || item.id === messageId),
      );
      return row ? posOf(row) : undefined;
    },
    shiftPositions: async (_tx, { conversationId, anchorPosition, direction }) => {
      if (direction !== 'suffix-up') throw new Error(`Unexpected direction ${direction}`);
      for (const row of rows) {
        if (row.conversationId === conversationId && posOf(row) >= anchorPosition) {
          row.runtimePosition = posOf(row) + 1;
        }
      }
    },
    insertSettled: async (_tx, { message, position }) => {
      const activePositions = rows
        .filter(
          (row) => row.conversationId === message.conversationId && row.runtimeActive,
        )
        .map(posOf);
      rows.push({
        rowId: ++rowCounter,
        id: `row-${rowCounter}`,
        runtimeId: base64UrlAgentRecordIdCodec.encode(message.id),
        conversationId: message.conversationId,
        seq: ++seqCounter,
        runtimePosition: position ?? Math.max(-1, ...activePositions) + 1,
        runtimeActive: true,
        runtimePayload: base64UrlAgentPayloadCodec.encode(message),
      });
    },
    findActiveRange: async (_tx, { conversationId, messageIds }) => {
      const encoded = new Set(messageIds.map(base64UrlAgentRecordIdCodec.encode));
      const raw = new Set(messageIds);
      return rows
        .filter(
          (row) =>
            row.conversationId === conversationId &&
            row.runtimeActive &&
            (encoded.has(row.runtimeId) || raw.has(row.id)),
        )
        .sort((left, right) => posOf(left) - posOf(right))
        .map((row) => ({
          id: base64UrlAgentRecordIdCodec.decode(row.runtimeId),
          position: posOf(row),
        }));
    },
    replaceRange: async (
      _tx,
      { conversationId, replacedIds, summary, summaryPosition },
    ) => {
      const encoded = new Set(replacedIds.map(base64UrlAgentRecordIdCodec.encode));
      for (const row of rows) {
        if (row.conversationId === conversationId && encoded.has(row.runtimeId)) {
          row.runtimeActive = false;
        }
      }
      rows.push({
        rowId: ++rowCounter,
        id: `row-${rowCounter}`,
        runtimeId: base64UrlAgentRecordIdCodec.encode(summary.id),
        conversationId,
        seq: ++seqCounter,
        runtimePosition: summaryPosition,
        runtimeActive: true,
        runtimePayload: base64UrlAgentPayloadCodec.encode(summary),
      });
    },
  };

  const port: AgentTableStorePort<FakeTx> = {
    transaction: runner.run,
    codecs: {
      recordId: base64UrlAgentRecordIdCodec,
      payload: base64UrlAgentPayloadCodec,
      eventPayload: jsonStringAgentPayloadCodec,
    },
    head: {
      load: async (_tx, conversationId) => heads.get(conversationId),
      compareAndSwap: async (_tx, { conversationId, expectedVersion, nextVersion }) => {
        const current = heads.get(conversationId) ?? 0;
        if (current !== expectedVersion) return false;
        heads.set(conversationId, nextVersion);
        return true;
      },
    },
    runs: {
      load: async (_tx, { conversationId, runId }) =>
        runs.get(`${conversationId}:${runId}`),
      loadByAssistantMessageId: async (_tx, { conversationId, assistantMessageId }) =>
        [...runs.values()].find(
          (row) =>
            row.conversationId === conversationId &&
            row.assistantMessageId === assistantMessageId,
        ),
      loadMany: async (_tx, { conversationId, runIds }) =>
        runIds
          .map((runId) => runs.get(`${conversationId}:${runId}`))
          .filter((row): row is NonNullable<typeof row> => row !== undefined),
      listActive: async (_tx, { conversationId, states }) =>
        [...runs.values()].filter(
          (row) => row.conversationId === conversationId && states.includes(row.state),
        ),
      save: async (_tx, row) => {
        runs.set(`${row.conversationId}:${row.runId}`, {
          conversationId: row.conversationId,
          runId: row.runId,
          assistantMessageId: row.assistantMessageId,
          state: row.state,
          createdAt: row.createdAt,
          run: base64UrlAgentPayloadCodec.encode(row.run),
          terminalAssistant: row.terminalAssistant
            ? base64UrlAgentPayloadCodec.encode(row.terminalAssistant)
            : null,
        });
      },
      scanActive: async ({ cursor, states, limit }) =>
        [...runs.values()]
          .filter((row) => states.includes(row.state))
          .filter(
            (row) =>
              !cursor ||
              row.conversationId > cursor.conversationId ||
              (row.conversationId === cursor.conversationId && row.runId > cursor.runId),
          )
          .sort(
            (left, right) =>
              left.conversationId.localeCompare(right.conversationId) ||
              left.runId.localeCompare(right.runId),
          )
          .slice(0, limit)
          .map((row) => ({ conversationId: row.conversationId, run: row.run })),
    },
    admissions: {
      load: async (_tx, { conversationId, idempotencyKey }) =>
        admissions.get(`${conversationId}:${idempotencyKey}`),
      loadByInputMessageId: async (_tx, { conversationId, inputMessageId }) =>
        [...admissions.values()].find(
          (row) =>
            row.conversationId === conversationId &&
            row.inputMessageId === inputMessageId,
        ),
      create: async (_tx, row) => {
        admissions.set(`${row.conversationId}:${row.idempotencyKey}`, {
          conversationId: row.conversationId,
          idempotencyKey: row.idempotencyKey,
          inputMessageId: row.inputMessageId,
          runId: row.runId,
          assistantMessageId: row.assistantMessageId,
          input: base64UrlAgentPayloadCodec.encode(row.input),
        });
      },
    },
    seeds: {
      load: async (_tx, { conversationId, seedKey }) =>
        seeds.get(`${conversationId}:${seedKey}`),
      create: async (_tx, row) => {
        seeds.set(`${row.conversationId}:${row.seedKey}`, {
          messageIds: row.messageIds,
        });
      },
    },
    events: {
      maxSeq: async (_tx, conversationId) => {
        const seqs = events
          .filter((event) => event.conversationId === conversationId)
          .map((event) => event.seq);
        return seqs.length > 0 ? Math.max(...seqs) : 0;
      },
      insert: async (_tx, row) => {
        if (
          events.some(
            (event) =>
              event.conversationId === row.conversationId && event.seq === row.seq,
          )
        ) {
          throw Object.assign(new Error('Unique constraint failed on seq'), {
            code: 'P2002',
          });
        }
        events.push({
          conversationId: row.conversationId,
          seq: row.seq,
          eventId: row.eventId,
          schemaVersion: row.schemaVersion,
          kind: row.kind,
          occurredAt: row.occurredAtIso,
          ignorable: row.ignorable,
          payload: jsonStringAgentPayloadCodec.encode(row.payload),
        });
      },
      list: async (_tx, { conversationId, fromSeq, toSeq, limit }) =>
        events
          .filter(
            (event) =>
              event.conversationId === conversationId &&
              (fromSeq === undefined || event.seq >= fromSeq) &&
              (toSeq === undefined || event.seq <= toSeq),
          )
          .sort((left, right) => left.seq - right.seq)
          .slice(0, limit),
      find: async (_tx, { conversationId, eventId }) =>
        events.find(
          (event) => event.conversationId === conversationId && event.eventId === eventId,
        ),
    },
    history: createTableAgentHistory(historyPort),
  };

  return {
    store: createTableAgentRuntimeStore(port),
    rows,
    armCommitConflict: () => {
      commitConflictArmed = true;
    },
  };
}

describe('table-backed agent runtime store port', () => {
  test('autoincrement + locked + JSON table adapter passes full conformance including concurrent writers', async () => {
    const fixture = createAutoincrementTableStore();
    await runAgentStoreConformance({
      createStore: () => fixture.store,
      capabilities: {
        branch: true,
        planBranch: true,
        archive: false,
        historyRestore: false,
      },
      commitConflict: { arm: fixture.armCommitConflict },
    });
  });

  test('base64url + positioned + soft-compacted table adapter passes full conformance including branching', async () => {
    const fixture = createEncodedPositionedTableStore();
    await runAgentStoreConformance({
      createStore: () => fixture.store,
      capabilities: {
        branch: true,
        planBranch: true,
        archive: false,
        historyRestore: false,
      },
      commitConflict: { arm: fixture.armCommitConflict },
    });
  });

  test('transaction runner locks once per write transaction, skips read locks, and retries conflicts up to maxAttempts', async () => {
    const locks: Array<{ tx: number; id: string }> = [];
    const exhausted: Array<{ access: string; attempts: number; maxAttempts: number }> =
      [];
    let txSeq = 0;

    const runner = createAgentStoreTransactionRunner<{ id: number }>({
      open: async (work) => work({ id: ++txSeq }),
      lockConversation: async (tx, id) => {
        locks.push({ tx: tx.id, id });
      },
      maxAttempts: 4,
      firstPauseMs: 1,
      lastPauseMs: 2,
      onRetriesExhausted: (info) => {
        exhausted.push({
          access: info.access,
          attempts: info.attempts,
          maxAttempts: info.maxAttempts,
        });
      },
    });

    await runner.run(async (tx) => {
      await Promise.all([
        runner.lock(tx, 'conv-1'),
        runner.lock(tx, 'conv-1'),
        runner.lock(tx, 'conv-2'),
      ]);
    });
    expect(locks).toEqual([
      { tx: 1, id: 'conv-1' },
      { tx: 1, id: 'conv-2' },
    ]);

    await runner.run(
      async (tx) => {
        await runner.lock(tx, 'conv-1');
      },
      { access: 'read' },
    );
    expect(locks).toHaveLength(2);

    let seqAttempts = 0;
    const recovered = await runner.run(async () => {
      seqAttempts += 1;
      if (seqAttempts < 3) throw new AgentStoreSeqConflictError('seq collision');
      return 'ok';
    });
    expect(recovered).toBe('ok');
    expect(seqAttempts).toBe(3);

    let nonRetryableAttempts = 0;
    await expect(
      runner.run(async () => {
        nonRetryableAttempts += 1;
        throw new Error('ConnectionClosed');
      }),
    ).rejects.toThrow('ConnectionClosed');
    expect(nonRetryableAttempts).toBe(1);

    let conflictAttempts = 0;
    await expect(
      runner.run(async () => {
        conflictAttempts += 1;
        throw Object.assign(new Error('write conflict'), { code: 'P2034' });
      }),
    ).rejects.toThrow('write conflict');
    expect(conflictAttempts).toBe(4);
    expect(exhausted).toEqual([{ access: 'write', attempts: 4, maxAttempts: 4 }]);
  });

  test('transaction runner validates maxAttempts, firstPauseMs, lastPauseMs, and custom isRetryable', async () => {
    expect(() =>
      createAgentStoreTransactionRunner({
        open: async (work) => work({}),
        maxAttempts: 0,
      }),
    ).toThrow(/maxAttempts/);
    expect(() =>
      createAgentStoreTransactionRunner({
        open: async (work) => work({}),
        firstPauseMs: -1,
      }),
    ).toThrow(/firstPauseMs/);
    expect(() =>
      createAgentStoreTransactionRunner({
        open: async (work) => work({}),
        firstPauseMs: 50,
        lastPauseMs: 10,
      }),
    ).toThrow(/lastPauseMs/);

    let attempts = 0;
    const custom = createAgentStoreTransactionRunner({
      open: async (work) => work({}),
      maxAttempts: 3,
      firstPauseMs: 1,
      lastPauseMs: 1,
      isRetryable: (error) =>
        error instanceof Error && error.message === 'custom-transient',
    });
    const value = await custom.run(async () => {
      attempts += 1;
      if (attempts < 2) throw new Error('custom-transient');
      return 42;
    });
    expect(value).toBe(42);
    expect(attempts).toBe(2);
  });

  test('exports postgresErrorState and isRetryablePostgresConflict for Postgres and Prisma adapters', () => {
    expect(postgresErrorState({ errno: '40001' })).toBe('40001');
    expect(
      postgresErrorState({
        code: 'P2010',
        message: 'Raw query failed. Code: `40P01`. Message: deadlock detected',
      }),
    ).toBe('40P01');
    expect(
      isRetryablePostgresConflict({
        meta: { driverAdapterError: { cause: { originalCode: '40001' } } },
      }),
    ).toBe(true);
    expect(isRetryablePostgresConflict({ code: 'P2034' })).toBe(true);
    expect(
      isRetryablePostgresConflict({ cause: { kind: 'TransactionWriteConflict' } }),
    ).toBe(true);
    expect(isRetryablePostgresConflict({ code: '23505' })).toBe(false);
    expect(isRetryablePostgresConflict(new Error('ConnectionClosed'))).toBe(false);
  });

  test('storage codecs and deriveAgentMessageStatus preserve values losslessly', () => {
    for (const id of ['simple', 'conv/with:special?chars#1', 'utf8-café-naïve']) {
      const encoded = base64UrlAgentRecordIdCodec.encode(id);
      expect(base64UrlAgentRecordIdCodec.decode(encoded)).toBe(id);
    }
    const sample = { nested: [1, true, null, 'résumé-über'], ok: true };
    expect(
      base64UrlAgentPayloadCodec.decode(base64UrlAgentPayloadCodec.encode(sample)),
    ).toEqual(sample);
    expect(
      jsonStringAgentPayloadCodec.decode(jsonStringAgentPayloadCodec.encode(sample)),
    ).toEqual(sample);

    expect(deriveAgentMessageStatus({ role: 'user', storedStatus: 'error' })).toBe(
      'committed',
    );
    expect(
      deriveAgentMessageStatus({
        role: 'assistant',
        storedStatus: 'streaming',
        runState: 'running',
      }),
    ).toBe('streaming');
    expect(
      deriveAgentMessageStatus({
        role: 'assistant',
        storedStatus: 'streaming',
        runState: 'failed',
      }),
    ).toBe('failed');
    expect(
      deriveAgentMessageStatus({
        role: 'assistant',
        storedStatus: 'error',
        terminalReason: 'interrupted',
      }),
    ).toBe('interrupted');
    expect(
      deriveAgentMessageStatus({ role: 'assistant', storedStatus: 'completed' }),
    ).toBe('completed');
    expect(deriveAgentMessageStatus({ role: 'assistant', runState: 'queued' })).toBe(
      'streaming',
    );
    expect(deriveAgentMessageStatus({ role: 'assistant' })).toBe('committed');
  });

  test('pre-existing legacy conversation rows open and accept new turns without data migration', async () => {
    const fixture = createAutoincrementTableStore();
    const conversationId = 'legacy-conv-1';
    const legacyUser = AgentMessageSchema.parse({
      schemaVersion: 1,
      id: 'legacy-msg-1',
      conversationId,
      role: 'user',
      status: 'committed',
      parts: [{ type: 'text', text: 'earlier question' }],
      createdAt: '2026-01-01T10:00:00.000Z',
      updatedAt: '2026-01-01T10:00:00.000Z',
    });
    const legacyAssistant = AgentMessageSchema.parse({
      schemaVersion: 1,
      id: 'legacy-msg-2',
      conversationId,
      role: 'assistant',
      status: 'completed',
      parts: [{ type: 'text', text: 'earlier answer' }],
      createdAt: '2026-01-01T10:00:05.000Z',
      updatedAt: '2026-01-01T10:00:05.000Z',
    });
    fixture.seedLegacyRow({
      id: legacyUser.id,
      conversationId,
      seq: 10,
      message: legacyUser,
    });
    fixture.seedLegacyRow({
      id: legacyAssistant.id,
      conversationId,
      seq: 20,
      message: legacyAssistant,
    });

    const before = await fixture.store.loadSnapshot(conversationId);
    expect(before.version).toBe(0);
    expect(before.messages.map((item) => item.id)).toEqual([
      'legacy-msg-1',
      'legacy-msg-2',
    ]);

    const nextInput = AgentMessageSchema.parse({
      schemaVersion: 1,
      id: 'new-msg-3',
      conversationId,
      role: 'user',
      status: 'committed',
      parts: [{ type: 'text', text: 'follow up' }],
      createdAt: '2026-01-02T10:00:00.000Z',
      updatedAt: '2026-01-02T10:00:00.000Z',
    });
    const nextRun = AgentRunSchema.parse({
      schemaVersion: 1,
      id: 'run-new-1',
      conversationId,
      inputMessageId: nextInput.id,
      inputMessageIds: [nextInput.id],
      assistantMessageId: 'asst-new-1',
      state: 'queued',
      revision: 0,
      createdAt: '2026-01-02T10:00:00.000Z',
      updatedAt: '2026-01-02T10:00:00.000Z',
    });
    const accepted = await fixture.store.acceptInputAndAssignRun({
      idempotencyKey: 'legacy-follow-up',
      input: nextInput,
      run: nextRun,
    });
    expect(accepted.outcome).toBe('applied');
    if (accepted.outcome === 'applied') {
      expect(accepted.snapshot.messages.map((item) => item.id)).toEqual([
        'legacy-msg-1',
        'legacy-msg-2',
        'new-msg-3',
      ]);
    }
  });

  test('passes through optional conversations, archive, history.restore, and custom isEventSeqConflict', async () => {
    let customSeqConflictHit = false;
    let restoreCalled = false;
    let purgeCalled = false;
    let exportCalled = false;
    const base = createAutoincrementTableStore();
    const runner = createAgentStoreTransactionRunner<FakeTx>({
      open: async (work, { access }) => work({ id: 1, access }),
      maxAttempts: 3,
      firstPauseMs: 1,
      lastPauseMs: 2,
    });
    const history = createTableAgentHistory<FakeTx>({
      insertStrategy: 'shift-prefix-down',
      load: async () => [],
      hasMessage: async () => false,
      findExisting: async () => undefined,
      admit: async () => undefined,
      upsertAssistant: async () => undefined,
      minPosition: async () => undefined,
      insertSeed: async () => undefined,
      updateExisting: async () => undefined,
      findActivePosition: async () => undefined,
      shiftPositions: async () => undefined,
      insertSettled: async () => undefined,
      findActiveRange: async () => [],
      replaceRange: async () => undefined,
      restore: async () => {
        restoreCalled = true;
      },
    });
    const events: Array<{ seq: number; eventId: string }> = [];
    const store = createTableAgentRuntimeStore<FakeTx>({
      transaction: runner.run,
      isEventSeqConflict: (error) =>
        error instanceof Error && error.message === 'CUSTOM_SEQ_COLLISION',
      head: {
        load: async () => undefined,
        compareAndSwap: async () => true,
      },
      runs: {
        load: async () => undefined,
        loadByAssistantMessageId: async () => undefined,
        loadMany: async () => [],
        listActive: async () => [],
        save: async () => undefined,
        scanActive: async () => [],
      },
      admissions: {
        load: async () => undefined,
        loadByInputMessageId: async () => undefined,
        create: async () => undefined,
      },
      seeds: {
        load: async () => undefined,
        create: async () => undefined,
      },
      events: {
        maxSeq: async () => events.length,
        insert: async (_tx, row) => {
          if (!customSeqConflictHit) {
            customSeqConflictHit = true;
            throw new Error('CUSTOM_SEQ_COLLISION');
          }
          events.push({ seq: row.seq, eventId: row.eventId });
        },
        list: async () => [],
        find: async () => undefined,
      },
      history,
      conversations: {
        isPurged: async () => false,
        remove: async () => {
          purgeCalled = true;
        },
      },
      archive: {
        export: async () => {
          exportCalled = true;
          return { projections: [], spills: [] };
        },
        import: async () => undefined,
      },
    });

    expect(store.capabilities).toEqual({
      archive: true,
      historyRestore: true,
      purge: true,
    });
    const appended = await store.appendEvent({
      conversationId: 'conv-opt',
      kind: 'state/set',
      payload: { ok: true },
    });
    expect(appended.seq).toBe(1);
    expect(customSeqConflictHit).toBe(true);
    await store.exportConversation('conv-opt');
    expect(exportCalled).toBe(true);
    await store.purgeConversation?.({ conversationId: 'conv-opt' });
    expect(purgeCalled).toBe(true);
    await history.restore?.(
      { id: 1, access: 'write' },
      { conversationId: 'conv-opt', messages: [], compactedMessageIds: [] },
    );
    expect(restoreCalled).toBe(true);
    void base;
  });
});
