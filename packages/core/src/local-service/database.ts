/**
 * What the parts of a local service share about its database: the tables, one atomic step and
 * how a stored value is read back.
 *
 * The database is the application's. It opens the handle, runs the migrations beside its own and
 * closes it; the parts here only prepare statements on it.
 */
import { z } from 'zod';
import {
  defineSqliteMigrations,
  type SqliteMigrationRun,
} from '../application/sqlite-migrations';
import { rollbackSqliteFailure, type SqliteDatabase } from '../internal/sqlite';

/**
 * The tables of clients, their access, command receipts and the activity journal, as one run for
 * `runSqliteMigrations(db, LOCAL_SERVICE_MIGRATIONS)`. The list keeps its own ledger, so it stands
 * beside the application's migrations and neither numbers its versions by the other. A change to a
 * table is a new version here, never an edit of one that was given out.
 */
export const LOCAL_SERVICE_MIGRATIONS: SqliteMigrationRun = {
  scope: 'local-service',
  ledger: 'stitchkit_local_service_migrations',
  migrations: defineSqliteMigrations([
    {
      version: 1,
      name: 'clients-receipts-journal',
      statements: [
        `CREATE TABLE stitchkit_local_clients (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          key_hash TEXT NOT NULL UNIQUE,
          key_preview TEXT NOT NULL,
          policy TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER,
          revoked_at INTEGER
        )`,
        `CREATE TABLE stitchkit_local_client_requests (
          id TEXT PRIMARY KEY NOT NULL,
          client_id TEXT NOT NULL,
          policy TEXT NOT NULL,
          state TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          decided_at INTEGER
        )`,
        `CREATE INDEX stitchkit_local_client_requests_client
          ON stitchkit_local_client_requests (client_id, state)`,
        `CREATE TABLE stitchkit_command_receipts (
          client_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          digest TEXT NOT NULL,
          state TEXT NOT NULL,
          result TEXT,
          code TEXT,
          message TEXT,
          retryable INTEGER,
          accepted_at INTEGER NOT NULL,
          sent_at INTEGER,
          finished_at INTEGER,
          PRIMARY KEY (client_id, request_id)
        )`,
        `CREATE INDEX stitchkit_command_receipts_finished
          ON stitchkit_command_receipts (finished_at)`,
        `CREATE TABLE stitchkit_activity (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          duration_ms INTEGER,
          operation TEXT NOT NULL,
          kind TEXT NOT NULL,
          target TEXT,
          outcome TEXT NOT NULL,
          code TEXT,
          client_id TEXT,
          client_name TEXT,
          via TEXT,
          agent TEXT,
          session TEXT,
          project TEXT,
          details TEXT
        )`,
        'CREATE INDEX stitchkit_activity_kind ON stitchkit_activity (kind, id)',
        'CREATE INDEX stitchkit_activity_client ON stitchkit_activity (client_id, id)',
        'CREATE INDEX stitchkit_activity_target ON stitchkit_activity (target, id)',
      ],
    },
    {
      version: 2,
      name: 'access',
      statements: [
        `CREATE TABLE stitchkit_access_grants (
          id TEXT PRIMARY KEY NOT NULL,
          client_id TEXT NOT NULL,
          place TEXT NOT NULL,
          ability TEXT NOT NULL,
          action TEXT NOT NULL,
          once INTEGER NOT NULL,
          until_at INTEGER,
          reason TEXT,
          confirmed_by TEXT,
          created_at INTEGER NOT NULL,
          ended_at INTEGER,
          ended_by TEXT
        )`,
        `CREATE UNIQUE INDEX stitchkit_access_grants_live
          ON stitchkit_access_grants (client_id, ability, action, place) WHERE ended_at IS NULL`,
        `CREATE TABLE stitchkit_access_requests (
          id TEXT PRIMARY KEY NOT NULL,
          client_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          wants TEXT NOT NULL,
          reason TEXT NOT NULL,
          term TEXT,
          state TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          decided_at INTEGER,
          grant_ids TEXT NOT NULL
        )`,
        `CREATE INDEX stitchkit_access_requests_client
          ON stitchkit_access_requests (client_id, state)`,
        'ALTER TABLE stitchkit_activity ADD COLUMN grant_id TEXT',
        `CREATE INDEX stitchkit_activity_grant
          ON stitchkit_activity (grant_id, at) WHERE grant_id IS NOT NULL`,
      ],
    },
  ]),
};

/** The code of a command or call whose process stopped before its end was written. */
export const SERVICE_INTERRUPTED = 'SERVICE_INTERRUPTED';

const SAVEPOINT = 'stitchkit_local_service';

/**
 * Runs `step` as one atomic change. It is a savepoint, so it also works inside a transaction the
 * application already opened and then commits with it.
 *
 * The write lock is taken before `step` reads anything: a read that is followed by a write in a
 * deferred transaction can otherwise be refused, or decide by a row another connection has just
 * changed.
 */
export function atomically<T>(db: SqliteDatabase, step: () => T): T {
  db.exec(`SAVEPOINT ${SAVEPOINT}`);
  try {
    db.exec('UPDATE stitchkit_local_clients SET id = id WHERE 0');
    const value = step();
    db.exec(`RELEASE ${SAVEPOINT}`);
    return value;
  } catch (error) {
    throw rollbackSqliteFailure(
      { exec: () => db.exec(`ROLLBACK TO ${SAVEPOINT}; RELEASE ${SAVEPOINT}`) },
      error,
    );
  }
}

/** Refuses a database without the tables, naming the call that makes them. */
export function assertLocalServiceTables(owner: string, db: SqliteDatabase): void {
  try {
    // The newest column: a database whose migrations were not run again is refused here too.
    db.prepare('SELECT grant_id FROM stitchkit_activity LIMIT 0').all();
  } catch (cause) {
    throw new Error(
      `[stitchkit] ${owner}: the database has no local-service tables of this version. Run runSqliteMigrations(db, LOCAL_SERVICE_MIGRATIONS) first.`,
      { cause },
    );
  }
}

/** An integer column: a handle opened with safe integers answers with a `bigint`. */
export const integerColumn = z.union([z.number(), z.bigint()]).transform(Number);

/** A count read as `SELECT COUNT(*) AS total`. */
export function totalOf(row: unknown): number {
  return z.object({ total: integerColumn }).parse(row).total;
}
