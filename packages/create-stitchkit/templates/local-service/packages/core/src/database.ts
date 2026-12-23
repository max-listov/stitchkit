import { Database } from 'bun:sqlite';
import { chmodSync } from 'node:fs';
import { defineSqliteMigrations, runSqliteMigrations } from 'stitchkit/application';
import { LOCAL_SERVICE_MIGRATIONS } from 'stitchkit/local-service';

/** The product's own tables. Add a migration for every change; never edit one that has run. */
const migrations = defineSqliteMigrations([
  {
    version: 1,
    name: 'switches',
    statements: ['CREATE TABLE switches (name TEXT PRIMARY KEY, is_on INTEGER NOT NULL)'],
  },
]);

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  chmodSync(path, 0o600);
  // FULL: a command marked as sent is still marked after a power cut.
  db.exec(
    'PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;',
  );
  runSqliteMigrations(db, { scope: 'service', migrations });
  runSqliteMigrations(db, LOCAL_SERVICE_MIGRATIONS);
  return db;
}
