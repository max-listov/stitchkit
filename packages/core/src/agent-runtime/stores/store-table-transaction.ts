import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { isRetryablePostgresConflict } from './postgres-transactions';

/** Access mode requested for an agent store transaction. */
export type AgentStoreTransactionAccess = 'read' | 'write';

/** Diagnostic context reported when a transaction exhausts its retry budget. */
export interface AgentStoreTransactionExhaustedInfo {
  readonly access: AgentStoreTransactionAccess;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly error: unknown;
}

/**
 * Raised when two concurrent writers pick the same next event sequence number
 * in one conversation and the database rejects the duplicate `(conversationId, seq)`.
 * Recognized automatically as retryable by {@link createAgentStoreTransactionRunner}.
 */
export class AgentStoreSeqConflictError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AgentStoreSeqConflictError';
  }
}

/** Configuration for {@link createAgentStoreTransactionRunner}. */
export interface AgentStoreTransactionRunnerConfig<TX extends object> {
  /**
   * Open one fresh database transaction in the requested access mode and return
   * the value produced by `work`. Commit on resolve, roll back on throw.
   */
  open<RESULT>(
    work: (transaction: TX) => Promise<RESULT>,
    options: { access: AgentStoreTransactionAccess },
  ): Promise<RESULT>;
  /**
   * Optional per-conversation write lock (for example `pg_advisory_xact_lock`
   * under `READ COMMITTED`). Called at most once per `(transaction, conversationId)`
   * inside write transactions and skipped for read transactions.
   */
  lockConversation?(transaction: TX, conversationId: string): Promise<void>;
  /** Maximum attempts before surfacing a retryable conflict. Default `32`. */
  maxAttempts?: number;
  /** Initial backoff ceiling in milliseconds for attempt 1. Default `10`. */
  firstPauseMs?: number;
  /** Maximum backoff ceiling in milliseconds. Default `250`. */
  lastPauseMs?: number;
  /**
   * Decide whether a failed transaction may safely run again from the start.
   * Defaults to {@link isRetryablePostgresConflict}; {@link AgentStoreSeqConflictError}
   * is always retryable in addition to this predicate.
   */
  isRetryable?(error: unknown): boolean;
  /** Optional observer invoked once when retryable conflicts exhaust `maxAttempts`. */
  onRetriesExhausted?(info: AgentStoreTransactionExhaustedInfo): void;
}

/** Transaction runner with conflict retry and per-transaction conversation write locks. */
export interface AgentStoreTransactionRunner<TX extends object> {
  run<RESULT>(
    work: (transaction: TX) => Promise<RESULT>,
    options?: { access: AgentStoreTransactionAccess },
  ): Promise<RESULT>;
  /**
   * Acquire the configured per-conversation lock once for `transaction` if it is
   * an active write transaction opened by this runner. Concurrent calls in the
   * same transaction await the same promise; read transactions are a no-op.
   */
  lock(transaction: TX, conversationId: string): Promise<void>;
}

const DEFAULT_MAX_ATTEMPTS = 32;
const DEFAULT_FIRST_PAUSE_MS = 10;
const DEFAULT_LAST_PAUSE_MS = 250;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create a database-client-agnostic transaction runner for application-table
 * agent stores: retries serialization/deadlock/sequence conflicts with bounded
 * jittered backoff and optionally deduplicates per-conversation write locks
 * inside each write transaction.
 */
export function createAgentStoreTransactionRunner<TX extends object>(
  config: AgentStoreTransactionRunnerConfig<TX>,
): AgentStoreTransactionRunner<TX> {
  assertPositiveSafeInteger('maxAttempts', config.maxAttempts);
  assertTimerMs('firstPauseMs', config.firstPauseMs, { min: 1 });
  assertTimerMs('lastPauseMs', config.lastPauseMs, { min: 1 });
  const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const firstPauseMs = config.firstPauseMs ?? DEFAULT_FIRST_PAUSE_MS;
  const lastPauseMs = config.lastPauseMs ?? DEFAULT_LAST_PAUSE_MS;
  if (lastPauseMs < firstPauseMs) {
    throw new RangeError(
      `lastPauseMs (${lastPauseMs}) must be greater than or equal to firstPauseMs (${firstPauseMs})`,
    );
  }
  const isConflict = config.isRetryable ?? isRetryablePostgresConflict;
  const writeTransactionLocks = new WeakMap<TX, Map<string, Promise<void>>>();

  const lock = async (transaction: TX, conversationId: string): Promise<void> => {
    if (!config.lockConversation) return;
    const locks = writeTransactionLocks.get(transaction);
    if (!locks) return;
    let pending = locks.get(conversationId);
    if (!pending) {
      pending = config.lockConversation(transaction, conversationId);
      locks.set(conversationId, pending);
    }
    await pending;
  };

  const run = async <RESULT>(
    work: (transaction: TX) => Promise<RESULT>,
    options?: { access: AgentStoreTransactionAccess },
  ): Promise<RESULT> => {
    const access: AgentStoreTransactionAccess = options?.access ?? 'write';
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await config.open(
          (transaction) => {
            if (access === 'write' && config.lockConversation) {
              writeTransactionLocks.set(transaction, new Map());
            }
            return work(transaction);
          },
          { access },
        );
      } catch (error) {
        const retryable =
          error instanceof AgentStoreSeqConflictError || isConflict(error);
        if (!retryable) throw error;
        if (attempt >= maxAttempts) {
          config.onRetriesExhausted?.({
            access,
            attempts: attempt,
            maxAttempts,
            error,
          });
          throw error;
        }
        const ceiling = Math.min(lastPauseMs, firstPauseMs * 2 ** (attempt - 1));
        await sleepMs(Math.random() * ceiling);
      }
    }
  };

  return { run, lock };
}
