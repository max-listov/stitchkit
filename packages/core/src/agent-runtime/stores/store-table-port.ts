import type { AgentStoreEventEnvelope } from '../../durability/events';
import type { AgentMessage, AgentRun } from '../schemas';
import type { AgentRuntimeStoreDriver, AgentSeedReceipt } from './store-driver-contract';
import type { AgentConversationPurgeDriver } from './store-purge';
import type { AgentStorageCodec } from './store-table-codec';

/** Row returned by an application's runs table. */
export interface AgentTableStoredRunRow {
  readonly run: unknown;
  readonly terminalAssistant?: unknown;
}

/** Row returned by an application's admissions table. */
export interface AgentTableStoredAdmissionRow {
  readonly conversationId: string;
  readonly idempotencyKey: string;
  readonly input: unknown;
  readonly runId: string;
  readonly assistantMessageId: string;
}

/** Row returned by an application's seeds table: either full receipt JSON or `messageIds`. */
export type AgentTableStoredSeedRow =
  | { readonly receipt: unknown }
  | { readonly messageIds: readonly string[] };

/** Row returned by an application's events table. */
export interface AgentTableStoredEventRow {
  readonly conversationId: string;
  readonly seq: number;
  readonly eventId: string;
  readonly schemaVersion: number;
  readonly kind: string;
  readonly occurredAt: Date | string;
  readonly ignorable: boolean;
  readonly payload: unknown;
}

/** Row returned by an application's active-run scan. */
export interface AgentTableRecoverableRunRow {
  readonly conversationId: string;
  readonly run: unknown;
}

/** Optional column codecs for application tables that encode IDs or JSON payloads as text. */
export interface AgentTableStoreCodecs {
  readonly recordId?: AgentStorageCodec<string, string>;
  readonly payload?: AgentStorageCodec<unknown, string>;
  readonly eventPayload?: AgentStorageCodec<unknown, string>;
}

/**
 * ORM-neutral table port for building an {@link AgentRuntimeStoreDriver} over
 * an application's own database tables.
 */
export interface AgentTableStorePort<TX> {
  readonly transaction: AgentRuntimeStoreDriver<TX>['transaction'];
  /**
   * Optional per-conversation write lock acquired automatically before every
   * conversation-scoped table operation (for example `runner.lock` from
   * {@link createAgentStoreTransactionRunner}).
   */
  lockConversation?(transaction: TX, conversationId: string): Promise<void>;
  readonly codecs?: AgentTableStoreCodecs;
  /**
   * Recognizes a unique-constraint collision on `(conversationId, seq)` during
   * `events.insert` so the driver converts it into {@link AgentStoreSeqConflictError}.
   * Defaults to PostgreSQL `23505` and Prisma `P2002`.
   */
  isEventSeqConflict?(error: unknown): boolean;
  readonly head: {
    load(transaction: TX, conversationId: string): Promise<number | undefined>;
    compareAndSwap(
      transaction: TX,
      input: { conversationId: string; expectedVersion: number; nextVersion: number },
    ): Promise<boolean>;
  };
  readonly runs: {
    load(
      transaction: TX,
      input: { conversationId: string; runId: string },
    ): Promise<AgentTableStoredRunRow | undefined>;
    loadByAssistantMessageId(
      transaction: TX,
      input: { conversationId: string; assistantMessageId: string },
    ): Promise<AgentTableStoredRunRow | undefined>;
    loadMany(
      transaction: TX,
      input: { conversationId: string; runIds: readonly string[] },
    ): Promise<readonly AgentTableStoredRunRow[]>;
    listActive(
      transaction: TX,
      input: { conversationId: string; states: readonly AgentRun['state'][] },
    ): Promise<readonly AgentTableStoredRunRow[]>;
    save(
      transaction: TX,
      row: {
        conversationId: string;
        runId: string;
        assistantMessageId: string;
        state: AgentRun['state'];
        createdAt: Date;
        run: AgentRun;
        terminalAssistant: AgentMessage | undefined;
      },
    ): Promise<void>;
    scanActive(input: {
      cursor?: { conversationId: string; runId: string };
      states: readonly AgentRun['state'][];
      limit: number;
    }): Promise<readonly AgentTableRecoverableRunRow[]>;
  };
  readonly admissions: {
    load(
      transaction: TX,
      input: { conversationId: string; idempotencyKey: string },
    ): Promise<AgentTableStoredAdmissionRow | undefined>;
    loadByInputMessageId(
      transaction: TX,
      input: { conversationId: string; inputMessageId: string },
    ): Promise<AgentTableStoredAdmissionRow | undefined>;
    create(
      transaction: TX,
      row: {
        conversationId: string;
        idempotencyKey: string;
        inputMessageId: string;
        runId: string;
        assistantMessageId: string;
        input: AgentMessage;
      },
    ): Promise<void>;
  };
  readonly seeds: {
    load(
      transaction: TX,
      input: { conversationId: string; seedKey: string },
    ): Promise<AgentTableStoredSeedRow | undefined>;
    create(
      transaction: TX,
      row: {
        conversationId: string;
        seedKey: string;
        messageIds: readonly string[];
        receipt: AgentSeedReceipt;
      },
    ): Promise<void>;
  };
  readonly events: {
    maxSeq(transaction: TX, conversationId: string): Promise<number>;
    insert(
      transaction: TX,
      row: {
        conversationId: string;
        seq: number;
        eventId: string;
        schemaVersion: number;
        kind: string;
        occurredAt: Date;
        occurredAtIso: string;
        ignorable: boolean;
        payload: AgentStoreEventEnvelope['payload'];
      },
    ): Promise<void>;
    list(
      transaction: TX,
      input: {
        conversationId: string;
        fromSeq?: number;
        toSeq?: number;
        limit: number;
      },
    ): Promise<readonly AgentTableStoredEventRow[]>;
    find(
      transaction: TX,
      input: { conversationId: string; eventId: string },
    ): Promise<AgentTableStoredEventRow | undefined>;
    readonly redactExpiredPayloads?: AgentRuntimeStoreDriver<TX>['events']['redactExpiredPayloads'];
  };
  readonly history: AgentRuntimeStoreDriver<TX>['history'];
  readonly conversations?: AgentConversationPurgeDriver<TX>;
  readonly archive?: AgentRuntimeStoreDriver<TX>['archive'];
}
