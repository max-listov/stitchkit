import { z } from 'zod';
import {
  type AgentStoreEventEnvelope,
  AgentStoreEventEnvelopeSchema,
  AgentStoreEventPageSchema,
} from '../../durability/events';
import { errnoOf } from '../../internal/errno';
import { AgentMessageSchema, AgentRunSchema } from '../schemas';
import { postgresErrorState } from './postgres-transactions';
import { AgentRecoverableDescriptorSchema, AgentRecoverablePageSchema } from './store';
import { createAgentRuntimeStore } from './store-create';
import {
  ACTIVE_AGENT_RUN_STATES,
  AgentAdmissionReceiptSchema,
  AgentHistoryMutationSchema,
  AgentRuntimeHeadSchema,
  type AgentRuntimeStoreDriver,
  AgentSeedReceiptSchema,
  AgentStoredRunSchema,
} from './store-driver-contract';
import type { AgentStorageCodec } from './store-table-codec';
import type {
  AgentTableStoredAdmissionRow,
  AgentTableStoredEventRow,
  AgentTableStoredRunRow,
  AgentTableStorePort,
} from './store-table-port';
import { AgentStoreSeqConflictError } from './store-table-transaction';

const RecoveryCursorSchema = z.object({
  conversationId: z.string().min(1),
  runId: z.string().min(1),
});

interface DriverHelpers<TX> {
  readonly lock: (transaction: TX, conversationId: string) => Promise<void>;
  readonly encodeId: (value: string) => string;
  readonly decodeId: (value: string) => string;
  readonly payloadCodec: AgentStorageCodec<unknown, string> | undefined;
  readonly eventPayloadCodec: AgentStorageCodec<unknown, string> | undefined;
  readonly isSeqConflict: (error: unknown) => boolean;
}

function isDefaultUniqueViolation(error: unknown): boolean {
  if (postgresErrorState(error) === '23505') return true;
  if (errnoOf(error) === 'P2002') return true;
  if (typeof error === 'object' && error !== null) {
    const cause = Reflect.get(error, 'cause');
    if (errnoOf(cause) === 'P2002') return true;
  }
  return false;
}

function decodeStoredValue(
  codec: AgentStorageCodec<unknown, string> | undefined,
  stored: unknown,
  label: string,
): unknown {
  if (!codec) return stored;
  if (typeof stored !== 'string') {
    throw new TypeError(`Expected encoded string ${label}, received ${typeof stored}`);
  }
  return codec.decode(stored);
}

function mutationConversationId(
  mutation: ReturnType<typeof AgentHistoryMutationSchema.parse>,
): string {
  switch (mutation.type) {
    case 'admit':
      return mutation.input.conversationId;
    case 'replace-compacted-range':
      return mutation.summary.conversationId;
    case 'upsert-assistant':
    case 'seed':
    case 'insert':
      return mutation.message.conversationId;
  }
}

function formatEventRow(
  row: AgentTableStoredEventRow,
  eventPayloadCodec: AgentStorageCodec<unknown, string> | undefined,
): AgentStoreEventEnvelope {
  const occurredAt =
    row.occurredAt instanceof Date ? row.occurredAt.toISOString() : row.occurredAt;
  return AgentStoreEventEnvelopeSchema.parse({
    conversationId: row.conversationId,
    seq: row.seq,
    eventId: row.eventId,
    schemaVersion: row.schemaVersion,
    kind: row.kind,
    occurredAt,
    ...(row.ignorable && { ignorable: true as const }),
    payload: decodeStoredValue(eventPayloadCodec, row.payload, 'event payload'),
  });
}

function buildRunsAdapter<TX>(
  port: AgentTableStorePort<TX>,
  helpers: DriverHelpers<TX>,
): AgentRuntimeStoreDriver<TX>['runs'] {
  const parseStoredRun = (row: AgentTableStoredRunRow) => {
    const rawTerminal =
      row.terminalAssistant !== undefined && row.terminalAssistant !== null
        ? decodeStoredValue(
            helpers.payloadCodec,
            row.terminalAssistant,
            'terminal assistant',
          )
        : undefined;
    const terminalAssistant =
      rawTerminal !== undefined ? AgentMessageSchema.safeParse(rawTerminal) : undefined;
    return AgentStoredRunSchema.parse({
      schemaVersion: 1,
      run: AgentRunSchema.parse(
        decodeStoredValue(helpers.payloadCodec, row.run, 'run payload'),
      ),
      ...(terminalAssistant?.success && { terminalAssistant: terminalAssistant.data }),
    });
  };
  return {
    async load(transaction, input) {
      await helpers.lock(transaction, input.conversationId);
      const row = await port.runs.load(transaction, {
        conversationId: input.conversationId,
        runId: helpers.encodeId(input.runId),
      });
      return row ? parseStoredRun(row) : undefined;
    },
    async loadByAssistantMessageId(transaction, input) {
      await helpers.lock(transaction, input.conversationId);
      const row = await port.runs.loadByAssistantMessageId(transaction, {
        conversationId: input.conversationId,
        assistantMessageId: helpers.encodeId(input.assistantMessageId),
      });
      return row ? parseStoredRun(row) : undefined;
    },
    async loadMany(transaction, input) {
      await helpers.lock(transaction, input.conversationId);
      if (input.runIds.length === 0) return [];
      const rows = await port.runs.loadMany(transaction, {
        conversationId: input.conversationId,
        runIds: input.runIds.map(helpers.encodeId),
      });
      return rows.map(parseStoredRun);
    },
    async listActive(transaction, conversationId) {
      await helpers.lock(transaction, conversationId);
      const rows = await port.runs.listActive(transaction, {
        conversationId,
        states: ACTIVE_AGENT_RUN_STATES,
      });
      return rows.map(parseStoredRun);
    },
    async save(transaction, rawRecord) {
      const record = AgentStoredRunSchema.parse(rawRecord);
      await helpers.lock(transaction, record.run.conversationId);
      await port.runs.save(transaction, {
        conversationId: record.run.conversationId,
        runId: helpers.encodeId(record.run.id),
        assistantMessageId: helpers.encodeId(record.run.assistantMessageId),
        state: record.run.state,
        createdAt: new Date(record.run.createdAt),
        run: record.run,
        terminalAssistant: record.terminalAssistant,
      });
    },
  };
}

function buildAdmissionsAdapter<TX>(
  port: AgentTableStorePort<TX>,
  helpers: DriverHelpers<TX>,
): AgentRuntimeStoreDriver<TX>['admissions'] {
  const parseAdmission = (row: AgentTableStoredAdmissionRow) =>
    AgentAdmissionReceiptSchema.parse({
      schemaVersion: 1,
      conversationId: row.conversationId,
      idempotencyKey: helpers.decodeId(row.idempotencyKey),
      input: AgentMessageSchema.parse(
        decodeStoredValue(helpers.payloadCodec, row.input, 'admission input'),
      ),
      runId: helpers.decodeId(row.runId),
      assistantMessageId: helpers.decodeId(row.assistantMessageId),
    });
  return {
    async load(transaction, input) {
      await helpers.lock(transaction, input.conversationId);
      const row = await port.admissions.load(transaction, {
        conversationId: input.conversationId,
        idempotencyKey: helpers.encodeId(input.idempotencyKey),
      });
      return row ? parseAdmission(row) : undefined;
    },
    async loadByInputMessageId(transaction, input) {
      await helpers.lock(transaction, input.conversationId);
      const row = await port.admissions.loadByInputMessageId(transaction, {
        conversationId: input.conversationId,
        inputMessageId: helpers.encodeId(input.inputMessageId),
      });
      return row ? parseAdmission(row) : undefined;
    },
    async create(transaction, rawReceipt) {
      const receipt = AgentAdmissionReceiptSchema.parse(rawReceipt);
      await helpers.lock(transaction, receipt.conversationId);
      await port.admissions.create(transaction, {
        conversationId: receipt.conversationId,
        idempotencyKey: helpers.encodeId(receipt.idempotencyKey),
        inputMessageId: helpers.encodeId(receipt.input.id),
        runId: helpers.encodeId(receipt.runId),
        assistantMessageId: helpers.encodeId(receipt.assistantMessageId),
        input: receipt.input,
      });
    },
  };
}

function buildEventsAdapter<TX>(
  port: AgentTableStorePort<TX>,
  helpers: DriverHelpers<TX>,
): AgentRuntimeStoreDriver<TX>['events'] {
  return {
    ...(port.events.redactExpiredPayloads && {
      redactExpiredPayloads: port.events.redactExpiredPayloads,
    }),
    async append(transaction, draft) {
      await helpers.lock(transaction, draft.conversationId);
      const duplicate = await port.events.find(transaction, {
        conversationId: draft.conversationId,
        eventId: draft.eventId,
      });
      if (duplicate && duplicate.conversationId === draft.conversationId) {
        throw new TypeError('Agent store event identity is already present');
      }
      const latestSeq = await port.events.maxSeq(transaction, draft.conversationId);
      const envelope = AgentStoreEventEnvelopeSchema.parse({
        ...draft,
        seq: latestSeq + 1,
      });
      try {
        await port.events.insert(transaction, {
          conversationId: envelope.conversationId,
          seq: envelope.seq,
          eventId: envelope.eventId,
          schemaVersion: envelope.schemaVersion,
          kind: envelope.kind,
          occurredAt: new Date(envelope.occurredAt),
          occurredAtIso: envelope.occurredAt,
          ignorable: envelope.ignorable === true,
          payload: envelope.payload,
        });
      } catch (error) {
        if (helpers.isSeqConflict(error)) {
          throw new AgentStoreSeqConflictError(
            `Agent event seq ${envelope.seq} taken concurrently in ${envelope.conversationId}`,
            { cause: error },
          );
        }
        throw error;
      }
      return envelope;
    },
    async list(transaction, input) {
      await helpers.lock(transaction, input.conversationId);
      const rows = await port.events.list(transaction, {
        conversationId: input.conversationId,
        ...(input.fromSeq !== undefined && { fromSeq: input.fromSeq }),
        ...(input.toSeq !== undefined && { toSeq: input.toSeq }),
        limit: input.limit + 1,
      });
      const events = rows.map((row) => formatEventRow(row, helpers.eventPayloadCodec));
      const items = events.slice(0, input.limit);
      const last = items.at(-1);
      return AgentStoreEventPageSchema.parse({
        items,
        ...(events.length > input.limit && last && { nextSeq: last.seq + 1 }),
      });
    },
    async find(transaction, input) {
      await helpers.lock(transaction, input.conversationId);
      const row = await port.events.find(transaction, input);
      if (!row || row.conversationId !== input.conversationId) return undefined;
      return formatEventRow(row, helpers.eventPayloadCodec);
    },
  };
}

/**
 * Build an {@link AgentRuntimeStoreDriver} over an application's own tables.
 * Owns schema validation, active-state filtering, cursor pagination, duplicate
 * event checks, sequence-conflict classification, optional column codecs, and
 * automatic per-conversation write locking.
 */
export function createTableAgentRuntimeStoreDriver<TX>(
  port: AgentTableStorePort<TX>,
): AgentRuntimeStoreDriver<TX> {
  const helpers: DriverHelpers<TX> = {
    lock: async (transaction, conversationId) => {
      await port.lockConversation?.(transaction, conversationId);
    },
    encodeId: port.codecs?.recordId?.encode ?? ((value: string) => value),
    decodeId: port.codecs?.recordId?.decode ?? ((value: string) => value),
    payloadCodec: port.codecs?.payload,
    eventPayloadCodec: port.codecs?.eventPayload,
    isSeqConflict: port.isEventSeqConflict ?? isDefaultUniqueViolation,
  };

  return {
    ...(port.conversations && { conversations: port.conversations }),
    ...(port.archive && { archive: port.archive }),
    transaction: port.transaction,
    head: {
      async load(transaction, conversationId) {
        await helpers.lock(transaction, conversationId);
        const version = await port.head.load(transaction, conversationId);
        return version !== undefined
          ? AgentRuntimeHeadSchema.parse({ schemaVersion: 1, conversationId, version })
          : undefined;
      },
      async compareAndSwap(transaction, operation) {
        await helpers.lock(transaction, operation.conversationId);
        const applied = await port.head.compareAndSwap(transaction, {
          conversationId: operation.conversationId,
          expectedVersion: operation.expectedVersion,
          nextVersion: operation.next.version,
        });
        if (applied) return { outcome: 'applied' };
        const current = await port.head.load(transaction, operation.conversationId);
        return { outcome: 'conflict', actualVersion: current ?? 0 };
      },
    },
    runs: buildRunsAdapter(port, helpers),
    admissions: buildAdmissionsAdapter(port, helpers),
    seeds: {
      async load(transaction, input) {
        await helpers.lock(transaction, input.conversationId);
        const row = await port.seeds.load(transaction, {
          conversationId: input.conversationId,
          seedKey: helpers.encodeId(input.seedKey),
        });
        if (!row) return undefined;
        if ('receipt' in row) return AgentSeedReceiptSchema.parse(row.receipt);
        return AgentSeedReceiptSchema.parse({
          schemaVersion: 1,
          conversationId: input.conversationId,
          seedKey: input.seedKey,
          messageIds: row.messageIds,
        });
      },
      async create(transaction, rawReceipt) {
        const receipt = AgentSeedReceiptSchema.parse(rawReceipt);
        await helpers.lock(transaction, receipt.conversationId);
        await port.seeds.create(transaction, {
          conversationId: receipt.conversationId,
          seedKey: helpers.encodeId(receipt.seedKey),
          messageIds: receipt.messageIds,
          receipt,
        });
      },
    },
    history: {
      ...(port.history.restore && {
        async restore(transaction, input) {
          await helpers.lock(transaction, input.conversationId);
          await port.history.restore?.(transaction, input);
        },
      }),
      async load(transaction, conversationId) {
        await helpers.lock(transaction, conversationId);
        return port.history.load(transaction, conversationId);
      },
      async hasMessage(transaction, input) {
        await helpers.lock(transaction, input.conversationId);
        return port.history.hasMessage(transaction, input);
      },
      async apply(transaction, rawMutation) {
        const mutation = AgentHistoryMutationSchema.parse(rawMutation);
        await helpers.lock(transaction, mutationConversationId(mutation));
        await port.history.apply(transaction, mutation);
      },
    },
    events: buildEventsAdapter(port, helpers),
    async scanRecoverable(input) {
      const parsedCursor = input.cursor
        ? RecoveryCursorSchema.parse(JSON.parse(input.cursor))
        : undefined;
      const rows = await port.runs.scanActive({
        ...(parsedCursor && {
          cursor: {
            conversationId: parsedCursor.conversationId,
            runId: helpers.encodeId(parsedCursor.runId),
          },
        }),
        states: ACTIVE_AGENT_RUN_STATES,
        limit: input.limit + 1,
      });
      const hasMore = rows.length > input.limit;
      const items = rows.slice(0, input.limit).map((row) => {
        const run = AgentRunSchema.parse(
          decodeStoredValue(helpers.payloadCodec, row.run, 'recoverable run'),
        );
        return AgentRecoverableDescriptorSchema.parse({
          conversationId: row.conversationId,
          run,
        });
      });
      const last = items.at(-1);
      return AgentRecoverablePageSchema.parse({
        items,
        ...(hasMore &&
          last && {
            nextCursor: JSON.stringify({
              conversationId: last.conversationId,
              runId: last.run.id,
            }),
          }),
      });
    },
  };
}

/** Build an aggregate {@link AgentRuntimeStore} directly over an application's own tables. */
export function createTableAgentRuntimeStore<TX>(
  port: AgentTableStorePort<TX>,
): ReturnType<typeof createAgentRuntimeStore<TX>> {
  return createAgentRuntimeStore(createTableAgentRuntimeStoreDriver(port));
}
