import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { CountRowSchema } from './sql-rows';
import type { AgentSqlSession } from './sql-session';

/**
 * Default per-step output page budget for automatic incremental FTS5 merges
 * run after conversation purges and expired payload redactions.
 */
export const DEFAULT_SQLITE_FTS_MERGE_PAGES = 128;

/**
 * Maximum signed 32-bit integer accepted by SQLite FTS5's `'merge'` command
 * (`sqlite3_value_int()` truncates larger integers modulo 2^32).
 */
export const MAX_SQLITE_FTS_MERGE_PAGES = 0x7fff_ffff;

/** Bounded incremental options for {@link SqliteAgentRuntimeStore.optimizeSearchIndex}. */
export interface SqliteSearchIndexOptimizeOptions {
  /** Maximum FTS5 B-tree output pages to merge in one step; omit for a full `'optimize'`. */
  readonly maxPages?: number;
}

/** Refuse a `maxPages` budget outside SQLite FTS5's positive signed 32-bit integer range. */
export function assertSqliteFtsMergePages(maxPages: number): void {
  assertPositiveSafeInteger('maxPages', maxPages, TypeError, { absent: 'refused' });
  if (maxPages > MAX_SQLITE_FTS_MERGE_PAGES) {
    throw new TypeError(
      `maxPages must be at most ${MAX_SQLITE_FTS_MERGE_PAGES}, received ${maxPages}`,
    );
  }
}

async function readTotalChanges(session: AgentSqlSession): Promise<number> {
  const row = await session.get('SELECT total_changes() AS count');
  return CountRowSchema.parse(row).count;
}

async function runSqliteEventSearchMergeStep(
  session: AgentSqlSession,
  ftsTable: string,
  maxPages: number,
): Promise<{ readonly done: boolean }> {
  await session.run(`INSERT INTO ${ftsTable}(${ftsTable}, rank) VALUES('merge', 0)`);
  const beforePositive = await readTotalChanges(session);
  await session.run(`INSERT INTO ${ftsTable}(${ftsTable}, rank) VALUES('merge', ?)`, [
    maxPages,
  ]);
  const afterPositive = await readTotalChanges(session);
  if (afterPositive - beforePositive >= 2) {
    return { done: false };
  }
  await session.run(`INSERT INTO ${ftsTable}(${ftsTable}, rank) VALUES('merge', ?)`, [
    -maxPages,
  ]);
  const afterNegative = await readTotalChanges(session);
  return { done: afterNegative - afterPositive < 2 };
}

/**
 * Execute one bounded incremental FTS5 `'merge'` step inside the active write transaction.
 *
 * Follows SQLite's three-step protocol so an already in-progress merge is advanced rather than
 * abandoned and restarted:
 * 1. `merge(0)` flushes pending in-transaction hash-table entries without B-tree work.
 * 2. `merge(+maxPages)` advances any active merge or eligible level; if `total_changes()` grows
 *    by at least 2, budget was spent and work remains (`{ done: false }`).
 * 3. Otherwise `merge(-maxPages)` starts a cross-level merge even below `automerge`; fewer than
 *    2 changes means the index is already compacted (`{ done: true }`).
 */
export async function stepSqliteEventSearchMerge(
  session: AgentSqlSession,
  ftsTable: string,
  maxPages: number,
): Promise<{ readonly done: boolean }> {
  assertSqliteFtsMergePages(maxPages);
  return runSqliteEventSearchMergeStep(session, ftsTable, maxPages);
}

/**
 * Run either a bounded incremental FTS5 merge (`maxPages` set) or a full `'optimize'`
 * (`maxPages` omitted) inside the active write transaction.
 */
export async function optimizeSqliteEventSearch(
  session: AgentSqlSession,
  ftsTable: string,
  options?: SqliteSearchIndexOptimizeOptions,
): Promise<{ readonly done: boolean }> {
  const maxPages = options?.maxPages;
  if (maxPages !== undefined) {
    assertSqliteFtsMergePages(maxPages);
    return runSqliteEventSearchMergeStep(session, ftsTable, maxPages);
  }
  await session.run(`INSERT INTO ${ftsTable}(${ftsTable}) VALUES('optimize')`);
  return { done: true };
}
