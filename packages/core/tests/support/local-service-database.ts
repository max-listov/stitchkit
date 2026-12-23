import { Database } from 'bun:sqlite';
import {
  runSqliteMigrations,
  type SqliteDatabase,
} from '../../src/entrypoints/application';
import { LOCAL_SERVICE_MIGRATIONS } from '../../src/entrypoints/local-service';

/** A database with the local-service tables; `':memory:'` unless a test needs a file. */
export function localServiceDatabase(path = ':memory:'): SqliteDatabase {
  const db = new Database(path, { create: true, readwrite: true });
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 0;');
  runSqliteMigrations(db, LOCAL_SERVICE_MIGRATIONS);
  return db;
}

/** A clock a test moves by hand. */
export function handClock(start = 1_000_000): {
  now: () => number;
  pass: (ms: number) => void;
} {
  let at = start;
  return {
    now: () => at,
    pass(ms) {
      at += ms;
    },
  };
}

/** The `code` of the error `call` throws, or what it answered. */
export function codeOf(call: () => unknown): unknown {
  try {
    return { answered: call() };
  } catch (error) {
    return error instanceof Error && 'code' in error ? error.code : error;
  }
}
