import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { createAgentEventSearch } from '../src/agent-runtime/stores/event-search';
import { buildPostgresAgentStore } from '../src/agent-runtime/stores/postgres';
import { sqlConversationPurge } from '../src/agent-runtime/stores/sql-purge';
import { SqlIntegerSchema } from '../src/agent-runtime/stores/sql-rows';
import type { AgentSqlSession } from '../src/agent-runtime/stores/sql-session';
import {
  DEFAULT_SQLITE_FTS_MERGE_PAGES,
  MAX_SQLITE_FTS_MERGE_PAGES,
} from '../src/agent-runtime/stores/sqlite-fts-maintenance';
import {
  sqliteDialect,
  sqliteSession,
} from '../src/agent-runtime/stores/sqlite-transactions';
import { purgeAgentConversation } from '../src/entrypoints/agent-runtime';
import {
  createBunSqliteAgentRuntimeStore,
  createSqliteAgentRuntimeStore,
  type SqliteAgentRuntimeStore,
  type SqliteDatabase,
  type SqliteSearchIndexOptimizeOptions,
  type SqliteValue,
} from '../src/entrypoints/agent-runtime/sqlite/bun';
import { createNodeSqliteAgentRuntimeStore } from '../src/entrypoints/agent-runtime/sqlite/node';
import { sqliteScratchDir } from './support/sqlite-scratch';

const FtsStatsSchema = z.object({
  blocks: SqlIntegerSchema.pipe(z.int().nonnegative()),
  bytes: SqlIntegerSchema.pipe(z.int().nonnegative()),
  segments: SqlIntegerSchema.pipe(z.int().nonnegative()),
});

type FtsStats = z.infer<typeof FtsStatsSchema>;

interface RawSqliteHandle {
  exec(sql: string): void;
  get(sql: string, ...params: SqliteValue[]): unknown;
  all(sql: string, ...params: SqliteValue[]): readonly unknown[];
  run(sql: string, ...params: SqliteValue[]): void;
  close(): void;
}

interface SqliteBackend {
  readonly name: 'bun:sqlite' | 'node:sqlite';
  openStore(filename: string, initialize?: boolean): SqliteAgentRuntimeStore;
  openRaw(filename: string): RawSqliteHandle;
  wrapBoundary(
    filename: string,
    hooks?: {
      onExec?(sql: string): void;
      onPrepare?(sql: string): void;
    },
  ): { database: SqliteDatabase; raw: RawSqliteHandle };
}

function wrapBunRaw(database: Database): RawSqliteHandle {
  return {
    exec: (sql) => database.exec(sql),
    get: (sql, ...params) => database.query(sql).get(...params),
    all: (sql, ...params) => database.query(sql).all(...params),
    run: (sql, ...params) => {
      database.query(sql).run(...params);
    },
    close: () => database.close(),
  };
}

function wrapNodeRaw(database: DatabaseSync): RawSqliteHandle {
  return {
    exec: (sql) => database.exec(sql),
    get: (sql, ...params) => database.prepare(sql).get(...params),
    all: (sql, ...params) => database.prepare(sql).all(...params),
    run: (sql, ...params) => {
      database.prepare(sql).run(...params);
    },
    close: () => database.close(),
  };
}

const BACKENDS: readonly SqliteBackend[] = [
  {
    name: 'bun:sqlite',
    openStore: (filename, initialize) =>
      createBunSqliteAgentRuntimeStore({ filename, initialize }),
    openRaw: (filename) => wrapBunRaw(new Database(filename)),
    wrapBoundary(filename, hooks) {
      const db = new Database(filename);
      db.exec('PRAGMA busy_timeout = 0; PRAGMA foreign_keys = ON;');
      const database: SqliteDatabase = {
        exec(sql) {
          hooks?.onExec?.(sql);
          db.exec(sql);
        },
        prepare(sql) {
          hooks?.onPrepare?.(sql);
          const statement = db.query(sql);
          return {
            get: (...params: SqliteValue[]) => statement.get(...params),
            all: (...params: SqliteValue[]) => statement.all(...params),
            run: (...params: SqliteValue[]) => ({
              changes: statement.run(...params).changes,
            }),
          };
        },
        close: () => db.close(),
      };
      return { database, raw: wrapBunRaw(db) };
    },
  },
  {
    name: 'node:sqlite',
    openStore: (filename, initialize) =>
      createNodeSqliteAgentRuntimeStore({ filename, initialize }),
    openRaw: (filename) => wrapNodeRaw(new DatabaseSync(filename)),
    wrapBoundary(filename, hooks) {
      const db = new DatabaseSync(filename);
      db.exec('PRAGMA busy_timeout = 0; PRAGMA foreign_keys = ON;');
      const database: SqliteDatabase = {
        exec(sql) {
          hooks?.onExec?.(sql);
          db.exec(sql);
        },
        prepare(sql) {
          hooks?.onPrepare?.(sql);
          const statement = db.prepare(sql);
          return {
            get: (...params: SqliteValue[]) => statement.get(...params),
            all: (...params: SqliteValue[]) => statement.all(...params),
            run: (...params: SqliteValue[]) => ({
              changes: Number(statement.run(...params).changes),
            }),
          };
        },
        close: () => db.close(),
      };
      return { database, raw: wrapNodeRaw(db) };
    },
  },
];

const FTS_TABLE = 'stitchkit_agent_runtime_events_fts';

function readFtsStats(raw: RawSqliteHandle): FtsStats {
  const row = raw.get(
    `SELECT
       COUNT(*) AS blocks,
       COALESCE(SUM(length(block)), 0) AS bytes,
       COUNT(DISTINCT CASE WHEN id > 10 THEN id >> 32 END) AS segments
     FROM ${FTS_TABLE}_data`,
  );
  return FtsStatsSchema.parse(row);
}

function readFtsStatsFile(backend: SqliteBackend, filename: string): FtsStats {
  const raw = backend.openRaw(filename);
  try {
    return readFtsStats(raw);
  } finally {
    raw.close();
  }
}

function assertFtsIntegrity(raw: RawSqliteHandle): void {
  raw.exec(`INSERT INTO ${FTS_TABLE}(${FTS_TABLE}) VALUES('integrity-check')`);
}

function assertFtsIntegrityFile(backend: SqliteBackend, filename: string): void {
  const raw = backend.openRaw(filename);
  try {
    assertFtsIntegrity(raw);
  } finally {
    raw.close();
  }
}

function uniqueTokens(prefix: string, count: number): string {
  const parts: string[] = [];
  for (let index = 0; index < count; index += 1) {
    parts.push(`${prefix}_t${index.toString(36)}x${(index * 7919).toString(36)}`);
  }
  return parts.join(' ');
}

/**
 * Seed 3 distinct FTS5 segments totaling well over 4x DEFAULT_SQLITE_FTS_MERGE_PAGES
 * blocks across disposable conversations plus one live conversation.
 */
async function seedMultiSegmentStore(
  backend: SqliteBackend,
  filename: string,
  options: {
    batches: number;
    convsPerBatch: number;
    eventsPerConv: number;
    tokensPerEvent: number;
  },
): Promise<{
  readonly disposableIds: readonly string[];
  readonly purgedSampleTokens: readonly string[];
}> {
  const handle = backend.openStore(filename);
  const disposableIds: string[] = [];
  const purgedSampleTokens: string[] = [];
  try {
    await handle.host.transaction('live-keep', async (scope) => {
      await scope.appendEvent({
        conversationId: 'live-keep',
        kind: 'state/set',
        payload: { text: 'livekeep_anchor_initial alpha bravo charlie' },
      });
    });

    for (let batch = 0; batch < options.batches; batch += 1) {
      await handle.host.transaction(`seed-batch-${batch}`, async (scope) => {
        for (let local = 0; local < options.convsPerBatch; local += 1) {
          const convIndex = batch * options.convsPerBatch + local;
          const conversationId = `drop-${convIndex}`;
          disposableIds.push(conversationId);
          for (let eventIdx = 0; eventIdx < options.eventsPerConv; eventIdx += 1) {
            const marker = `purgedmarker_c${convIndex}_e${eventIdx}`;
            if (eventIdx === 0) purgedSampleTokens.push(marker);
            const body = `${marker} ${uniqueTokens(`b${batch}c${convIndex}e${eventIdx}`, options.tokensPerEvent)}`;
            await scope.appendEvent({
              conversationId,
              kind: 'state/set',
              payload: { text: body },
            });
          }
        }
      });
    }
  } finally {
    await handle.close();
  }
  return { disposableIds, purgedSampleTokens };
}

function replayBaselinePurges(
  backend: SqliteBackend,
  filename: string,
  disposableIds: readonly string[],
  mode: 'unmerged' | 'positive-only',
): FtsStats {
  const raw = backend.openRaw(filename);
  try {
    for (let index = 0; index < disposableIds.length; index += 1) {
      const conversationId = disposableIds[index];
      if (conversationId === undefined) continue;
      raw.exec('BEGIN IMMEDIATE');
      raw.run(
        'INSERT INTO stitchkit_agent_runtime_purged (conversation_id) VALUES (?)',
        conversationId,
      );
      raw.run(
        'DELETE FROM stitchkit_agent_runtime_events WHERE conversation_id = ?',
        conversationId,
      );
      if (mode === 'positive-only') {
        raw.exec(`INSERT INTO ${FTS_TABLE}(${FTS_TABLE}, rank) VALUES('merge', 0)`);
        raw.run(
          `INSERT INTO ${FTS_TABLE}(${FTS_TABLE}, rank) VALUES('merge', ?)`,
          DEFAULT_SQLITE_FTS_MERGE_PAGES,
        );
      }
      raw.exec('COMMIT');

      raw.exec('BEGIN IMMEDIATE');
      raw.run(
        `INSERT INTO stitchkit_agent_runtime_events (
           conversation_id, seq, event_id, schema_version, kind, occurred_at, ignorable, payload
         ) VALUES (?, ?, ?, 1, 'state/set', '2026-06-01T00:00:00.000Z', 0, ?)`,
        'live-keep',
        index + 2,
        `live-evt-${index}`,
        JSON.stringify({ text: `livekeep_interleaved_${index} steady signal` }),
      );
      raw.exec('COMMIT');
    }
    return readFtsStats(raw);
  } finally {
    raw.close();
  }
}

describe('SQLite FTS5 maintenance after purge and payload redaction', () => {
  for (const backend of BACKENDS) {
    describe(backend.name, () => {
      test('sequential purges interleaved with appends bound peak fts_data blocks and shrink far below unmerged and positive-only baselines', async () => {
        const root = await sqliteScratchDir('stitchkit-fts-peak-');
        try {
          const seedPath = join(root, 'seed.sqlite');
          const livePath = join(root, 'live.sqlite');
          const unmergedPath = join(root, 'unmerged.sqlite');
          const positivePath = join(root, 'positive.sqlite');

          const { disposableIds, purgedSampleTokens } = await seedMultiSegmentStore(
            backend,
            seedPath,
            {
              batches: 3,
              convsPerBatch: 4,
              eventsPerConv: 16,
              tokensPerEvent: 1600,
            },
          );

          const initialStats = readFtsStatsFile(backend, seedPath);
          expect(initialStats.segments).toBeGreaterThanOrEqual(3);
          expect(initialStats.blocks).toBeGreaterThan(DEFAULT_SQLITE_FTS_MERGE_PAGES * 4);

          await copyFile(seedPath, livePath);
          await copyFile(seedPath, unmergedPath);
          await copyFile(seedPath, positivePath);

          const live = backend.openStore(livePath);
          let peakBlocks = initialStats.blocks;
          try {
            const search = createAgentEventSearch({
              host: live.host,
              authorizeConversation: () => true,
            });
            const firstPurgedMarker = purgedSampleTokens[0];
            expect(firstPurgedMarker).toBeDefined();
            if (firstPurgedMarker !== undefined) {
              expect(
                await search({
                  requestingConversationId: 'live-keep',
                  query: firstPurgedMarker,
                }),
              ).toHaveLength(1);
            }

            for (let index = 0; index < disposableIds.length; index += 1) {
              const conversationId = disposableIds[index];
              if (conversationId === undefined) continue;
              expect(
                await purgeAgentConversation(live.store, { conversationId }),
              ).toEqual({
                outcome: 'purged',
              });

              await live.store.appendEvent({
                conversationId: 'live-keep',
                kind: 'state/set',
                payload: { text: `livekeep_interleaved_${index} steady signal` },
              });

              const stepStats = readFtsStatsFile(backend, livePath);
              if (stepStats.blocks > peakBlocks) peakBlocks = stepStats.blocks;
            }

            const initialHit = await search({
              requestingConversationId: 'live-keep',
              query: 'livekeep_anchor_initial',
            });
            expect(initialHit).toHaveLength(1);
            expect(initialHit[0]?.conversationId).toBe('live-keep');

            const lastInterleaved = await search({
              requestingConversationId: 'live-keep',
              query: `livekeep_interleaved_${disposableIds.length - 1}`,
            });
            expect(lastInterleaved).toHaveLength(1);

            for (const marker of purgedSampleTokens) {
              const missingHits = await search({
                requestingConversationId: 'live-keep',
                query: marker,
              });
              expect(missingHits).toEqual([]);
            }
          } finally {
            await live.close();
          }

          const finalLive = readFtsStatsFile(backend, livePath);
          const unmergedStats = replayBaselinePurges(
            backend,
            unmergedPath,
            disposableIds,
            'unmerged',
          );
          const positiveOnlyStats = replayBaselinePurges(
            backend,
            positivePath,
            disposableIds,
            'positive-only',
          );

          // Peak bloat stays near the initial index size (no 2x-3.4x blow-up from restarting merges).
          expect(peakBlocks).toBeLessThan(Math.ceil(initialStats.blocks * 1.25));
          // Final blocks and bytes drop sharply vs both unmerged and positive-only baselines.
          expect(finalLive.blocks).toBeLessThan(Math.floor(unmergedStats.blocks * 0.1));
          expect(finalLive.bytes).toBeLessThan(Math.floor(unmergedStats.bytes * 0.1));
          expect(finalLive.blocks).toBeLessThan(
            Math.floor(positiveOnlyStats.blocks * 0.1),
          );
          expect(finalLive.bytes).toBeLessThan(Math.floor(positiveOnlyStats.bytes * 0.1));
          assertFtsIntegrityFile(backend, livePath);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }, 30_000);

      test('multi-step merges with live fts_data exceeding maxPages (> 128 live blocks) bound peak bloat and converge near live size', async () => {
        const root = await sqliteScratchDir('stitchkit-fts-live-big-');
        try {
          const filename = join(root, 'live-big.sqlite');
          const handle = backend.openStore(filename);
          let liveOnlyBlocks = 0;
          let initialBlocks = 0;
          let peakBlocks = 0;
          const disposableIds: string[] = [];
          try {
            await handle.host.transaction('live-keep', async (scope) => {
              for (let index = 0; index < 64; index += 1) {
                await scope.appendEvent({
                  conversationId: 'live-keep',
                  kind: 'state/set',
                  payload: {
                    text: `livebig_anchor_${index} ${uniqueTokens(`lv${index}`, 1600)}`,
                  },
                });
              }
            });
            liveOnlyBlocks = readFtsStatsFile(backend, filename).blocks;
            expect(liveOnlyBlocks).toBeGreaterThan(DEFAULT_SQLITE_FTS_MERGE_PAGES);

            for (let batch = 0; batch < 3; batch += 1) {
              await handle.host.transaction(`big-drop-batch-${batch}`, async (scope) => {
                for (let local = 0; local < 4; local += 1) {
                  const convIndex = batch * 4 + local;
                  const id = `big-drop-${convIndex}`;
                  disposableIds.push(id);
                  for (let evt = 0; evt < 12; evt += 1) {
                    await scope.appendEvent({
                      conversationId: id,
                      kind: 'state/set',
                      payload: {
                        text: `bigdrop_c${convIndex}_e${evt} ${uniqueTokens(`bd${batch}l${local}e${evt}`, 1600)}`,
                      },
                    });
                  }
                }
              });
            }
            const search = createAgentEventSearch({
              host: handle.host,
              authorizeConversation: () => true,
            });
            expect(
              await search({
                requestingConversationId: 'live-keep',
                query: 'bigdrop_c0_e0',
              }),
            ).toHaveLength(1);
            const initial = readFtsStatsFile(backend, filename);
            initialBlocks = initial.blocks;
            peakBlocks = initialBlocks;
            expect(initialBlocks).toBeGreaterThan(DEFAULT_SQLITE_FTS_MERGE_PAGES * 4);

            for (let index = 0; index < disposableIds.length; index += 1) {
              const conversationId = disposableIds[index];
              if (conversationId === undefined) continue;
              expect(
                await purgeAgentConversation(handle.store, { conversationId }),
              ).toEqual({
                outcome: 'purged',
              });
              await handle.store.appendEvent({
                conversationId: 'live-keep',
                kind: 'state/set',
                payload: { text: `livebig_inter_${index}` },
              });
              const step = readFtsStatsFile(backend, filename);
              if (step.blocks > peakBlocks) peakBlocks = step.blocks;
            }

            expect(
              await search({
                requestingConversationId: 'live-keep',
                query: 'livebig_anchor_0',
              }),
            ).toHaveLength(1);
            expect(
              await search({
                requestingConversationId: 'live-keep',
                query: 'livebig_anchor_63',
              }),
            ).toHaveLength(1);
            expect(
              await search({
                requestingConversationId: 'live-keep',
                query: 'bigdrop_c0_e0',
              }),
            ).toEqual([]);
          } finally {
            await handle.close();
          }

          const finalStats = readFtsStatsFile(backend, filename);
          expect(peakBlocks).toBeLessThan(Math.ceil(initialBlocks * 1.2));
          expect(finalStats.blocks).toBeLessThan(Math.ceil(liveOnlyBlocks * 1.4));
          expect(finalStats.blocks).toBeLessThan(Math.floor(initialBlocks * 0.55));
          assertFtsIntegrityFile(backend, filename);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }, 30_000);

      test('empty or absent conversation purge runs zero FTS5 merge statements while event-bearing purge merges in-transaction', async () => {
        const root = await sqliteScratchDir('stitchkit-fts-empty-');
        try {
          const filename = join(root, 'runtime.sqlite');
          const log: string[] = [];
          const { database } = backend.wrapBoundary(filename, {
            onExec: (sql) => log.push(`EXEC:${sql}`),
            onPrepare: (sql) => log.push(`PREP:${sql}`),
          });
          const handle = createSqliteAgentRuntimeStore({ database });
          try {
            await handle.store.appendEvent({
              conversationId: 'kept',
              kind: 'state/set',
              payload: { text: 'kept searchable content' },
            });
            await handle.store.appendEvent({
              conversationId: 'with-events',
              kind: 'state/set',
              payload: { text: 'disposable searchable content' },
            });

            log.length = 0;
            expect(
              await purgeAgentConversation(handle.store, {
                conversationId: 'absent-empty',
              }),
            ).toEqual({ outcome: 'purged' });
            expect(log.filter((entry) => entry.includes("'merge'"))).toEqual([]);

            log.length = 0;
            expect(
              await purgeAgentConversation(handle.store, {
                conversationId: 'with-events',
              }),
            ).toEqual({ outcome: 'purged' });
            const mergeIndices = log
              .map((entry, idx) => (entry.includes("'merge'") ? idx : -1))
              .filter((idx) => idx >= 0);
            const beginIndices = log
              .map((entry, idx) => (entry === 'EXEC:BEGIN IMMEDIATE' ? idx : -1))
              .filter((idx) => idx >= 0);
            const commitIndices = log
              .map((entry, idx) => (entry === 'EXEC:COMMIT' ? idx : -1))
              .filter((idx) => idx >= 0);
            expect(beginIndices).toHaveLength(1);
            expect(commitIndices).toHaveLength(1);
            const beginIndex = beginIndices[0] ?? -1;
            const commitIndex = commitIndices[0] ?? -1;
            expect(mergeIndices.length).toBeGreaterThanOrEqual(2);
            expect(commitIndex).toBeGreaterThan(beginIndex);
            for (const mergeIdx of mergeIndices) {
              expect(mergeIdx).toBeGreaterThan(beginIndex);
              expect(mergeIdx).toBeLessThan(commitIndex);
            }
          } finally {
            await handle.close();
          }
          assertFtsIntegrityFile(backend, filename);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });

      test('injected COMMIT failure after event delete and FTS5 merge rolls back fts_data and preserves searchability', async () => {
        const root = await sqliteScratchDir('stitchkit-fts-rollback-');
        try {
          const filename = join(root, 'runtime.sqlite');
          let failCommit = false;
          let mergeSeenDuringPurge = false;
          const { database, raw } = backend.wrapBoundary(filename, {
            onExec(sql) {
              if (failCommit && sql === 'COMMIT')
                throw new Error('injected commit failure');
            },
            onPrepare(sql) {
              if (failCommit && sql.includes("'merge'")) mergeSeenDuringPurge = true;
            },
          });
          const handle = createSqliteAgentRuntimeStore({ database });
          try {
            for (let batch = 0; batch < 3; batch += 1) {
              await handle.host.transaction(`rb-batch-${batch}`, async (scope) => {
                for (let eventIdx = 0; eventIdx < 4; eventIdx += 1) {
                  await scope.appendEvent({
                    conversationId: 'target',
                    kind: 'state/set',
                    payload: {
                      text: `rollback_target_b${batch}_e${eventIdx} ${uniqueTokens(`rb${batch}e${eventIdx}`, 120)}`,
                    },
                  });
                }
              });
            }
            await handle.store.appendEvent({
              conversationId: 'other',
              kind: 'state/set',
              payload: { text: 'rollback_other_live' },
            });

            const beforeStats = readFtsStats(raw);
            failCommit = true;
            await expect(
              purgeAgentConversation(handle.store, { conversationId: 'target' }),
            ).rejects.toThrow('injected commit failure');
            failCommit = false;

            expect(mergeSeenDuringPurge).toBe(true);
            expect(readFtsStats(raw)).toEqual(beforeStats);
            expect(
              raw.all('SELECT conversation_id FROM stitchkit_agent_runtime_purged'),
            ).toEqual([]);

            const search = createAgentEventSearch({
              host: handle.host,
              authorizeConversation: () => true,
            });
            expect(
              await search({
                requestingConversationId: 'target',
                query: 'rollback_target_b0_e0',
              }),
            ).toHaveLength(1);
            expect(
              await search({
                requestingConversationId: 'other',
                query: 'rollback_other_live',
              }),
            ).toHaveLength(1);
            assertFtsIntegrity(raw);
          } finally {
            await handle.close();
          }
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });

      test('purgeExpiredPayloads compacts fts_data vs unmerged baseline and skips merge on idempotent repeat', async () => {
        const root = await sqliteScratchDir('stitchkit-fts-payload-');
        try {
          const seedPath = join(root, 'seed.sqlite');
          const livePath = join(root, 'live.sqlite');
          const unmergedPath = join(root, 'unmerged.sqlite');

          const seeder = backend.openStore(seedPath);
          const expiredTokens: string[] = [];
          try {
            const sha256 = 'a'.repeat(64);
            for (let batch = 0; batch < 3; batch += 1) {
              await seeder.host.transaction(`payload-batch-${batch}`, async (scope) => {
                for (let idx = 0; idx < 12; idx += 1) {
                  const id = batch * 12 + idx;
                  const marker = `expiredcipher_p${id}`;
                  if (idx === 0) expiredTokens.push(marker);
                  const ciphertext = `${marker} ${uniqueTokens(`cp${id}`, 280)}`;
                  await scope.appendEvent({
                    conversationId: `conv-p-${batch}`,
                    kind: 'provider/payload',
                    occurredAt: '2026-01-01T00:00:00.000Z',
                    payload: {
                      conversationId: `conv-p-${batch}`,
                      invocationId: `inv-${id}`,
                      operationId: `op-${id}`,
                      artifactId: `art-${id}`,
                      sha256,
                      bytes: ciphertext.length,
                      iv: 'iv-0',
                      tag: 'tag-0',
                      ciphertext,
                    },
                  });
                }
              });
            }
            await seeder.store.appendEvent({
              conversationId: 'conv-fresh',
              kind: 'provider/payload',
              occurredAt: '2026-12-01T00:00:00.000Z',
              payload: {
                conversationId: 'conv-fresh',
                invocationId: 'inv-fresh',
                operationId: 'op-fresh',
                artifactId: 'art-fresh',
                sha256,
                bytes: 32,
                iv: 'iv-f',
                tag: 'tag-f',
                ciphertext: 'freshcipher_untouched_token',
              },
            });
          } finally {
            await seeder.close();
          }

          await copyFile(seedPath, livePath);
          await copyFile(seedPath, unmergedPath);

          const mergeLog: string[] = [];
          const { database } = backend.wrapBoundary(livePath, {
            onPrepare(sql) {
              if (sql.includes("'merge'")) mergeLog.push(sql);
            },
          });
          const live = createSqliteAgentRuntimeStore({ database });
          try {
            const search = createAgentEventSearch({
              host: live.host,
              authorizeConversation: () => true,
            });
            const firstExpiredToken = expiredTokens[0];
            expect(firstExpiredToken).toBeDefined();
            if (firstExpiredToken !== undefined) {
              expect(
                await search({
                  requestingConversationId: 'conv-fresh',
                  query: firstExpiredToken,
                }),
              ).toHaveLength(1);
            }

            let totalPurged = 0;
            for (;;) {
              const res = await live.store.purgeExpiredPayloads?.({
                before: '2026-06-01T00:00:00.000Z',
                limit: 9,
              });
              expect(res).toBeDefined();
              if (!res) break;
              totalPurged += res.purged;
              if (!res.hasMore) break;
            }
            expect(totalPurged).toBe(36);
            expect(mergeLog.length).toBeGreaterThan(0);

            // Second idempotent call finds nothing and runs 0 merge statements.
            mergeLog.length = 0;
            const repeat = await live.store.purgeExpiredPayloads?.({
              before: '2026-06-01T00:00:00.000Z',
              limit: 100,
            });
            expect(repeat).toEqual({ purged: 0, freedBytes: 0, hasMore: false });
            expect(mergeLog).toEqual([]);

            expect(
              await search({
                requestingConversationId: 'conv-fresh',
                query: 'freshcipher_untouched_token',
              }),
            ).toHaveLength(1);
            for (const marker of expiredTokens) {
              expect(
                await search({ requestingConversationId: 'conv-fresh', query: marker }),
              ).toEqual([]);
            }
          } finally {
            await live.close();
          }

          // Unmerged baseline: apply identical sorted batch redactions and FTS5 sync without compactEventSearch.
          const unmergedRaw = backend.openRaw(unmergedPath);
          let unmergedStats: FtsStats;
          try {
            const RowSchema = z.object({
              row_id: SqlIntegerSchema,
              conversation_id: z.string(),
              seq: SqlIntegerSchema,
              occurred_at: z.string(),
              payload: z.string(),
            });
            const rows = unmergedRaw
              .all(
                `SELECT row_id, conversation_id, seq, occurred_at, payload
                 FROM stitchkit_agent_runtime_events
                 WHERE kind = 'provider/payload' AND occurred_at < '2026-06-01T00:00:00.000Z'
                 ORDER BY occurred_at ASC, conversation_id ASC, seq ASC`,
              )
              .map((row) => RowSchema.parse(row));
            for (let offset = 0; offset < rows.length; offset += 9) {
              const slice = rows.slice(offset, offset + 9);
              const updated: Array<{
                row_id: number;
                conversation_id: string;
                seq: number;
                occurred_at: string;
                redacted: string;
              }> = [];
              unmergedRaw.exec('BEGIN IMMEDIATE');
              for (const row of slice) {
                const parsed = z
                  .object({
                    conversationId: z.string(),
                    invocationId: z.string(),
                    operationId: z.string(),
                    artifactId: z.string(),
                    sha256: z.string(),
                    bytes: z.number(),
                  })
                  .parse(JSON.parse(row.payload));
                const redacted = JSON.stringify({
                  ...parsed,
                  expiredAt: '2026-06-01T00:00:00.000Z',
                });
                unmergedRaw.run(
                  'UPDATE stitchkit_agent_runtime_events SET payload = ? WHERE conversation_id = ? AND seq = ?',
                  redacted,
                  row.conversation_id,
                  row.seq,
                );
                updated.push({ ...row, redacted });
              }
              updated.sort((left, right) => left.row_id - right.row_id);
              for (const row of updated) {
                unmergedRaw.run(`DELETE FROM ${FTS_TABLE} WHERE rowid = ?`, row.row_id);
                unmergedRaw.run(
                  `INSERT INTO ${FTS_TABLE} (rowid, conversation_id, event_seq, occurred_at, body)
                   VALUES (?, ?, ?, ?, ?)`,
                  row.row_id,
                  row.conversation_id,
                  row.seq,
                  row.occurred_at,
                  row.redacted,
                );
              }
              unmergedRaw.exec('COMMIT');
            }
            unmergedStats = readFtsStats(unmergedRaw);
          } finally {
            unmergedRaw.close();
          }

          const liveStats = readFtsStatsFile(backend, livePath);
          expect(liveStats.blocks).toBeLessThan(Math.floor(unmergedStats.blocks * 0.3));
          expect(liveStats.bytes).toBeLessThan(Math.floor(unmergedStats.bytes * 0.3));
          assertFtsIntegrityFile(backend, livePath);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });

      test('non-monotonic occurred_at payload redaction sorts by rowId so FTS5 stays within one new level-0 segment before compaction', async () => {
        const root = await sqliteScratchDir('stitchkit-fts-nonmono-');
        try {
          const seedPath = join(root, 'seed.sqlite');
          const batchCheckPath = join(root, 'batch-check.sqlite');
          const e2ePath = join(root, 'e2e.sqlite');

          const seeder = backend.openStore(seedPath);
          const sha256 = 'b'.repeat(64);
          try {
            // Insert 24 rows across 3 conversations with strictly DESCENDING occurred_at so
            // ORDER BY occurred_at ASC returns rows in strictly DESCENDING row_id order.
            await seeder.host.transaction('nonmono-seed', async (scope) => {
              for (let idx = 0; idx < 24; idx += 1) {
                const conv = `conv-nm-${idx % 3}`;
                const day = String(28 - idx).padStart(2, '0');
                const ciphertext = `nonmono_cipher_${idx} shared_payload_token ${uniqueTokens(`nm${idx}`, 260)}`;
                await scope.appendEvent({
                  conversationId: conv,
                  kind: 'provider/payload',
                  occurredAt: `2026-01-${day}T00:00:00.000Z`,
                  payload: {
                    conversationId: conv,
                    invocationId: `nm-inv-${idx}`,
                    operationId: 'shared_operation_id',
                    artifactId: `nm-art-${idx}`,
                    sha256,
                    bytes: ciphertext.length,
                    iv: 'iv-nm',
                    tag: 'tag-nm',
                    ciphertext,
                  },
                });
              }
            });
            expect(await seeder.optimizeSearchIndex()).toEqual({ done: true });
          } finally {
            await seeder.close();
          }

          const beforeStats = readFtsStatsFile(backend, seedPath);
          expect(beforeStats.segments).toBe(1);

          await copyFile(seedPath, batchCheckPath);
          await copyFile(seedPath, e2ePath);

          // Part A: invoke syncUpdatedEventSearchBatch directly with descending rowIds and
          // verify BEFORE compactEventSearch that FTS5 added at most 1 level-0 segment (<= 2 total).
          const { database: batchDb, raw: batchRaw } =
            backend.wrapBoundary(batchCheckPath);
          try {
            const RowSchema = z.object({
              row_id: SqlIntegerSchema,
              conversation_id: z.string(),
              seq: SqlIntegerSchema,
              occurred_at: z.string(),
              payload: z.string(),
            });
            const descendingRows = batchRaw
              .all(
                `SELECT row_id, conversation_id, seq, occurred_at, payload
                 FROM stitchkit_agent_runtime_events
                 WHERE kind = 'provider/payload'
                 ORDER BY occurred_at ASC, conversation_id ASC, seq ASC`,
              )
              .map((row) => RowSchema.parse(row));
            expect(descendingRows).toHaveLength(24);
            expect(
              (descendingRows[0]?.row_id ?? 0) > (descendingRows.at(-1)?.row_id ?? 0),
            ).toBe(true);

            const session = sqliteSession(batchDb);
            batchDb.exec('BEGIN IMMEDIATE');
            const batchPayload = descendingRows.map((row) => {
              const parsed = z
                .object({
                  conversationId: z.string(),
                  invocationId: z.string(),
                  operationId: z.string(),
                  artifactId: z.string(),
                  sha256: z.string(),
                  bytes: z.number(),
                })
                .parse(JSON.parse(row.payload));
              return {
                rowId: row.row_id,
                conversationId: row.conversation_id,
                seq: row.seq,
                occurredAt: row.occurred_at,
                payload: JSON.stringify({
                  ...parsed,
                  expiredAt: '2026-06-01T00:00:00.000Z',
                }),
              };
            });
            await sqliteDialect.syncUpdatedEventSearchBatch?.(session, batchPayload);
            batchDb.exec(
              `INSERT INTO ${FTS_TABLE}(${FTS_TABLE}, rank) VALUES('merge', 0)`,
            );
            const preCompactStats = readFtsStats(batchRaw);
            batchDb.exec('COMMIT');

            // Unsorted batch sync produces ~10+ segments here; sorted rowId sync adds <= 1 segment.
            expect(preCompactStats.segments).toBeLessThanOrEqual(2);
            assertFtsIntegrity(batchRaw);
          } finally {
            batchDb.close();
          }

          // Part B: end-to-end purgeExpiredPayloads compacts cleanly to 1 small segment.
          const e2e = backend.openStore(e2ePath);
          try {
            const res = await e2e.store.purgeExpiredPayloads?.({
              before: '2026-06-01T00:00:00.000Z',
              limit: 24,
            });
            expect(res?.purged).toBe(24);
            expect(res?.hasMore).toBe(false);
          } finally {
            await e2e.close();
          }
          const e2eStats = readFtsStatsFile(backend, e2ePath);
          expect(e2eStats.segments).toBe(1);
          expect(e2eStats.blocks).toBeLessThan(Math.floor(beforeStats.blocks * 0.3));
          expect(e2eStats.bytes).toBeLessThan(Math.floor(beforeStats.bytes * 0.3));
          assertFtsIntegrityFile(backend, e2ePath);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });
    });
  }

  test('optimizeSearchIndex compacts FTS5 segments in full or bounded maxPages steps and validates options', async () => {
    const root = await sqliteScratchDir('stitchkit-fts-opt-');
    try {
      for (const backend of BACKENDS) {
        const tag = backend.name.replace(':', '-');
        const seedPath = join(root, `${tag}-seed.sqlite`);
        const fullPath = join(root, `${tag}-full.sqlite`);
        const smallStepPath = join(root, `${tag}-small.sqlite`);
        const largeStepPath = join(root, `${tag}-large.sqlite`);

        const { disposableIds } = await seedMultiSegmentStore(backend, seedPath, {
          batches: 4,
          convsPerBatch: 2,
          eventsPerConv: 5,
          tokensPerEvent: 260,
        });

        // Create tombstones without merging so optimizeSearchIndex has real multi-segment work.
        const rawSeed = backend.openRaw(seedPath);
        try {
          rawSeed.exec('BEGIN IMMEDIATE');
          for (const id of disposableIds.slice(0, 6)) {
            rawSeed.run(
              'DELETE FROM stitchkit_agent_runtime_events WHERE conversation_id = ?',
              id,
            );
          }
          rawSeed.exec('COMMIT');
        } finally {
          rawSeed.close();
        }

        const beforeStats = readFtsStatsFile(backend, seedPath);
        expect(beforeStats.segments).toBeGreaterThan(1);
        expect(beforeStats.blocks).toBeGreaterThan(40);

        await copyFile(seedPath, fullPath);
        await copyFile(seedPath, smallStepPath);
        await copyFile(seedPath, largeStepPath);

        // 1. Full optimizeSearchIndex() compacts to a single segment and returns { done: true }.
        const fullHandle = backend.openStore(fullPath);
        try {
          expect(await fullHandle.optimizeSearchIndex()).toEqual({ done: true });
          const search = createAgentEventSearch({
            host: fullHandle.host,
            authorizeConversation: () => true,
          });
          expect(
            await search({
              requestingConversationId: 'live-keep',
              query: 'livekeep_anchor_initial',
            }),
          ).toHaveLength(1);
          expect(
            await search({
              requestingConversationId: 'live-keep',
              query: 'purgedmarker_c0_e0',
            }),
          ).toEqual([]);
        } finally {
          await fullHandle.close();
        }
        const fullAfter = readFtsStatsFile(backend, fullPath);
        expect(fullAfter.segments).toBe(1);
        expect(fullAfter.blocks).toBeLessThan(beforeStats.blocks);
        assertFtsIntegrityFile(backend, fullPath);

        // 2. Bounded incremental optimizeSearchIndex({ maxPages }) advances in steps until { done: true }.
        const smallOpts: SqliteSearchIndexOptimizeOptions = { maxPages: 4 };
        const smallHandle = backend.openStore(smallStepPath);
        let smallSteps = 0;
        try {
          const first = await smallHandle.optimizeSearchIndex(smallOpts);
          expect(first).toEqual({ done: false });
          smallSteps = 1;
          let done = false;
          while (!done && smallSteps < 200) {
            const next = await smallHandle.optimizeSearchIndex(smallOpts);
            smallSteps += 1;
            done = next.done;
          }
          expect(done).toBe(true);
          expect(smallSteps).toBeGreaterThan(2);
        } finally {
          await smallHandle.close();
        }
        const smallAfter = readFtsStatsFile(backend, smallStepPath);
        expect(smallAfter.segments).toBe(1);
        expect(smallAfter.blocks).toBeLessThan(beforeStats.blocks);
        assertFtsIntegrityFile(backend, smallStepPath);

        // Larger maxPages completes in strictly fewer steps, proving maxPages is load-bearing.
        const largeHandle = backend.openStore(largeStepPath);
        let largeSteps = 0;
        try {
          let done = false;
          while (!done && largeSteps < 200) {
            const next = await largeHandle.optimizeSearchIndex({ maxPages: 128 });
            largeSteps += 1;
            done = next.done;
          }
          expect(done).toBe(true);
          expect(largeSteps).toBeLessThan(smallSteps);
        } finally {
          await largeHandle.close();
        }
        assertFtsIntegrityFile(backend, largeStepPath);

        // 3. Invalid maxPages (including signed 32-bit FTS5 overflow values) rejects eagerly
        // with TypeError without opening any transaction, and valid getters are read once.
        const sqlSeen: string[] = [];
        const { database: spyDb } = backend.wrapBoundary(fullPath, {
          onExec: (sql) => sqlSeen.push(sql),
          onPrepare: (sql) => sqlSeen.push(sql),
        });
        const spyHandle = createSqliteAgentRuntimeStore({ database: spyDb });
        try {
          sqlSeen.length = 0;
          for (const bad of [
            0,
            -1,
            1.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            MAX_SQLITE_FTS_MERGE_PAGES + 1,
            4_294_967_296,
            Number.MAX_SAFE_INTEGER,
          ]) {
            await expect(
              spyHandle.optimizeSearchIndex({ maxPages: bad }),
            ).rejects.toThrow(TypeError);
          }
          expect(sqlSeen).toEqual([]);

          let getterReads = 0;
          const onceOptions: SqliteSearchIndexOptimizeOptions = {
            get maxPages() {
              getterReads += 1;
              return 4;
            },
          };
          expect(await spyHandle.optimizeSearchIndex(onceOptions)).toEqual({
            done: true,
          });
          expect(getterReads).toBe(1);

          // 4. Re-entrant call inside host.transaction is refused.
          await expect(
            spyHandle.host.transaction('live-keep', () =>
              spyHandle.optimizeSearchIndex(),
            ),
          ).rejects.toThrow('inside its own transaction scope');
        } finally {
          await spyHandle.close();
        }

        // 5. Closed store refuses optimizeSearchIndex.
        await expect(spyHandle.optimizeSearchIndex()).rejects.toThrow('closing');

        // 6. Missing FTS5 virtual table fails loudly on both bun:sqlite and node:sqlite.
        const brokenPath = join(root, `${tag}-broken-missing-fts.sqlite`);
        const setupBroken = backend.openStore(brokenPath);
        try {
          await setupBroken.store.appendEvent({
            conversationId: 'broken-conv',
            kind: 'state/set',
            payload: { text: 'exists before fts table drop' },
          });
        } finally {
          await setupBroken.close();
        }
        const rawBroken = backend.openRaw(brokenPath);
        try {
          rawBroken.exec(
            `DROP TRIGGER stitchkit_agent_runtime_events_fts_delete;
             DROP TRIGGER stitchkit_agent_runtime_events_fts_insert;
             DROP TABLE ${FTS_TABLE};`,
          );
        } finally {
          rawBroken.close();
        }
        const brokenStore = backend.openStore(brokenPath, false);
        try {
          await expect(brokenStore.optimizeSearchIndex()).rejects.toThrow(
            /no such table/i,
          );
          await expect(brokenStore.optimizeSearchIndex({ maxPages: 8 })).rejects.toThrow(
            /no such table/i,
          );
          await expect(
            purgeAgentConversation(brokenStore.store, { conversationId: 'broken-conv' }),
          ).rejects.toThrow(/no such table/i);
        } finally {
          await brokenStore.close();
        }

        // 7. busy_timeout = 0 lock contention fails promptly rather than blocking, then succeeds after release.
        const lockHandle = backend.openStore(fullPath);
        const locker = backend.openRaw(fullPath);
        try {
          locker.exec('BEGIN IMMEDIATE');
          await expect(lockHandle.optimizeSearchIndex()).rejects.toThrow(/locked/i);
          locker.exec('ROLLBACK');
          expect(await lockHandle.optimizeSearchIndex()).toEqual({ done: true });
        } finally {
          locker.close();
          await lockHandle.close();
        }
      }

      // 8. readOnly: true on node:sqlite refuses optimizeSearchIndex cleanly.
      const roPath = join(root, 'node-sqlite-full.sqlite');
      const readOnly = createNodeSqliteAgentRuntimeStore({
        filename: roPath,
        readOnly: true,
        initialize: false,
      });
      try {
        await expect(readOnly.optimizeSearchIndex()).rejects.toThrow(/readonly/i);
        await expect(readOnly.optimizeSearchIndex({ maxPages: 8 })).rejects.toThrow(
          /readonly/i,
        );
      } finally {
        await readOnly.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('Postgres dialect omits compactEventSearch and purge runs zero extra SELECT or FTS statements', async () => {
    const { dialect } = buildPostgresAgentStore<object>({
      transaction: async (work) => work({}),
      query: async () => [],
    });
    expect(dialect.compactEventSearch).toBeUndefined();

    const executed: string[] = [];
    const stubSession: AgentSqlSession = {
      async all(sql) {
        executed.push(sql);
        return [];
      },
      async get(sql) {
        executed.push(sql);
        return undefined;
      },
      async run(sql) {
        executed.push(sql);
      },
    };
    const purge = sqlConversationPurge(dialect);
    await purge.remove(stubSession, 'pg-conv');

    expect(executed.some((sql) => /\bSELECT\b/i.test(sql))).toBe(false);
    expect(executed.some((sql) => /merge|optimize|_fts/i.test(sql))).toBe(false);
    expect(executed[0]).toBe(
      `INSERT INTO ${dialect.tables.purged} (conversation_id) VALUES (?)`,
    );
    expect(executed.at(-1)).toBe(
      `DELETE FROM ${dialect.tables.children} WHERE parent_conversation_id = ? OR child_conversation_id = ?`,
    );
    expect(executed).toHaveLength(dialect.conversationTables.length + 2);
  });
});
