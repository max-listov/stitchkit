import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runSqliteMigrations } from 'stitchkit/application';
import { env, projectRoot } from './env';
import { inquiryMigrations } from './inquiries-tables';

let current: Database | undefined;

/** The database of this process, made on first use and brought to its tables. */
export function database(): Database {
  if (current) return current;
  const path = resolve(projectRoot, env.DATABASE_PATH);
  mkdirSync(dirname(path), { recursive: true });
  const opened = new Database(path, { create: true, strict: true });
  try {
    // Readable by the account that runs the site and by nobody else.
    chmodSync(path, 0o600);
    // WAL lets the list be read while an inquiry is written.
    opened.run('PRAGMA journal_mode = WAL');
    opened.run('PRAGMA busy_timeout = 5000');
    runSqliteMigrations(opened, { scope: 'inquiries', migrations: inquiryMigrations });
  } catch (error) {
    opened.close();
    throw error;
  }
  current = opened;
  return opened;
}

export function closeDatabase(): void {
  current?.close();
  current = undefined;
}
