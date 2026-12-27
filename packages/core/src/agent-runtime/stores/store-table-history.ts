import { type AgentMessage, AgentMessageSchema } from '../schemas';
import {
  AgentHistoryMutationSchema,
  type AgentRuntimeStoreDriver,
} from './store-driver-contract';

/** One positioned active history row returned by the application's message table. */
export interface AgentTableHistoryRow {
  readonly id: string;
  readonly position: number;
}

/**
 * How an application table frees a slot ahead of an active anchor message.
 *
 * - `'shift-prefix-down'`: decrement rows with `position < anchorPosition` and
 *   insert at `anchorPosition - 1`. Keeps tail rows below an autoincrement sequence.
 * - `'shift-suffix-up'`: increment rows with `position >= anchorPosition` and
 *   insert at `anchorPosition`. Fits nullable explicit position columns.
 */
export type AgentTableHistoryInsertStrategy = 'shift-prefix-down' | 'shift-suffix-up';

/** Which replaced row's position the compaction summary inherits. Default `'first'`. */
export type AgentTableHistoryCompactionAnchor = 'first' | 'last';

/** Validated compaction write handed to the application's message table port. */
export interface AgentTableHistoryReplaceInput {
  readonly conversationId: string;
  readonly replacedIds: readonly string[];
  readonly replacedRows: readonly AgentTableHistoryRow[];
  readonly summary: AgentMessage;
  readonly summaryPosition: number;
}

/**
 * Table-level port for storing agent conversation history in an application's
 * own message table without coupling StitchKit to an ORM or schema.
 */
export interface AgentTableHistoryPort<TX, EXISTING = string> {
  readonly insertStrategy: AgentTableHistoryInsertStrategy;
  readonly compactionAnchor?: AgentTableHistoryCompactionAnchor;
  load(transaction: TX, conversationId: string): Promise<readonly AgentMessage[]>;
  hasMessage(
    transaction: TX,
    input: { conversationId: string; messageId: string },
  ): Promise<boolean>;
  /**
   * Optional fallback consulted only when `hasMessage` returns `false`, for
   * tables that physically delete compacted rows and retain their IDs in the
   * event log or a tombstone table.
   */
  hasCompactedMessage?(
    transaction: TX,
    input: { conversationId: string; messageId: string },
  ): Promise<boolean>;
  findExisting(
    transaction: TX,
    input: { conversationId: string; messageId: string },
  ): Promise<EXISTING | undefined>;
  admit(transaction: TX, message: AgentMessage): Promise<void>;
  upsertAssistant(transaction: TX, message: AgentMessage): Promise<void>;
  minPosition(transaction: TX, conversationId: string): Promise<number | undefined>;
  insertSeed(
    transaction: TX,
    input: { message: AgentMessage; position: number },
  ): Promise<void>;
  updateExisting(
    transaction: TX,
    input: { existing: EXISTING; message: AgentMessage },
  ): Promise<void>;
  findActivePosition(
    transaction: TX,
    input: { conversationId: string; messageId: string },
  ): Promise<number | undefined>;
  shiftPositions(
    transaction: TX,
    input: {
      conversationId: string;
      anchorPosition: number;
      direction: 'prefix-down' | 'suffix-up';
    },
  ): Promise<void>;
  insertSettled(
    transaction: TX,
    input: { message: AgentMessage; position?: number },
  ): Promise<void>;
  findActiveRange(
    transaction: TX,
    input: { conversationId: string; messageIds: readonly string[] },
  ): Promise<readonly AgentTableHistoryRow[]>;
  replaceRange(transaction: TX, input: AgentTableHistoryReplaceInput): Promise<void>;
  restore?(
    transaction: TX,
    input: {
      conversationId: string;
      messages: readonly AgentMessage[];
      compactedMessageIds: readonly string[];
    },
  ): Promise<void>;
}

/**
 * Build an {@link AgentRuntimeStoreDriver} `history` adapter over an
 * application's own ordered message table. Owns mutation validation, seed
 * prepending, idempotent settled inserts, anchor position reservation, and
 * compaction range integrity checks.
 */
export function createTableAgentHistory<TX, EXISTING = string>(
  port: AgentTableHistoryPort<TX, EXISTING>,
): AgentRuntimeStoreDriver<TX>['history'] {
  const compactionAnchor = port.compactionAnchor ?? 'first';
  return {
    ...(port.restore && { restore: port.restore }),
    async load(transaction, conversationId) {
      const rawMessages = await port.load(transaction, conversationId);
      return rawMessages.map((raw) => {
        const message = AgentMessageSchema.parse(raw);
        if (message.conversationId !== conversationId) {
          throw new Error(
            'Agent history payload identity does not match its conversation row',
          );
        }
        return message;
      });
    },
    async hasMessage(transaction, input) {
      if (await port.hasMessage(transaction, input)) return true;
      if (port.hasCompactedMessage) {
        return port.hasCompactedMessage(transaction, input);
      }
      return false;
    },
    async apply(transaction, rawMutation) {
      const mutation = AgentHistoryMutationSchema.parse(rawMutation);
      if (mutation.type === 'admit') {
        await port.admit(transaction, mutation.input);
        return;
      }
      if (mutation.type === 'upsert-assistant') {
        await port.upsertAssistant(transaction, mutation.message);
        return;
      }
      if (mutation.type === 'seed') {
        const existing = await port.findExisting(transaction, {
          conversationId: mutation.message.conversationId,
          messageId: mutation.message.id,
        });
        if (existing !== undefined) {
          await port.updateExisting(transaction, {
            existing,
            message: mutation.message,
          });
          return;
        }
        const min = await port.minPosition(transaction, mutation.message.conversationId);
        const position = (min !== undefined ? Math.min(0, min) : 1) - 1;
        await port.insertSeed(transaction, { message: mutation.message, position });
        return;
      }
      if (mutation.type === 'insert') {
        const { message } = mutation;
        const existing = await port.findExisting(transaction, {
          conversationId: message.conversationId,
          messageId: message.id,
        });
        if (existing !== undefined) {
          await port.updateExisting(transaction, { existing, message });
          return;
        }
        let position: number | undefined;
        if (mutation.beforeMessageId) {
          const anchorPosition = await port.findActivePosition(transaction, {
            conversationId: message.conversationId,
            messageId: mutation.beforeMessageId,
          });
          if (anchorPosition === undefined) {
            throw new Error('Insert anchor is not in the active history');
          }
          if (port.insertStrategy === 'shift-prefix-down') {
            await port.shiftPositions(transaction, {
              conversationId: message.conversationId,
              anchorPosition,
              direction: 'prefix-down',
            });
            position = anchorPosition - 1;
          } else {
            await port.shiftPositions(transaction, {
              conversationId: message.conversationId,
              anchorPosition,
              direction: 'suffix-up',
            });
            position = anchorPosition;
          }
        }
        await port.insertSettled(transaction, {
          message,
          ...(position !== undefined && { position }),
        });
        return;
      }
      const rows = [
        ...(await port.findActiveRange(transaction, {
          conversationId: mutation.summary.conversationId,
          messageIds: mutation.replacedMessageIds,
        })),
      ].sort((left, right) => left.position - right.position);
      const anchor = compactionAnchor === 'last' ? rows.at(-1) : rows.at(0);
      if (!anchor || rows.length !== mutation.replacedMessageIds.length) {
        throw new Error('Compaction range changed inside the transaction');
      }
      await port.replaceRange(transaction, {
        conversationId: mutation.summary.conversationId,
        replacedIds: mutation.replacedMessageIds,
        replacedRows: rows,
        summary: mutation.summary,
        summaryPosition: anchor.position,
      });
    },
  };
}
