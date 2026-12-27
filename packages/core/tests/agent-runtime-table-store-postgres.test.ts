/**
 * Real PostgreSQL proof of the ORM-neutral application-table store port:
 *
 * 1. An autoincrement `seq` + `READ COMMITTED` + `pg_advisory_xact_lock` +
 *    `shift-prefix-down` + JSONB schema (hard-deleted compacted rows checked via
 *    event log), passing full `runAgentStoreConformance` with a real write-skew
 *    commit conflict.
 * 2. A `base64url`-encoded ID/payload + `SERIALIZABLE` + `runtime_position` +
 *    `shift-suffix-up` + soft-deactivated (`runtime_active = false`) schema,
 *    passing full `runAgentStoreConformance` with a real write-skew commit
 *    conflict.
 * 3. Two independent store instances over two separate PostgreSQL connection
 *    pools writing concurrently into the same conversation: zero lost turns,
 *    matching causal run/history order, contiguous event `seq`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { z } from 'zod';
import {
  AgentMessageSchema,
  AgentRunSchema,
  base64UrlAgentPayloadCodec,
  base64UrlAgentRecordIdCodec,
  createAgentStoreTransactionRunner,
  createTableAgentHistory,
  createTableAgentRuntimeStore,
  jsonStringAgentPayloadCodec,
} from '../src/entrypoints/agent-runtime';
import { isRetryablePostgresConflict } from '../src/entrypoints/agent-runtime/postgres';
import { runAgentStoreConformance } from '../src/entrypoints/agent-runtime/testing';
import { shaped } from './support/narrow';

const url = Bun.env.AGENT_STORE_DATABASE_URL;
if (url && !new URL(url).pathname.startsWith('/sk_lane_')) {
  throw new Error('The Postgres table-store proof refuses a non-disposable database');
}
const primarySql = url ? new SQL(url, { max: 16 }) : undefined;
const peerSql = url ? new SQL(url, { max: 16 }) : undefined;

afterAll(async () => {
  await primarySql?.close();
  await peerSql?.close();
});

const IdRowSchema = z.object({ id: z.string() });
const SeqRowSchema = z.object({ seq: z.number() });
const MinSeqRowSchema = z.object({ min_seq: z.number().nullable() });
const MaxSeqRowSchema = z.object({ max_seq: z.number() });
const MinPosRowSchema = z.object({ min_pos: z.number().nullable() });
const MaxPosRowSchema = z.object({ max_pos: z.number() });
const PosRowSchema = z.object({ pos: z.number() });
const VersionRowSchema = z.object({ version: z.number() });
const PayloadRowSchema = z.object({ payload: z.unknown() });
const RuntimePayloadRowSchema = z.object({ runtime_payload: z.string() });
const RangeRowSchema = z.object({ id: z.string(), position: z.number() });
const LockedRunRowSchema = z.object({
  run: z.unknown(),
  terminal_assistant: z.unknown().nullable(),
});
const LockedScanRowSchema = z.object({
  conversation_id: z.string(),
  run: z.unknown(),
});
const LockedAdmissionRowSchema = z.object({
  conversation_id: z.string(),
  idempotency_key: z.string(),
  input: z.unknown(),
  run_id: z.string(),
  assistant_message_id: z.string(),
});
const LockedEventRowSchema = z.object({
  conversation_id: z.string(),
  seq: z.number(),
  event_id: z.string(),
  schema_version: z.number(),
  kind: z.string(),
  occurred_at: z.union([z.instanceof(Date), z.string()]),
  ignorable: z.boolean(),
  payload: z.unknown(),
});
const EncodedRunRowSchema = z.object({
  payload: z.string(),
  terminal_assistant_payload: z.string().nullable().optional(),
});
const EncodedScanRowSchema = z.object({
  session_id: z.string(),
  payload: z.string(),
});
const EncodedAdmissionRowSchema = z.object({
  session_id: z.string(),
  idempotency_key: z.string(),
  input_payload: z.string(),
  run_id: z.string(),
  assistant_message_id: z.string(),
});
const EncodedSeedRowSchema = z.object({
  message_ids: z.array(z.string()),
});
const EncodedEventRowSchema = z.object({
  session_id: z.string(),
  seq: z.number(),
  event_id: z.string(),
  schema_version: z.number(),
  kind: z.string(),
  occurred_at: z.string(),
  ignorable: z.boolean(),
  payload: z.string(),
});

const parseJsonb = (value: unknown): unknown =>
  typeof value === 'string' ? JSON.parse(value) : value;

function tablePrefix(): string {
  return `sk_tbl_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;
}

async function createLockedAppTables(db: SQL, p: string): Promise<void> {
  await db.unsafe(`
    CREATE TABLE ${p}_heads (
      conversation_id TEXT PRIMARY KEY,
      version INTEGER NOT NULL
    );
    CREATE TABLE ${p}_runs (
      conversation_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      assistant_message_id TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      run JSONB NOT NULL,
      terminal_assistant JSONB,
      PRIMARY KEY (conversation_id, run_id),
      UNIQUE (conversation_id, assistant_message_id)
    );
    CREATE TABLE ${p}_admissions (
      conversation_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      input_message_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      assistant_message_id TEXT NOT NULL,
      input JSONB NOT NULL,
      PRIMARY KEY (conversation_id, idempotency_key),
      UNIQUE (conversation_id, input_message_id)
    );
    CREATE TABLE ${p}_seeds (
      conversation_id TEXT NOT NULL,
      seed_key TEXT NOT NULL,
      payload JSONB NOT NULL,
      PRIMARY KEY (conversation_id, seed_key)
    );
    CREATE TABLE ${p}_events (
      conversation_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_id TEXT NOT NULL UNIQUE,
      schema_version INTEGER NOT NULL,
      kind TEXT NOT NULL,
      occurred_at TIMESTAMPTZ NOT NULL,
      ignorable BOOLEAN NOT NULL DEFAULT FALSE,
      payload JSONB NOT NULL,
      PRIMARY KEY (conversation_id, seq)
    );
    CREATE TABLE ${p}_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      seq SERIAL NOT NULL,
      payload JSONB NOT NULL
    );
  `);
}

function buildLockedAppStore(
  db: SQL,
  p: string,
  options?: { beforeCommit?: (tx: SQL) => Promise<void> },
) {
  const runner = createAgentStoreTransactionRunner<SQL>({
    open: (work, { access }) =>
      db.begin(async (tx) => {
        if (access === 'read') {
          await tx.unsafe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        }
        const result = await work(tx);
        if (access === 'write' && options?.beforeCommit) {
          await options.beforeCommit(tx);
        }
        return result;
      }),
    isRetryable: isRetryablePostgresConflict,
    lockConversation: async (tx, conversationId) => {
      await tx.unsafe('SELECT 1 FROM pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `${p}:conv:${conversationId}`,
      ]);
    },
  });

  const history = createTableAgentHistory<SQL, string>({
    insertStrategy: 'shift-prefix-down',
    async load(tx, conversationId) {
      const rows = await tx.unsafe(
        `SELECT payload FROM ${p}_messages WHERE conversation_id = $1 ORDER BY seq ASC`,
        [conversationId],
      );
      return rows.map((row: unknown) =>
        AgentMessageSchema.parse(parseJsonb(shaped(row, PayloadRowSchema).payload)),
      );
    },
    async hasMessage(tx, { conversationId, messageId }) {
      const rows = await tx.unsafe(
        `SELECT 1 FROM ${p}_messages WHERE conversation_id = $1 AND id = $2 LIMIT 1`,
        [conversationId, messageId],
      );
      return rows.length > 0;
    },
    async hasCompactedMessage(tx, { conversationId, messageId }) {
      const rows = await tx.unsafe(
        `SELECT 1 FROM ${p}_events
         WHERE conversation_id = $1
           AND kind = 'runtime/transition'
           AND payload->>'type' = 'compact'
           AND jsonb_exists(payload->'input'->'replacedMessageIds', $2)
         LIMIT 1`,
        [conversationId, messageId],
      );
      return rows.length > 0;
    },
    async findExisting(tx, { conversationId, messageId }) {
      const rows = await tx.unsafe(
        `SELECT id FROM ${p}_messages WHERE conversation_id = $1 AND id = $2`,
        [conversationId, messageId],
      );
      return rows[0] ? shaped(rows[0], IdRowSchema).id : undefined;
    },
    async admit(tx, message) {
      await tx.unsafe(
        `INSERT INTO ${p}_messages (id, conversation_id, payload) VALUES ($1, $2, $3::text::jsonb)`,
        [message.id, message.conversationId, JSON.stringify(message)],
      );
    },
    async upsertAssistant(tx, message) {
      await tx.unsafe(
        `INSERT INTO ${p}_messages (id, conversation_id, payload) VALUES ($1, $2, $3::text::jsonb)
         ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload`,
        [message.id, message.conversationId, JSON.stringify(message)],
      );
    },
    async minPosition(tx, conversationId) {
      const rows = await tx.unsafe(
        `SELECT MIN(seq)::int AS min_seq FROM ${p}_messages WHERE conversation_id = $1`,
        [conversationId],
      );
      return shaped(rows[0], MinSeqRowSchema).min_seq ?? undefined;
    },
    async insertSeed(tx, { message, position }) {
      await tx.unsafe(
        `INSERT INTO ${p}_messages (id, conversation_id, seq, payload) VALUES ($1, $2, $3, $4::text::jsonb)`,
        [message.id, message.conversationId, position, JSON.stringify(message)],
      );
    },
    async updateExisting(tx, { existing, message }) {
      await tx.unsafe(
        `UPDATE ${p}_messages SET payload = $2::text::jsonb WHERE id = $1`,
        [existing, JSON.stringify(message)],
      );
    },
    async findActivePosition(tx, { conversationId, messageId }) {
      const rows = await tx.unsafe(
        `SELECT seq::int AS seq FROM ${p}_messages WHERE conversation_id = $1 AND id = $2`,
        [conversationId, messageId],
      );
      return rows[0] ? shaped(rows[0], SeqRowSchema).seq : undefined;
    },
    async shiftPositions(tx, { conversationId, anchorPosition }) {
      await tx.unsafe(
        `UPDATE ${p}_messages SET seq = seq - 1 WHERE conversation_id = $1 AND seq < $2`,
        [conversationId, anchorPosition],
      );
    },
    async insertSettled(tx, { message, position }) {
      if (position !== undefined) {
        await tx.unsafe(
          `INSERT INTO ${p}_messages (id, conversation_id, seq, payload) VALUES ($1, $2, $3, $4::text::jsonb)`,
          [message.id, message.conversationId, position, JSON.stringify(message)],
        );
        return;
      }
      await tx.unsafe(
        `INSERT INTO ${p}_messages (id, conversation_id, payload) VALUES ($1, $2, $3::text::jsonb)`,
        [message.id, message.conversationId, JSON.stringify(message)],
      );
    },
    async findActiveRange(tx, { conversationId, messageIds }) {
      const rows = await tx.unsafe(
        `SELECT id, seq::int AS position FROM ${p}_messages
         WHERE conversation_id = $1 AND id = ANY($2::text[])
         ORDER BY seq ASC`,
        [conversationId, [...messageIds]],
      );
      return rows.map((row: unknown) => shaped(row, RangeRowSchema));
    },
    async replaceRange(tx, { conversationId, replacedIds, summary, summaryPosition }) {
      await tx.unsafe(
        `DELETE FROM ${p}_messages WHERE conversation_id = $1 AND id = ANY($2::text[])`,
        [conversationId, [...replacedIds]],
      );
      await tx.unsafe(
        `INSERT INTO ${p}_messages (id, conversation_id, seq, payload) VALUES ($1, $2, $3, $4::text::jsonb)`,
        [summary.id, conversationId, summaryPosition, JSON.stringify(summary)],
      );
    },
  });

  return createTableAgentRuntimeStore<SQL>({
    transaction: runner.run,
    lockConversation: runner.lock,
    head: {
      async load(tx, conversationId) {
        const rows = await tx.unsafe(
          `SELECT version::int AS version FROM ${p}_heads WHERE conversation_id = $1`,
          [conversationId],
        );
        return rows[0] ? shaped(rows[0], VersionRowSchema).version : undefined;
      },
      async compareAndSwap(tx, { conversationId, expectedVersion, nextVersion }) {
        const rows = await tx.unsafe(
          `INSERT INTO ${p}_heads (conversation_id, version) VALUES ($1, $2)
           ON CONFLICT (conversation_id) DO UPDATE SET version = EXCLUDED.version
           WHERE ${p}_heads.version = $3
           RETURNING version`,
          [conversationId, nextVersion, expectedVersion],
        );
        return rows.length === 1;
      },
    },
    runs: {
      async load(tx, { conversationId, runId }) {
        const rows = await tx.unsafe(
          `SELECT run, terminal_assistant FROM ${p}_runs WHERE conversation_id = $1 AND run_id = $2`,
          [conversationId, runId],
        );
        if (!rows[0]) return undefined;
        const row = shaped(rows[0], LockedRunRowSchema);
        return {
          run: parseJsonb(row.run),
          terminalAssistant: parseJsonb(row.terminal_assistant),
        };
      },
      async loadByAssistantMessageId(tx, { conversationId, assistantMessageId }) {
        const rows = await tx.unsafe(
          `SELECT run, terminal_assistant FROM ${p}_runs
           WHERE conversation_id = $1 AND assistant_message_id = $2`,
          [conversationId, assistantMessageId],
        );
        if (!rows[0]) return undefined;
        const row = shaped(rows[0], LockedRunRowSchema);
        return {
          run: parseJsonb(row.run),
          terminalAssistant: parseJsonb(row.terminal_assistant),
        };
      },
      async loadMany(tx, { conversationId, runIds }) {
        const rows = await tx.unsafe(
          `SELECT run, terminal_assistant FROM ${p}_runs
           WHERE conversation_id = $1 AND run_id = ANY($2::text[])`,
          [conversationId, [...runIds]],
        );
        return rows.map((raw: unknown) => {
          const row = shaped(raw, LockedRunRowSchema);
          return {
            run: parseJsonb(row.run),
            terminalAssistant: parseJsonb(row.terminal_assistant),
          };
        });
      },
      async listActive(tx, { conversationId, states }) {
        const rows = await tx.unsafe(
          `SELECT run, terminal_assistant FROM ${p}_runs
           WHERE conversation_id = $1 AND state = ANY($2::text[])`,
          [conversationId, [...states]],
        );
        return rows.map((raw: unknown) => {
          const row = shaped(raw, LockedRunRowSchema);
          return {
            run: parseJsonb(row.run),
            terminalAssistant: parseJsonb(row.terminal_assistant),
          };
        });
      },
      async save(tx, row) {
        await tx.unsafe(
          `INSERT INTO ${p}_runs (conversation_id, run_id, assistant_message_id, state, created_at, run, terminal_assistant)
           VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7::text::jsonb)
           ON CONFLICT (conversation_id, run_id) DO UPDATE SET
             assistant_message_id = EXCLUDED.assistant_message_id,
             state = EXCLUDED.state,
             created_at = EXCLUDED.created_at,
             run = EXCLUDED.run,
             terminal_assistant = EXCLUDED.terminal_assistant`,
          [
            row.conversationId,
            row.runId,
            row.assistantMessageId,
            row.state,
            row.createdAt.toISOString(),
            JSON.stringify(row.run),
            row.terminalAssistant ? JSON.stringify(row.terminalAssistant) : null,
          ],
        );
      },
      async scanActive({ cursor, states, limit }) {
        const rows = cursor
          ? await db.unsafe(
              `SELECT conversation_id, run FROM ${p}_runs
               WHERE state = ANY($1::text[])
                 AND (conversation_id > $2 OR (conversation_id = $2 AND run_id > $3))
               ORDER BY conversation_id ASC, run_id ASC
               LIMIT $4`,
              [[...states], cursor.conversationId, cursor.runId, limit],
            )
          : await db.unsafe(
              `SELECT conversation_id, run FROM ${p}_runs
               WHERE state = ANY($1::text[])
               ORDER BY conversation_id ASC, run_id ASC
               LIMIT $2`,
              [[...states], limit],
            );
        return rows.map((raw: unknown) => {
          const row = shaped(raw, LockedScanRowSchema);
          return { conversationId: row.conversation_id, run: parseJsonb(row.run) };
        });
      },
    },
    admissions: {
      async load(tx, { conversationId, idempotencyKey }) {
        const rows = await tx.unsafe(
          `SELECT conversation_id, idempotency_key, input, run_id, assistant_message_id
           FROM ${p}_admissions WHERE conversation_id = $1 AND idempotency_key = $2`,
          [conversationId, idempotencyKey],
        );
        if (!rows[0]) return undefined;
        const row = shaped(rows[0], LockedAdmissionRowSchema);
        return {
          conversationId: row.conversation_id,
          idempotencyKey: row.idempotency_key,
          input: parseJsonb(row.input),
          runId: row.run_id,
          assistantMessageId: row.assistant_message_id,
        };
      },
      async loadByInputMessageId(tx, { conversationId, inputMessageId }) {
        const rows = await tx.unsafe(
          `SELECT conversation_id, idempotency_key, input, run_id, assistant_message_id
           FROM ${p}_admissions WHERE conversation_id = $1 AND input_message_id = $2`,
          [conversationId, inputMessageId],
        );
        if (!rows[0]) return undefined;
        const row = shaped(rows[0], LockedAdmissionRowSchema);
        return {
          conversationId: row.conversation_id,
          idempotencyKey: row.idempotency_key,
          input: parseJsonb(row.input),
          runId: row.run_id,
          assistantMessageId: row.assistant_message_id,
        };
      },
      async create(tx, row) {
        await tx.unsafe(
          `INSERT INTO ${p}_admissions (conversation_id, idempotency_key, input_message_id, run_id, assistant_message_id, input)
           VALUES ($1, $2, $3, $4, $5, $6::text::jsonb)`,
          [
            row.conversationId,
            row.idempotencyKey,
            row.inputMessageId,
            row.runId,
            row.assistantMessageId,
            JSON.stringify(row.input),
          ],
        );
      },
    },
    seeds: {
      async load(tx, { conversationId, seedKey }) {
        const rows = await tx.unsafe(
          `SELECT payload FROM ${p}_seeds WHERE conversation_id = $1 AND seed_key = $2`,
          [conversationId, seedKey],
        );
        return rows[0]
          ? { receipt: parseJsonb(shaped(rows[0], PayloadRowSchema).payload) }
          : undefined;
      },
      async create(tx, row) {
        await tx.unsafe(
          `INSERT INTO ${p}_seeds (conversation_id, seed_key, payload) VALUES ($1, $2, $3::text::jsonb)`,
          [row.conversationId, row.seedKey, JSON.stringify(row.receipt)],
        );
      },
    },
    events: {
      async maxSeq(tx, conversationId) {
        const rows = await tx.unsafe(
          `SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM ${p}_events WHERE conversation_id = $1`,
          [conversationId],
        );
        return shaped(rows[0], MaxSeqRowSchema).max_seq;
      },
      async insert(tx, row) {
        await tx.unsafe(
          `INSERT INTO ${p}_events (conversation_id, seq, event_id, schema_version, kind, occurred_at, ignorable, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb)`,
          [
            row.conversationId,
            row.seq,
            row.eventId,
            row.schemaVersion,
            row.kind,
            row.occurredAtIso,
            row.ignorable,
            JSON.stringify(row.payload),
          ],
        );
      },
      async list(tx, { conversationId, fromSeq, toSeq, limit }) {
        const rows = await tx.unsafe(
          `SELECT conversation_id, seq::int AS seq, event_id, schema_version::int AS schema_version, kind, occurred_at, ignorable, payload
           FROM ${p}_events
           WHERE conversation_id = $1
             AND ($2::int IS NULL OR seq >= $2::int)
             AND ($3::int IS NULL OR seq <= $3::int)
           ORDER BY seq ASC
           LIMIT $4`,
          [conversationId, fromSeq ?? null, toSeq ?? null, limit],
        );
        return rows.map((raw: unknown) => {
          const row = shaped(raw, LockedEventRowSchema);
          return {
            conversationId: row.conversation_id,
            seq: row.seq,
            eventId: row.event_id,
            schemaVersion: row.schema_version,
            kind: row.kind,
            occurredAt: row.occurred_at,
            ignorable: row.ignorable,
            payload: parseJsonb(row.payload),
          };
        });
      },
      async find(tx, { conversationId, eventId }) {
        const rows = await tx.unsafe(
          `SELECT conversation_id, seq::int AS seq, event_id, schema_version::int AS schema_version, kind, occurred_at, ignorable, payload
           FROM ${p}_events WHERE conversation_id = $1 AND event_id = $2`,
          [conversationId, eventId],
        );
        if (!rows[0]) return undefined;
        const row = shaped(rows[0], LockedEventRowSchema);
        return {
          conversationId: row.conversation_id,
          seq: row.seq,
          eventId: row.event_id,
          schemaVersion: row.schema_version,
          kind: row.kind,
          occurredAt: row.occurred_at,
          ignorable: row.ignorable,
          payload: parseJsonb(row.payload),
        };
      },
    },
    history,
  });
}

async function createSerializableEncodedTables(db: SQL, p: string): Promise<void> {
  await db.unsafe(`
    CREATE TABLE ${p}_heads (
      session_id TEXT PRIMARY KEY,
      version INTEGER NOT NULL
    );
    CREATE TABLE ${p}_runs (
      session_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      assistant_message_id TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      payload TEXT NOT NULL,
      terminal_assistant_payload TEXT,
      PRIMARY KEY (session_id, run_id),
      UNIQUE (session_id, assistant_message_id)
    );
    CREATE TABLE ${p}_admissions (
      session_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      input_message_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      assistant_message_id TEXT NOT NULL,
      input_payload TEXT NOT NULL,
      PRIMARY KEY (session_id, idempotency_key),
      UNIQUE (session_id, input_message_id)
    );
    CREATE TABLE ${p}_seeds (
      session_id TEXT NOT NULL,
      seed_key TEXT NOT NULL,
      message_ids TEXT[] NOT NULL,
      PRIMARY KEY (session_id, seed_key)
    );
    CREATE TABLE ${p}_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_id TEXT NOT NULL UNIQUE,
      schema_version INTEGER NOT NULL,
      kind TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      ignorable BOOLEAN NOT NULL DEFAULT FALSE,
      payload TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
    CREATE TABLE ${p}_chats (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq SERIAL NOT NULL,
      runtime_id TEXT NOT NULL,
      runtime_position INTEGER,
      runtime_active BOOLEAN NOT NULL DEFAULT TRUE,
      runtime_payload TEXT NOT NULL,
      UNIQUE (session_id, runtime_id)
    );
  `);
}

function buildSerializableEncodedStore(
  db: SQL,
  p: string,
  options?: { beforeCommit?: (tx: SQL) => Promise<void> },
) {
  const runner = createAgentStoreTransactionRunner<SQL>({
    open: (work, { access }) =>
      db.begin(async (tx) => {
        await tx.unsafe(
          access === 'read'
            ? 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'
            : 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
        );
        const result = await work(tx);
        if (access === 'write' && options?.beforeCommit) {
          await options.beforeCommit(tx);
        }
        return result;
      }),
    isRetryable: isRetryablePostgresConflict,
  });

  const history = createTableAgentHistory<SQL, string>({
    insertStrategy: 'shift-suffix-up',
    compactionAnchor: 'first',
    async load(tx, sessionId) {
      const rows = await tx.unsafe(
        `SELECT runtime_payload FROM ${p}_chats
         WHERE session_id = $1 AND runtime_active = TRUE
         ORDER BY COALESCE(runtime_position, seq) ASC, seq ASC`,
        [sessionId],
      );
      return rows.map((raw: unknown) =>
        AgentMessageSchema.parse(
          base64UrlAgentPayloadCodec.decode(
            shaped(raw, RuntimePayloadRowSchema).runtime_payload,
          ),
        ),
      );
    },
    async hasMessage(tx, { conversationId, messageId }) {
      const rows = await tx.unsafe(
        `SELECT 1 FROM ${p}_chats WHERE session_id = $1 AND (runtime_id = $2 OR id = $3) LIMIT 1`,
        [conversationId, base64UrlAgentRecordIdCodec.encode(messageId), messageId],
      );
      return rows.length > 0;
    },
    async findExisting(tx, { conversationId, messageId }) {
      const rows = await tx.unsafe(
        `SELECT id FROM ${p}_chats WHERE session_id = $1 AND runtime_id = $2`,
        [conversationId, base64UrlAgentRecordIdCodec.encode(messageId)],
      );
      return rows[0] ? shaped(rows[0], IdRowSchema).id : undefined;
    },
    async admit(tx, message) {
      const bounds = await tx.unsafe(
        `SELECT COALESCE(MAX(COALESCE(runtime_position, seq)), -1)::int AS max_pos
         FROM ${p}_chats WHERE session_id = $1 AND runtime_active = TRUE`,
        [message.conversationId],
      );
      const nextPos = shaped(bounds[0], MaxPosRowSchema).max_pos + 1;
      await tx.unsafe(
        `INSERT INTO ${p}_chats (id, session_id, runtime_id, runtime_position, runtime_active, runtime_payload)
         VALUES ($1, $2, $3, $4, TRUE, $5)`,
        [
          crypto.randomUUID(),
          message.conversationId,
          base64UrlAgentRecordIdCodec.encode(message.id),
          nextPos,
          base64UrlAgentPayloadCodec.encode(message),
        ],
      );
    },
    async upsertAssistant(tx, message) {
      const encodedId = base64UrlAgentRecordIdCodec.encode(message.id);
      const existing = await tx.unsafe(
        `SELECT id FROM ${p}_chats WHERE session_id = $1 AND runtime_id = $2`,
        [message.conversationId, encodedId],
      );
      if (existing[0]) {
        await tx.unsafe(
          `UPDATE ${p}_chats SET runtime_active = TRUE, runtime_payload = $2 WHERE id = $1`,
          [
            shaped(existing[0], IdRowSchema).id,
            base64UrlAgentPayloadCodec.encode(message),
          ],
        );
        return;
      }
      const bounds = await tx.unsafe(
        `SELECT COALESCE(MAX(COALESCE(runtime_position, seq)), -1)::int AS max_pos
         FROM ${p}_chats WHERE session_id = $1 AND runtime_active = TRUE`,
        [message.conversationId],
      );
      const nextPos = shaped(bounds[0], MaxPosRowSchema).max_pos + 1;
      await tx.unsafe(
        `INSERT INTO ${p}_chats (id, session_id, runtime_id, runtime_position, runtime_active, runtime_payload)
         VALUES ($1, $2, $3, $4, TRUE, $5)`,
        [
          crypto.randomUUID(),
          message.conversationId,
          encodedId,
          nextPos,
          base64UrlAgentPayloadCodec.encode(message),
        ],
      );
    },
    async minPosition(tx, sessionId) {
      const rows = await tx.unsafe(
        `SELECT MIN(COALESCE(runtime_position, seq))::int AS min_pos FROM ${p}_chats WHERE session_id = $1`,
        [sessionId],
      );
      return shaped(rows[0], MinPosRowSchema).min_pos ?? undefined;
    },
    async insertSeed(tx, { message, position }) {
      await tx.unsafe(
        `INSERT INTO ${p}_chats (id, session_id, runtime_id, runtime_position, runtime_active, runtime_payload)
         VALUES ($1, $2, $3, $4, TRUE, $5)`,
        [
          crypto.randomUUID(),
          message.conversationId,
          base64UrlAgentRecordIdCodec.encode(message.id),
          position,
          base64UrlAgentPayloadCodec.encode(message),
        ],
      );
    },
    async updateExisting(tx, { existing, message }) {
      await tx.unsafe(
        `UPDATE ${p}_chats SET runtime_active = TRUE, runtime_payload = $2 WHERE id = $1`,
        [existing, base64UrlAgentPayloadCodec.encode(message)],
      );
    },
    async findActivePosition(tx, { conversationId, messageId }) {
      const rows = await tx.unsafe(
        `SELECT COALESCE(runtime_position, seq)::int AS pos FROM ${p}_chats
         WHERE session_id = $1 AND runtime_active = TRUE AND (runtime_id = $2 OR id = $3)`,
        [conversationId, base64UrlAgentRecordIdCodec.encode(messageId), messageId],
      );
      return rows[0] ? shaped(rows[0], PosRowSchema).pos : undefined;
    },
    async shiftPositions(tx, { conversationId, anchorPosition }) {
      await tx.unsafe(
        `UPDATE ${p}_chats SET runtime_position = COALESCE(runtime_position, seq) + 1
         WHERE session_id = $1 AND COALESCE(runtime_position, seq) >= $2`,
        [conversationId, anchorPosition],
      );
    },
    async insertSettled(tx, { message, position }) {
      const pos =
        position ??
        shaped(
          (
            await tx.unsafe(
              `SELECT COALESCE(MAX(COALESCE(runtime_position, seq)), -1)::int AS max_pos
               FROM ${p}_chats WHERE session_id = $1 AND runtime_active = TRUE`,
              [message.conversationId],
            )
          )[0],
          MaxPosRowSchema,
        ).max_pos + 1;
      await tx.unsafe(
        `INSERT INTO ${p}_chats (id, session_id, runtime_id, runtime_position, runtime_active, runtime_payload)
         VALUES ($1, $2, $3, $4, TRUE, $5)`,
        [
          crypto.randomUUID(),
          message.conversationId,
          base64UrlAgentRecordIdCodec.encode(message.id),
          pos,
          base64UrlAgentPayloadCodec.encode(message),
        ],
      );
    },
    async findActiveRange(tx, { conversationId, messageIds }) {
      const encoded = messageIds.map(base64UrlAgentRecordIdCodec.encode);
      const rows = await tx.unsafe(
        `SELECT id, COALESCE(runtime_position, seq)::int AS position FROM ${p}_chats
         WHERE session_id = $1 AND runtime_active = TRUE
           AND (runtime_id = ANY($2::text[]) OR id = ANY($3::text[]))
         ORDER BY COALESCE(runtime_position, seq) ASC`,
        [conversationId, encoded, [...messageIds]],
      );
      return rows.map((raw: unknown) => shaped(raw, RangeRowSchema));
    },
    async replaceRange(tx, { conversationId, replacedRows, summary, summaryPosition }) {
      await tx.unsafe(
        `UPDATE ${p}_chats SET runtime_active = FALSE WHERE id = ANY($1::text[])`,
        [replacedRows.map((row) => row.id)],
      );
      await tx.unsafe(
        `INSERT INTO ${p}_chats (id, session_id, runtime_id, runtime_position, runtime_active, runtime_payload)
         VALUES ($1, $2, $3, $4, TRUE, $5)`,
        [
          crypto.randomUUID(),
          conversationId,
          base64UrlAgentRecordIdCodec.encode(summary.id),
          summaryPosition,
          base64UrlAgentPayloadCodec.encode(summary),
        ],
      );
    },
  });

  return createTableAgentRuntimeStore<SQL>({
    transaction: runner.run,
    codecs: {
      recordId: base64UrlAgentRecordIdCodec,
      payload: base64UrlAgentPayloadCodec,
      eventPayload: jsonStringAgentPayloadCodec,
    },
    head: {
      async load(tx, sessionId) {
        const rows = await tx.unsafe(
          `SELECT version::int AS version FROM ${p}_heads WHERE session_id = $1`,
          [sessionId],
        );
        return rows[0] ? shaped(rows[0], VersionRowSchema).version : undefined;
      },
      async compareAndSwap(tx, { conversationId, expectedVersion, nextVersion }) {
        const rows = await tx.unsafe(
          `INSERT INTO ${p}_heads (session_id, version) VALUES ($1, $2)
           ON CONFLICT (session_id) DO UPDATE SET version = EXCLUDED.version
           WHERE ${p}_heads.version = $3
           RETURNING version`,
          [conversationId, nextVersion, expectedVersion],
        );
        return rows.length === 1;
      },
    },
    runs: {
      async load(tx, { conversationId, runId }) {
        const rows = await tx.unsafe(
          `SELECT payload, terminal_assistant_payload FROM ${p}_runs
           WHERE session_id = $1 AND run_id = $2`,
          [conversationId, runId],
        );
        if (!rows[0]) return undefined;
        const row = shaped(rows[0], EncodedRunRowSchema);
        return { run: row.payload, terminalAssistant: row.terminal_assistant_payload };
      },
      async loadByAssistantMessageId(tx, { conversationId, assistantMessageId }) {
        const rows = await tx.unsafe(
          `SELECT payload, terminal_assistant_payload FROM ${p}_runs
           WHERE session_id = $1 AND assistant_message_id = $2`,
          [conversationId, assistantMessageId],
        );
        if (!rows[0]) return undefined;
        const row = shaped(rows[0], EncodedRunRowSchema);
        return { run: row.payload, terminalAssistant: row.terminal_assistant_payload };
      },
      async loadMany(tx, { conversationId, runIds }) {
        const rows = await tx.unsafe(
          `SELECT payload, terminal_assistant_payload FROM ${p}_runs
           WHERE session_id = $1 AND run_id = ANY($2::text[])`,
          [conversationId, [...runIds]],
        );
        return rows.map((raw: unknown) => {
          const row = shaped(raw, EncodedRunRowSchema);
          return { run: row.payload, terminalAssistant: row.terminal_assistant_payload };
        });
      },
      async listActive(tx, { conversationId, states }) {
        const rows = await tx.unsafe(
          `SELECT payload FROM ${p}_runs WHERE session_id = $1 AND state = ANY($2::text[])`,
          [conversationId, [...states]],
        );
        return rows.map((raw: unknown) => ({
          run: shaped(raw, EncodedRunRowSchema).payload,
        }));
      },
      async save(tx, row) {
        await tx.unsafe(
          `INSERT INTO ${p}_runs (session_id, run_id, assistant_message_id, state, created_at, payload, terminal_assistant_payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (session_id, run_id) DO UPDATE SET
             assistant_message_id = EXCLUDED.assistant_message_id,
             state = EXCLUDED.state,
             created_at = EXCLUDED.created_at,
             payload = EXCLUDED.payload,
             terminal_assistant_payload = EXCLUDED.terminal_assistant_payload`,
          [
            row.conversationId,
            row.runId,
            row.assistantMessageId,
            row.state,
            row.createdAt.toISOString(),
            base64UrlAgentPayloadCodec.encode(row.run),
            row.terminalAssistant
              ? base64UrlAgentPayloadCodec.encode(row.terminalAssistant)
              : null,
          ],
        );
      },
      async scanActive({ cursor, states, limit }) {
        const rows = cursor
          ? await db.unsafe(
              `SELECT session_id, payload FROM ${p}_runs
               WHERE state = ANY($1::text[])
                 AND (session_id > $2 OR (session_id = $2 AND run_id > $3))
               ORDER BY session_id ASC, run_id ASC
               LIMIT $4`,
              [[...states], cursor.conversationId, cursor.runId, limit],
            )
          : await db.unsafe(
              `SELECT session_id, payload FROM ${p}_runs
               WHERE state = ANY($1::text[])
               ORDER BY session_id ASC, run_id ASC
               LIMIT $2`,
              [[...states], limit],
            );
        return rows.map((raw: unknown) => {
          const row = shaped(raw, EncodedScanRowSchema);
          return { conversationId: row.session_id, run: row.payload };
        });
      },
    },
    admissions: {
      async load(tx, { conversationId, idempotencyKey }) {
        const rows = await tx.unsafe(
          `SELECT session_id, idempotency_key, input_payload, run_id, assistant_message_id
           FROM ${p}_admissions WHERE session_id = $1 AND idempotency_key = $2`,
          [conversationId, idempotencyKey],
        );
        if (!rows[0]) return undefined;
        const row = shaped(rows[0], EncodedAdmissionRowSchema);
        return {
          conversationId: row.session_id,
          idempotencyKey: row.idempotency_key,
          input: row.input_payload,
          runId: row.run_id,
          assistantMessageId: row.assistant_message_id,
        };
      },
      async loadByInputMessageId(tx, { conversationId, inputMessageId }) {
        const rows = await tx.unsafe(
          `SELECT session_id, idempotency_key, input_payload, run_id, assistant_message_id
           FROM ${p}_admissions WHERE session_id = $1 AND input_message_id = $2`,
          [conversationId, inputMessageId],
        );
        if (!rows[0]) return undefined;
        const row = shaped(rows[0], EncodedAdmissionRowSchema);
        return {
          conversationId: row.session_id,
          idempotencyKey: row.idempotency_key,
          input: row.input_payload,
          runId: row.run_id,
          assistantMessageId: row.assistant_message_id,
        };
      },
      async create(tx, row) {
        await tx.unsafe(
          `INSERT INTO ${p}_admissions (session_id, idempotency_key, input_message_id, run_id, assistant_message_id, input_payload)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            row.conversationId,
            row.idempotencyKey,
            row.inputMessageId,
            row.runId,
            row.assistantMessageId,
            base64UrlAgentPayloadCodec.encode(row.input),
          ],
        );
      },
    },
    seeds: {
      async load(tx, { conversationId, seedKey }) {
        const rows = await tx.unsafe(
          `SELECT message_ids FROM ${p}_seeds WHERE session_id = $1 AND seed_key = $2`,
          [conversationId, seedKey],
        );
        return rows[0]
          ? { messageIds: shaped(rows[0], EncodedSeedRowSchema).message_ids }
          : undefined;
      },
      async create(tx, row) {
        await tx.unsafe(
          `INSERT INTO ${p}_seeds (session_id, seed_key, message_ids) VALUES ($1, $2, $3::text[])`,
          [row.conversationId, row.seedKey, [...row.messageIds]],
        );
      },
    },
    events: {
      async maxSeq(tx, sessionId) {
        const rows = await tx.unsafe(
          `SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM ${p}_events WHERE session_id = $1`,
          [sessionId],
        );
        return shaped(rows[0], MaxSeqRowSchema).max_seq;
      },
      async insert(tx, row) {
        await tx.unsafe(
          `INSERT INTO ${p}_events (session_id, seq, event_id, schema_version, kind, occurred_at, ignorable, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            row.conversationId,
            row.seq,
            row.eventId,
            row.schemaVersion,
            row.kind,
            row.occurredAtIso,
            row.ignorable,
            jsonStringAgentPayloadCodec.encode(row.payload),
          ],
        );
      },
      async list(tx, { conversationId, fromSeq, toSeq, limit }) {
        const rows = await tx.unsafe(
          `SELECT session_id, seq::int AS seq, event_id, schema_version::int AS schema_version, kind, occurred_at, ignorable, payload
           FROM ${p}_events
           WHERE session_id = $1
             AND ($2::int IS NULL OR seq >= $2::int)
             AND ($3::int IS NULL OR seq <= $3::int)
           ORDER BY seq ASC
           LIMIT $4`,
          [conversationId, fromSeq ?? null, toSeq ?? null, limit],
        );
        return rows.map((raw: unknown) => {
          const row = shaped(raw, EncodedEventRowSchema);
          return {
            conversationId: row.session_id,
            seq: row.seq,
            eventId: row.event_id,
            schemaVersion: row.schema_version,
            kind: row.kind,
            occurredAt: row.occurred_at,
            ignorable: row.ignorable,
            payload: row.payload,
          };
        });
      },
      async find(tx, { conversationId, eventId }) {
        const rows = await tx.unsafe(
          `SELECT session_id, seq::int AS seq, event_id, schema_version::int AS schema_version, kind, occurred_at, ignorable, payload
           FROM ${p}_events WHERE session_id = $1 AND event_id = $2`,
          [conversationId, eventId],
        );
        if (!rows[0]) return undefined;
        const row = shaped(rows[0], EncodedEventRowSchema);
        return {
          conversationId: row.session_id,
          seq: row.seq,
          eventId: row.event_id,
          schemaVersion: row.schema_version,
          kind: row.kind,
          occurredAt: row.occurred_at,
          ignorable: row.ignorable,
          payload: row.payload,
        };
      },
    },
    history,
  });
}

describe.skipIf(!primarySql || !peerSql)(
  'application-table agent store against real Postgres',
  () => {
    test('locked READ COMMITTED + autoincrement seq app tables pass full conformance with real commit conflict', async () => {
      if (!primarySql) return;
      const p = tablePrefix();
      await createLockedAppTables(primarySql, p);
      let conflictArmed = false;

      const store = buildLockedAppStore(primarySql, p, {
        beforeCommit: async () => {
          if (!conflictArmed) return;
          conflictArmed = false;
          throw Object.assign(new Error('TransactionWriteConflict'), {
            name: 'DriverAdapterError',
            cause: { kind: 'TransactionWriteConflict', originalCode: '40001' },
          });
        },
      });

      await runAgentStoreConformance({
        createStore: () => store,
        capabilities: {
          branch: true,
          planBranch: true,
          archive: false,
          historyRestore: false,
        },
        commitConflict: {
          arm: () => {
            conflictArmed = true;
          },
        },
      });
    }, 60_000);

    test('SERIALIZABLE + base64url + positioned app tables pass full conformance with real write-skew commit conflict', async () => {
      if (!primarySql) return;
      const p = tablePrefix();
      const probe = `${p}_skew_probe`;
      await createSerializableEncodedTables(primarySql, p);
      let conflictArmed = false;

      const store = buildSerializableEncodedStore(primarySql, p, {
        beforeCommit: async (tx) => {
          if (!conflictArmed) return;
          conflictArmed = false;
          await tx.unsafe(`SELECT v FROM ${probe} WHERE id = 'b'`);
          await tx.unsafe(`UPDATE ${probe} SET v = v + 1 WHERE id = 'a'`);
          await primarySql.begin(async (concurrent) => {
            await concurrent.unsafe('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
            await concurrent.unsafe(`SELECT v FROM ${probe} WHERE id = 'a'`);
            await concurrent.unsafe(`UPDATE ${probe} SET v = v + 1 WHERE id = 'b'`);
          });
        },
      });

      await runAgentStoreConformance({
        createStore: () => store,
        capabilities: {
          branch: true,
          planBranch: true,
          archive: false,
          historyRestore: false,
        },
        commitConflict: {
          arm: async () => {
            await primarySql.unsafe(
              `CREATE TABLE IF NOT EXISTS ${probe} (id TEXT PRIMARY KEY, v INTEGER NOT NULL);
               INSERT INTO ${probe} VALUES ('a', 0), ('b', 0) ON CONFLICT (id) DO NOTHING`,
            );
            conflictArmed = true;
          },
        },
      });
    }, 60_000);

    test('two independent connection pools writing concurrently into one conversation preserve order with zero losses', async () => {
      if (!primarySql || !peerSql) return;
      const p = tablePrefix();
      await createLockedAppTables(primarySql, p);
      const storeA = buildLockedAppStore(primarySql, p);
      const storeB = buildLockedAppStore(peerSql, p);
      const conversationId = `two-proc-${crypto.randomUUID()}`;

      const writeTurn = async (
        store: ReturnType<typeof buildLockedAppStore>,
        tag: string,
      ) => {
        const input = AgentMessageSchema.parse({
          schemaVersion: 1,
          id: `${tag}-input`,
          conversationId,
          role: 'user',
          status: 'committed',
          parts: [{ type: 'text', text: tag }],
          createdAt: '2026-12-26T20:00:00.000Z',
          updatedAt: '2026-12-26T20:00:00.000Z',
        });
        const run = AgentRunSchema.parse({
          schemaVersion: 1,
          id: `${tag}-run`,
          conversationId,
          inputMessageId: input.id,
          inputMessageIds: [input.id],
          assistantMessageId: `${tag}-asst`,
          state: 'queued',
          revision: 0,
          createdAt: '2026-12-26T20:00:00.000Z',
          updatedAt: '2026-12-26T20:00:00.000Z',
        });
        const result = await store.acceptInputAndAssignRun({
          idempotencyKey: `${tag}-key`,
          input,
          run,
        });
        expect(result.outcome).toBe('applied');
      };

      const tasks: Promise<void>[] = [];
      for (let i = 0; i < 8; i += 1) {
        tasks.push(writeTurn(storeA, `proc-a-${i}`));
        tasks.push(writeTurn(storeB, `proc-b-${i}`));
      }
      await Promise.all(tasks);

      const snapshot = await storeA.loadSnapshot(conversationId);
      expect(snapshot.messages).toHaveLength(16);
      expect(snapshot.runs).toHaveLength(16);
      const active = await storeB.listActiveRuns(conversationId);
      expect(active.map((run) => run.inputMessageIds[0])).toEqual(
        snapshot.messages.map((message) => message.id),
      );
      const events = await storeA.readEvents({ conversationId, limit: 50 });
      expect(events.items.map((event) => event.seq)).toEqual(
        Array.from({ length: 16 }, (_, index) => index + 1),
      );
    }, 60_000);
  },
);
