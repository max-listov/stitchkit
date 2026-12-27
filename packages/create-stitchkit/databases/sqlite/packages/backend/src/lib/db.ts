import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { env, projectRoot } from '@app/config';
import { runSqliteMigrations } from 'stitchkit/application';
import { migrations } from './migrations';
import { partMigrations } from './part-migrations';

/**
 * Opens the file, makes it on first use and brings its tables to this source. Every migration
 * is one transaction: an interrupted one leaves nothing behind and runs again next time.
 */
export function openDatabase(path: string, tables = migrations): Database {
  mkdirSync(dirname(path), { recursive: true });
  const opened = new Database(path, { create: true, strict: true });
  try {
    // Readable by the account that runs the application and by nobody else.
    chmodSync(path, 0o600);
    // WAL lets a read and a write run together; a second process waits up to five seconds.
    opened.run('PRAGMA journal_mode = WAL');
    opened.run('PRAGMA busy_timeout = 5000');
    opened.run('PRAGMA foreign_keys = ON');
    runSqliteMigrations(opened, { scope: 'application', migrations: tables });
    for (const [scope, changes] of Object.entries(partMigrations)) {
      // Each part counts its own versions, so it keeps its own record of them.
      runSqliteMigrations(opened, {
        scope,
        ledger: `${scope}_migrations`,
        migrations: changes,
      });
    }
    return opened;
  } catch (error) {
    opened.close();
    throw error;
  }
}

let current: Database | undefined;

/** The database of this process. The first caller opens it. */
export function database(): Database {
  current ??= openDatabase(resolve(projectRoot, env.DATABASE_PATH));
  return current;
}

export function closeDatabase(): void {
  current?.close();
  current = undefined;
}
