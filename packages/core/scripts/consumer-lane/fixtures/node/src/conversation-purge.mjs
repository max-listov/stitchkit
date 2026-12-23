// biome-ignore-all lint/plugin/no-unapproved-dynamic-import: which entrypoint an installed program loads depends on the runtime it was started in.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AgentConversationPurgedError,
  AgentConversationPurgeInputSchema,
  AgentConversationPurgeResultSchema,
  AgentMessageSchema,
  AgentRunSchema,
  createMemoryAgentRuntimeStore,
  purgeAgentConversation,
} from 'stitchkit/agent-runtime';

// Built-in SQLite bindings are conditional runtime leaves, not interchangeable imports.
const sqliteModule = process.versions.bun
  ? await import('stitchkit/agent-runtime/sqlite/bun')
  : await import('stitchkit/agent-runtime/sqlite/node');
const open = process.versions.bun
  ? sqliteModule.createBunSqliteAgentRuntimeStore
  : sqliteModule.createNodeSqliteAgentRuntimeStore;
const Database = process.versions.bun
  ? (await import('bun:sqlite')).Database
  : (await import('node:sqlite')).DatabaseSync;

function admission(conversationId, suffix = '1') {
  const timestamp = '2026-08-31T00:00:00.000Z';
  const input = AgentMessageSchema.parse({
    schemaVersion: 1,
    id: `input-${suffix}`,
    conversationId,
    role: 'user',
    status: 'committed',
    parts: [{ type: 'text', text: 'retained payload' }],
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const run = AgentRunSchema.parse({
    schemaVersion: 1,
    id: `run-${suffix}`,
    conversationId,
    inputMessageIds: [input.id],
    assistantMessageId: `assistant-${suffix}`,
    state: 'queued',
    revision: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  return { input, run, idempotencyKey: `key-${suffix}` };
}

async function exercise(store) {
  const input = admission('target');
  assert.equal((await store.acceptInputAndAssignRun(input)).outcome, 'applied');
  assert.deepEqual(await purgeAgentConversation(store, { conversationId: 'target' }), {
    outcome: 'active',
    runIds: ['run-1'],
  });
  assert.equal(
    (
      await store.recoverRun({
        conversationId: 'target',
        runId: 'run-1',
        expectedRevision: 0,
        action: 'abandon',
      })
    ).outcome,
    'applied',
  );
  const other = admission('other');
  await store.acceptInputAndAssignRun(other);
  const before = await store.loadSnapshot('other');
  const current = await store.loadSnapshot('target');
  assert.equal(
    (
      await purgeAgentConversation(store, {
        conversationId: 'target',
        expectedVersion: 0,
      })
    ).outcome,
    'conflict',
  );
  const request = AgentConversationPurgeInputSchema.parse({
    conversationId: 'target',
    expectedVersion: current.version,
  });
  assert.deepEqual(
    AgentConversationPurgeResultSchema.parse(
      await purgeAgentConversation(store, request),
    ),
    { outcome: 'purged' },
  );
  assert.deepEqual((await store.loadSnapshot('target')).messages, []);
  assert.equal(
    await store.loadRun({ conversationId: 'target', runId: 'run-1' }),
    undefined,
  );
  assert.deepEqual(await store.loadSnapshot('other'), before);
  assert.deepEqual(
    (await store.scanRecoverable({ limit: 10 })).items.map(
      ({ conversationId }) => conversationId,
    ),
    ['other'],
  );
  await assert.rejects(
    store.acceptInputAndAssignRun(input),
    AgentConversationPurgedError,
  );
  await assert.rejects(
    store.acceptInputAndAssignRun(admission('target', 'new')),
    AgentConversationPurgedError,
  );
  await assert.rejects(
    store.recoverRun({
      conversationId: 'target',
      runId: 'run-1',
      expectedRevision: 0,
      action: 'requeue',
    }),
    AgentConversationPurgedError,
  );
  assert.deepEqual(await purgeAgentConversation(store, request), {
    outcome: 'already_purged',
  });
  const removeFirst = purgeAgentConversation(store, { conversationId: 'absent' });
  await assert.rejects(
    store.acceptInputAndAssignRun(admission('absent')),
    AgentConversationPurgedError,
  );
  assert.equal((await removeFirst).outcome, 'purged');
}

await exercise(createMemoryAgentRuntimeStore());
const { purgeConversation: _purge, ...unsupported } = createMemoryAgentRuntimeStore();
assert.deepEqual(
  await purgeAgentConversation(unsupported, { conversationId: 'target' }),
  {
    outcome: 'unsupported',
  },
);
const root = await mkdtemp(path.join(tmpdir(), 'stitchkit-packed-purge-'));
const filename = path.join(root, 'runtime.sqlite');
let handle = open({ filename });
try {
  await exercise(handle.store);
  assert.deepEqual(
    (await handle.conversations.list({ limit: 10 })).items.map(
      ({ conversationId }) => conversationId,
    ),
    ['other'],
  );
  assert.deepEqual(
    (
      await handle.conversations.messages({
        conversationId: 'target',
        direction: 'before',
        limit: 10,
      })
    ).items,
    [],
  );
  await handle.close();
  handle = open({ filename });
  assert.deepEqual(
    await purgeAgentConversation(handle.store, { conversationId: 'target' }),
    {
      outcome: 'already_purged',
    },
  );
  await assert.rejects(
    handle.store.acceptInputAndAssignRun(admission('target')),
    AgentConversationPurgedError,
  );
  await handle.close();

  // Exercise real binding rollback and reopen after a mid-delete storage error.
  const db = new Database(filename);
  let inject = true;
  const boundary = {
    exec: (sql) => db.exec(sql),
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        get: (...values) => statement.get(...values),
        all: (...values) => statement.all(...values),
        run(...values) {
          const result = statement.run(...values);
          if (inject && sql.startsWith('DELETE FROM stitchkit_agent_runtime_admissions'))
            throw new Error('injected purge failure');
          return { changes: Number(result.changes) };
        },
      };
    },
    close: () => db.close(),
  };
  handle = sqliteModule.createSqliteAgentRuntimeStore({ database: boundary });
  await handle.store.recoverRun({
    conversationId: 'other',
    runId: 'run-1',
    expectedRevision: 0,
    action: 'abandon',
  });
  const snapshot = await handle.store.loadSnapshot('other');
  await assert.rejects(
    purgeAgentConversation(handle.store, { conversationId: 'other' }),
    /injected purge failure/,
  );
  inject = false;
  await handle.close();
  handle = open({ filename });
  assert.deepEqual(await handle.store.loadSnapshot('other'), snapshot);
  assert.equal(
    (await handle.store.acceptInputAndAssignRun(admission('other'))).outcome,
    'duplicate',
  );
  assert.deepEqual(
    await purgeAgentConversation(handle.store, { conversationId: 'other' }),
    {
      outcome: 'purged',
    },
  );
  await handle.close();

  await exerciseFtsMaintenance(path.join(root, 'fts-maintenance.sqlite'));
  console.log(`packed conversation purge: ok (${process.versions.bun ? 'bun' : 'node'})`);
} finally {
  await handle.close();
  await rm(root, { recursive: true, force: true });
}

async function exerciseFtsMaintenance(ftsFilename) {
  const fts = open({ filename: ftsFilename });
  try {
    await fts.host.transaction('fts-live', async (scope) => {
      await scope.appendEvent({
        conversationId: 'fts-live',
        kind: 'state/set',
        payload: { text: 'packed_live_anchor_token' },
      });
    });
    const disposable = [];
    for (let batch = 0; batch < 3; batch += 1) {
      await fts.host.transaction(`fts-seed-${batch}`, async (scope) => {
        for (let local = 0; local < 2; local += 1) {
          const id = `fts-drop-${batch * 2 + local}`;
          disposable.push(id);
          for (let evt = 0; evt < 4; evt += 1) {
            const words = Array.from(
              { length: 180 },
              (_, i) => `pk_b${batch}_${local}_${evt}_${i.toString(36)}`,
            ).join(' ');
            await scope.appendEvent({
              conversationId: id,
              kind: 'state/set',
              payload: { text: `packed_purged_${batch}_${local}_${evt} ${words}` },
            });
          }
        }
      });
    }
    const inspect = () => {
      const db = new Database(ftsFilename);
      try {
        const row = db
          .prepare(
            'SELECT COUNT(*) AS blocks, COALESCE(SUM(length(block)), 0) AS bytes, COUNT(DISTINCT CASE WHEN id > 10 THEN id >> 32 END) AS segments FROM stitchkit_agent_runtime_events_fts_data',
          )
          .get();
        return {
          blocks: Number(row.blocks),
          bytes: Number(row.bytes),
          segments: Number(row.segments),
        };
      } finally {
        db.close();
      }
    };
    const countMatches = (term) => {
      const db = new Database(ftsFilename);
      try {
        return db
          .prepare(
            'SELECT conversation_id FROM stitchkit_agent_runtime_events_fts WHERE stitchkit_agent_runtime_events_fts MATCH ?',
          )
          .all(term).length;
      } finally {
        db.close();
      }
    };

    // Phase 1: prove automatic in-transaction FTS5 compaction on purge BEFORE any optimizeSearchIndex call.
    const before = inspect();
    assert.equal(countMatches('packed_purged_0_0_0'), 1);
    for (const conversationId of disposable) {
      assert.deepEqual(await purgeAgentConversation(fts.store, { conversationId }), {
        outcome: 'purged',
      });
    }
    const afterPurge = inspect();
    assert.ok(
      afterPurge.blocks < before.blocks,
      `expected purge compaction blocks ${afterPurge.blocks} < ${before.blocks}`,
    );
    assert.ok(
      afterPurge.bytes < before.bytes,
      `expected purge compaction bytes ${afterPurge.bytes} < ${before.bytes}`,
    );
    assert.equal(countMatches('packed_live_anchor_token'), 1);
    assert.equal(countMatches('packed_purged_0_0_0'), 0);

    // Phase 2: seed unmerged multi-segment tombstones and prove bounded optimizeSearchIndex({ maxPages: 2 }) steps.
    for (let batch = 0; batch < 3; batch += 1) {
      await fts.host.transaction(`opt-seed-${batch}`, async (scope) => {
        for (let evt = 0; evt < 8; evt += 1) {
          const words = Array.from(
            { length: 240 },
            (_, i) => `opt_b${batch}_${evt}_${i.toString(36)}`,
          ).join(' ');
          await scope.appendEvent({
            conversationId: `opt-conv-${batch}`,
            kind: 'state/set',
            payload: { text: `packed_opt_${batch}_${evt} ${words}` },
          });
        }
      });
    }
    const rawDelete = new Database(ftsFilename);
    try {
      rawDelete.exec('BEGIN IMMEDIATE');
      rawDelete
        .prepare(
          'DELETE FROM stitchkit_agent_runtime_events WHERE conversation_id IN (?, ?)',
        )
        .run('opt-conv-0', 'opt-conv-1');
      rawDelete.exec('COMMIT');
    } finally {
      rawDelete.close();
    }
    const beforeOpt = inspect();
    assert.ok(
      beforeOpt.segments > 1,
      `expected > 1 segment before optimize, got ${beforeOpt.segments}`,
    );

    let done = false;
    let steps = 0;
    while (!done && steps < 128) {
      done = (await fts.optimizeSearchIndex({ maxPages: 2 })).done;
      steps += 1;
    }
    assert.equal(done, true);
    assert.ok(steps > 1, `expected bounded maxPages: 2 to take > 1 step, took ${steps}`);
    const afterStepOpt = inspect();
    assert.equal(afterStepOpt.segments, 1);
    assert.ok(
      afterStepOpt.blocks < beforeOpt.blocks,
      `expected step optimize blocks ${afterStepOpt.blocks} < ${beforeOpt.blocks}`,
    );
    assert.ok(
      afterStepOpt.bytes < beforeOpt.bytes,
      `expected step optimize bytes ${afterStepOpt.bytes} < ${beforeOpt.bytes}`,
    );

    assert.deepEqual(await fts.optimizeSearchIndex(), { done: true });
    await fts.close();

    const checkDb = new Database(ftsFilename);
    try {
      checkDb.exec(
        "INSERT INTO stitchkit_agent_runtime_events_fts(stitchkit_agent_runtime_events_fts) VALUES('integrity-check')",
      );
    } finally {
      checkDb.close();
    }
    assert.equal(countMatches('packed_live_anchor_token'), 1);
    assert.equal(countMatches('packed_opt_2_0'), 1);
    assert.equal(countMatches('packed_opt_0_0'), 0);
  } finally {
    await fts.close();
  }
}
