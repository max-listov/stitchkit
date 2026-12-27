/**
 * SQLite store adapter for {@link createTelegramSendLedger}.
 *
 * Accepts the application's own `bun:sqlite` `Database` or `node:sqlite` `DatabaseSync`
 * handle via {@link TelegramSqliteDatabase} without importing either runtime driver.
 */

import {
  TELEGRAM_SEND_LEDGER_STATES,
  type TelegramSendLedgerRecord,
  type TelegramSendLedgerState,
  type TelegramSendLedgerStore,
} from './send-ledger';
import type { TelegramSqliteDatabase } from './update-store-sqlite';

/** Configuration for {@link sqliteTelegramSendLedgerStore}. */
export interface SqliteTelegramSendLedgerStoreConfig {
  readonly database: TelegramSqliteDatabase;
  /** Default `telegram_send_ledger`. Created when missing. */
  readonly table?: string;
}

const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const VALID_STATES = new Set<string>(TELEGRAM_SEND_LEDGER_STATES);

function parseLedgerState(value: unknown): TelegramSendLedgerState | undefined {
  if (typeof value !== 'string' || !VALID_STATES.has(value)) return undefined;
  for (const state of TELEGRAM_SEND_LEDGER_STATES) {
    if (state === value) return state;
  }
  return undefined;
}

function rowToRecord(row: unknown): TelegramSendLedgerRecord | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const requestId = 'request_id' in row ? row.request_id : undefined;
  const fingerprint = 'fingerprint' in row ? row.fingerprint : undefined;
  const state = parseLedgerState('state' in row ? row.state : undefined);
  const receipt = 'receipt' in row ? row.receipt : undefined;
  const error = 'error' in row ? row.error : undefined;
  const createdAt = 'created_at' in row ? row.created_at : undefined;
  const updatedAt = 'updated_at' in row ? row.updated_at : undefined;
  if (
    typeof requestId !== 'string' ||
    typeof fingerprint !== 'string' ||
    state === undefined ||
    typeof createdAt !== 'number' ||
    typeof updatedAt !== 'number'
  ) {
    return undefined;
  }
  return {
    requestId,
    fingerprint,
    state,
    createdAt,
    updatedAt,
    ...(typeof receipt === 'string' && { receipt }),
    ...(typeof error === 'string' && { error }),
  };
}

/** Create a SQLite-backed {@link TelegramSendLedgerStore} using atomic conditional SQL statements. */
export function sqliteTelegramSendLedgerStore(
  config: SqliteTelegramSendLedgerStoreConfig,
): TelegramSendLedgerStore {
  const table = config.table ?? 'telegram_send_ledger';
  if (!TABLE_NAME.test(table)) {
    throw new TypeError(
      '[stitchkit] telegram send ledger store: a table name is [A-Za-z_][A-Za-z0-9_]*',
    );
  }
  const { database } = config;
  database.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    request_id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    state TEXT NOT NULL,
    receipt TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ${table}_state ON ${table} (state, updated_at);`);

  const selectById = database.prepare(
    `SELECT request_id, fingerprint, state, receipt, error, created_at, updated_at
     FROM ${table} WHERE request_id = ?1`,
  );
  const insertPrepared = database.prepare(
    `INSERT OR IGNORE INTO ${table}
       (request_id, fingerprint, state, receipt, error, created_at, updated_at)
     VALUES (?1, ?2, 'prepared', NULL, NULL, ?3, ?4)`,
  );
  const recoverSending = database.prepare(
    `UPDATE ${table}
     SET state = 'unknown', updated_at = ?1, error = COALESCE(error, 'interrupted while sending')
     WHERE state = 'sending'`,
  );
  const pruneOld = database.prepare(
    `DELETE FROM ${table}
     WHERE state IN ('completed', 'failed', 'unknown') AND updated_at < ?1`,
  );

  return {
    get(requestId) {
      const [row] = selectById.all(requestId);
      return rowToRecord(row);
    },
    insertPrepared(record) {
      return (
        Number(
          insertPrepared.run(
            record.requestId,
            record.fingerprint,
            record.createdAt,
            record.updatedAt,
          ).changes,
        ) > 0
      );
    },
    transition(input) {
      if (input.from.length === 0) return false;
      const placeholders = input.from.map((_, index) => `?${index + 6}`).join(', ');
      const statement = database.prepare(
        `UPDATE ${table}
         SET state = ?1,
             updated_at = ?2,
             receipt = CASE WHEN ?3 IS NOT NULL THEN ?3 WHEN ?1 = 'completed' THEN receipt ELSE NULL END,
             error = ?4
         WHERE request_id = ?5 AND state IN (${placeholders})`,
      );
      return (
        Number(
          statement.run(
            input.to,
            input.updatedAt,
            input.receipt ?? null,
            input.error ?? null,
            input.requestId,
            ...input.from,
          ).changes,
        ) > 0
      );
    },
    recoverSendingToUnknown(at) {
      return Number(recoverSending.run(at).changes);
    },
    prune(before) {
      return Number(pruneOld.run(before).changes);
    },
  };
}
