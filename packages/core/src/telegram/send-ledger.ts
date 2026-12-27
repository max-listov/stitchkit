/**
 * Idempotent outbound send ledger for Telegram bots.
 *
 * Tracks each logical send by caller `requestId` and deterministic `fingerprint`
 * through `prepared -> sending -> completed | failed | unknown`:
 * - Replaying `completed` with the same `fingerprint` returns the stored receipt without resending.
 * - Reusing `requestId` with a different `fingerprint` throws `TelegramSendLedgerError('request-reused')`.
 * - Blind retries from `sending` (`in-flight`) or `unknown` (`outcome-unknown`) are refused,
 *   and `recover()` moves crash-orphaned `sending` records into `unknown`.
 */

import { createHash } from 'node:crypto';
import { serializeCanonicalJson } from '../internal/canonical-json';
import { messageOf } from '../internal/error-message';
import { classifyTelegramSendFailure } from './send-failure';

/** Canonical states of a record in the Telegram outbound send ledger. */
export const TELEGRAM_SEND_LEDGER_STATES = [
  'prepared',
  'sending',
  'completed',
  'failed',
  'unknown',
] as const;

/** One state of a Telegram outbound send ledger record. */
export type TelegramSendLedgerState = (typeof TELEGRAM_SEND_LEDGER_STATES)[number];

/** Why the send ledger refused to begin or transition a request. */
export type TelegramSendLedgerRefusal =
  | 'request-reused'
  | 'in-flight'
  | 'outcome-unknown'
  | 'invalid-transition';

/** Structured refusal thrown by {@link createTelegramSendLedger}. */
export class TelegramSendLedgerError extends Error {
  readonly reason: TelegramSendLedgerRefusal;
  readonly requestId: string;
  readonly state?: TelegramSendLedgerState;

  constructor(
    reason: TelegramSendLedgerRefusal,
    requestId: string,
    state?: TelegramSendLedgerState,
  ) {
    const suffix = state === undefined ? '' : ` (state: ${state})`;
    super(`Telegram send ledger refused "${requestId}": ${reason}${suffix}`);
    this.name = 'TelegramSendLedgerError';
    this.reason = reason;
    this.requestId = requestId;
    if (state !== undefined) this.state = state;
  }
}

/** One durable record in a {@link TelegramSendLedgerStore}. */
export interface TelegramSendLedgerRecord {
  readonly requestId: string;
  readonly fingerprint: string;
  readonly state: TelegramSendLedgerState;
  readonly receipt?: string;
  readonly error?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Atomic compare-and-set transition handed to {@link TelegramSendLedgerStore.transition}. */
export interface TelegramSendLedgerTransition {
  readonly requestId: string;
  readonly from: readonly TelegramSendLedgerState[];
  readonly to: TelegramSendLedgerState;
  readonly updatedAt: number;
  readonly receipt?: string;
  readonly error?: string;
}

/** Persistence port backing {@link createTelegramSendLedger}. */
export interface TelegramSendLedgerStore {
  get(
    requestId: string,
  ): Promise<TelegramSendLedgerRecord | undefined> | TelegramSendLedgerRecord | undefined;
  /** Atomically insert a new `prepared` row when `requestId` does not exist yet. */
  insertPrepared(record: TelegramSendLedgerRecord): Promise<boolean> | boolean;
  /** Atomically transition `requestId` only if its current state is in `from`. */
  transition(input: TelegramSendLedgerTransition): Promise<boolean> | boolean;
  /** Move any crash-orphaned `sending` rows into `unknown`. Returns the updated count. */
  recoverSendingToUnknown(at: number): Promise<number> | number;
  /** Remove terminal (`completed`, `failed`, `unknown`) rows older than `before`. */
  prune?(before: number): Promise<number> | number;
}

/** Configuration for {@link createTelegramSendLedger}. */
export interface TelegramSendLedgerConfig {
  readonly store: TelegramSendLedgerStore;
  /** Clock returning epoch milliseconds. Default `Date.now`. */
  readonly now?: () => number;
}

/** Result of {@link TelegramSendLedger.begin}. */
export type TelegramSendLedgerClaim =
  | { readonly status: 'replay'; readonly record: TelegramSendLedgerRecord }
  | { readonly status: 'send'; readonly record: TelegramSendLedgerRecord };

/** Input for {@link TelegramSendLedger.execute}. */
export interface TelegramSendLedgerExecuteInput<T> {
  readonly requestId: string;
  readonly fingerprint: string;
  readonly send: () => Promise<T>;
  readonly serializeReceipt: (receipt: T) => string;
  readonly parseReceipt: (raw: string) => T;
  /**
   * Decides whether a thrown send error proves the message was NOT accepted by Telegram
   * (`true` -> `failed`, safe to retry) vs may have been accepted (`false` -> `unknown`).
   * Default classifies via `classifyTelegramSendFailure`: `not-dispatched` and definite
   * 4xx Bot API refusals mark `failed`; 5xx and transport drops mark `unknown`.
   */
  readonly isDefiniteFailure?: (error: unknown) => boolean;
}

/** Result of {@link TelegramSendLedger.execute}. */
export interface TelegramSendLedgerExecuteResult<T> {
  readonly replayed: boolean;
  readonly receipt: T;
  readonly record: TelegramSendLedgerRecord;
}

/** Outbound idempotency ledger handle returned by {@link createTelegramSendLedger}. */
export interface TelegramSendLedger {
  begin(requestId: string, fingerprint: string): Promise<TelegramSendLedgerClaim>;
  complete(requestId: string, receipt: string): Promise<TelegramSendLedgerRecord>;
  fail(requestId: string, error: string): Promise<TelegramSendLedgerRecord>;
  markUnknown(requestId: string, error?: string): Promise<TelegramSendLedgerRecord>;
  /**
   * Explicitly reconcile an `unknown` record to `completed` with a confirmed external receipt
   * and matching `fingerprint`, without allowing `begin()` to blindly retry from `unknown`.
   * Idempotent when already `completed` with the same `fingerprint` and `receipt`.
   */
  reconcileCompleted(
    requestId: string,
    fingerprint: string,
    receipt: string,
  ): Promise<TelegramSendLedgerRecord>;
  recover(): Promise<number>;
  get(requestId: string): Promise<TelegramSendLedgerRecord | undefined>;
  execute<T>(
    input: TelegramSendLedgerExecuteInput<T>,
  ): Promise<TelegramSendLedgerExecuteResult<T>>;
}

/** Compute a deterministic, key-order-independent SHA-256 fingerprint for a send payload. */
export function telegramSendFingerprint(payload: unknown): string {
  return createHash('sha256').update(serializeCanonicalJson(payload)).digest('hex');
}

function defaultIsDefiniteFailure(error: unknown): boolean {
  const failure = classifyTelegramSendFailure(error);
  if (failure.reason === 'not-dispatched') return true;
  if (failure.status !== undefined && failure.status >= 400 && failure.status < 500) {
    return true;
  }
  return false;
}

function assertNonEmptyString(name: string, value: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`[stitchkit] telegram send ledger: ${name} must be non-empty`);
  }
  return value;
}

/** In-memory reference {@link TelegramSendLedgerStore} for tests and ephemeral processes. */
export function memoryTelegramSendLedgerStore(): TelegramSendLedgerStore {
  const rows = new Map<string, TelegramSendLedgerRecord>();
  return {
    get(requestId) {
      return rows.get(requestId);
    },
    insertPrepared(record) {
      if (rows.has(record.requestId)) return false;
      rows.set(record.requestId, record);
      return true;
    },
    transition(input) {
      const current = rows.get(input.requestId);
      if (current === undefined || !input.from.includes(current.state)) return false;
      rows.set(input.requestId, {
        requestId: current.requestId,
        fingerprint: current.fingerprint,
        state: input.to,
        createdAt: current.createdAt,
        updatedAt: input.updatedAt,
        ...(input.receipt !== undefined
          ? { receipt: input.receipt }
          : input.to === 'completed' && current.receipt !== undefined
            ? { receipt: current.receipt }
            : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
      });
      return true;
    },
    recoverSendingToUnknown(at) {
      let count = 0;
      for (const [id, row] of rows) {
        if (row.state === 'sending') {
          rows.set(id, {
            ...row,
            state: 'unknown',
            updatedAt: at,
            error: row.error ?? 'interrupted while sending',
          });
          count += 1;
        }
      }
      return count;
    },
    prune(before) {
      let count = 0;
      for (const [id, row] of rows) {
        if (
          (row.state === 'completed' ||
            row.state === 'failed' ||
            row.state === 'unknown') &&
          row.updatedAt < before
        ) {
          rows.delete(id);
          count += 1;
        }
      }
      return count;
    },
  };
}

async function reconcileUnknownRecord(
  store: TelegramSendLedgerStore,
  now: () => number,
  requestId: string,
  fingerprint: string,
  receipt: string,
): Promise<TelegramSendLedgerRecord> {
  const id = assertNonEmptyString('requestId', requestId);
  const fp = assertNonEmptyString('fingerprint', fingerprint);
  const confirmedReceipt = assertNonEmptyString('receipt', receipt);

  const existing = await store.get(id);
  if (existing === undefined) {
    throw new TelegramSendLedgerError('invalid-transition', id);
  }
  if (existing.fingerprint !== fp) {
    throw new TelegramSendLedgerError('request-reused', id, existing.state);
  }
  if (existing.state === 'completed') {
    if (existing.receipt === confirmedReceipt) return existing;
    throw new TelegramSendLedgerError('invalid-transition', id, 'completed');
  }
  if (existing.state !== 'unknown') {
    throw new TelegramSendLedgerError('invalid-transition', id, existing.state);
  }
  const ok = await store.transition({
    requestId: id,
    from: ['unknown'],
    to: 'completed',
    updatedAt: now(),
    receipt: confirmedReceipt,
  });
  const latest = await store.get(id);
  if (ok && latest !== undefined) return latest;
  if (
    latest !== undefined &&
    latest.fingerprint === fp &&
    latest.state === 'completed' &&
    latest.receipt === confirmedReceipt
  ) {
    return latest;
  }
  throw new TelegramSendLedgerError('invalid-transition', id, latest?.state);
}

/** Create an idempotent outbound send ledger over any {@link TelegramSendLedgerStore}. */
export function createTelegramSendLedger(
  config: TelegramSendLedgerConfig,
): TelegramSendLedger {
  const { store } = config;
  const now = config.now ?? Date.now;

  const settleSending = async (
    requestId: string,
    to: 'completed' | 'failed' | 'unknown',
    fields: { readonly receipt?: string; readonly error?: string },
  ): Promise<TelegramSendLedgerRecord> => {
    const id = assertNonEmptyString('requestId', requestId);
    const updatedAt = now();
    const ok = await store.transition({
      requestId: id,
      from: ['sending'],
      to,
      updatedAt,
      ...fields,
    });
    const record = await store.get(id);
    if (!ok || record === undefined) {
      throw new TelegramSendLedgerError('invalid-transition', id, record?.state);
    }
    return record;
  };

  const inspectExisting = async (
    requestId: string,
    fingerprint: string,
  ): Promise<TelegramSendLedgerClaim> => {
    const existing = await store.get(requestId);
    if (existing === undefined) {
      throw new TelegramSendLedgerError('invalid-transition', requestId);
    }
    if (existing.fingerprint !== fingerprint) {
      throw new TelegramSendLedgerError('request-reused', requestId, existing.state);
    }
    if (existing.state === 'completed') {
      return { status: 'replay', record: existing };
    }
    if (existing.state === 'sending') {
      throw new TelegramSendLedgerError('in-flight', requestId, 'sending');
    }
    if (existing.state === 'unknown') {
      throw new TelegramSendLedgerError('outcome-unknown', requestId, 'unknown');
    }
    const updatedAt = now();
    const claimed = await store.transition({
      requestId,
      from: ['prepared', 'failed'],
      to: 'sending',
      updatedAt,
    });
    if (!claimed) {
      const latest = await store.get(requestId);
      if (latest?.fingerprint !== fingerprint) {
        throw new TelegramSendLedgerError('request-reused', requestId, latest?.state);
      }
      if (latest.state === 'completed') return { status: 'replay', record: latest };
      if (latest.state === 'sending') {
        throw new TelegramSendLedgerError('in-flight', requestId, 'sending');
      }
      if (latest.state === 'unknown') {
        throw new TelegramSendLedgerError('outcome-unknown', requestId, 'unknown');
      }
      throw new TelegramSendLedgerError('invalid-transition', requestId, latest.state);
    }
    const sending = await store.get(requestId);
    if (sending === undefined) {
      throw new TelegramSendLedgerError('invalid-transition', requestId);
    }
    return { status: 'send', record: sending };
  };

  const begin = async (
    requestId: string,
    fingerprint: string,
  ): Promise<TelegramSendLedgerClaim> => {
    const id = assertNonEmptyString('requestId', requestId);
    const fp = assertNonEmptyString('fingerprint', fingerprint);
    const at = now();
    const inserted = await store.insertPrepared({
      requestId: id,
      fingerprint: fp,
      state: 'prepared',
      createdAt: at,
      updatedAt: at,
    });
    if (inserted) {
      const claimed = await store.transition({
        requestId: id,
        from: ['prepared'],
        to: 'sending',
        updatedAt: at,
      });
      if (claimed) {
        const sending = await store.get(id);
        if (sending !== undefined) return { status: 'send', record: sending };
      }
    }
    return inspectExisting(id, fp);
  };

  const complete = (requestId: string, receipt: string) =>
    settleSending(requestId, 'completed', { receipt });

  const fail = (requestId: string, error: string) =>
    settleSending(requestId, 'failed', { error });

  const markUnknown = (requestId: string, error?: string) =>
    settleSending(requestId, 'unknown', {
      error: error ?? 'send outcome unknown',
    });

  const reconcileCompleted = (requestId: string, fingerprint: string, receipt: string) =>
    reconcileUnknownRecord(store, now, requestId, fingerprint, receipt);

  return {
    begin,
    complete,
    fail,
    markUnknown,
    reconcileCompleted,
    recover: async () => await store.recoverSendingToUnknown(now()),
    get: async (requestId) =>
      await store.get(assertNonEmptyString('requestId', requestId)),
    async execute<T>(
      input: TelegramSendLedgerExecuteInput<T>,
    ): Promise<TelegramSendLedgerExecuteResult<T>> {
      const claim = await begin(input.requestId, input.fingerprint);
      if (claim.status === 'replay') {
        if (claim.record.receipt === undefined) {
          throw new TelegramSendLedgerError(
            'invalid-transition',
            input.requestId,
            'completed',
          );
        }
        return {
          replayed: true,
          receipt: input.parseReceipt(claim.record.receipt),
          record: claim.record,
        };
      }
      const isDefinite = input.isDefiniteFailure ?? defaultIsDefiniteFailure;
      let outcome: T;
      try {
        outcome = await input.send();
      } catch (error) {
        const errorText = messageOf(error) || 'send failed';
        if (isDefinite(error)) {
          await fail(input.requestId, errorText);
        } else {
          await markUnknown(input.requestId, errorText);
        }
        throw error;
      }
      const serialized = input.serializeReceipt(outcome);
      const completed = await complete(input.requestId, serialized);
      return { replayed: false, receipt: outcome, record: completed };
    },
  };
}
