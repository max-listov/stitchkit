/** The rows of clients and their requests: one statement each, no decision. */
import { z } from 'zod';
import { AppError } from '../contract/errors';
import type { SqliteDatabase } from '../internal/sqlite';
import { LocalClientRequestStateSchema } from './client-request-state';
import type {
  LocalClient,
  LocalClientErrorCode,
  LocalClientRequest,
  LocalClientRequestState,
} from './clients-contract';
import { integerColumn, totalOf } from './database';

/** Decided requests kept for each client, the newest ones. */
const DECIDED_KEPT = 20;
const CLIENTS =
  'SELECT id, name, key_preview, policy, created_at, last_used_at, revoked_at FROM stitchkit_local_clients';

const ClientRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  key_preview: z.string(),
  policy: z.string(),
  created_at: integerColumn,
  last_used_at: integerColumn.nullable(),
  revoked_at: integerColumn.nullable(),
});

const RequestRowSchema = z.object({
  id: z.string(),
  client_id: z.string(),
  policy: z.string(),
  state: LocalClientRequestStateSchema,
  created_at: integerColumn,
  expires_at: integerColumn,
  decided_at: integerColumn.nullable(),
});

/** What the store refuses with: a code a program can act on and no internal cause. */
export function refusal(code: LocalClientErrorCode, message: string): AppError {
  return new AppError(code, { message, retryable: false });
}

/** Reads a stored policy with the schema that wrote it; `owner` names the row in the failure. */
export function storedPolicy<TPolicy>(
  schema: z.ZodType<TPolicy>,
  owner: string,
  stored: string,
): TPolicy {
  try {
    return schema.parse(JSON.parse(stored));
  } catch (cause) {
    throw new Error(
      `[stitchkit] policySchema refuses the stored policy of ${owner}. A policy is stored as JSON: the schema must read back what it wrote, and stored policies are migrated together with it.`,
      { cause },
    );
  }
}

/** Clients as rows of `stitchkit_local_clients`. */
export function clientRows<TPolicy>(db: SqliteDatabase, schema: z.ZodType<TPolicy>) {
  function read(row: unknown): LocalClient<TPolicy> {
    const found = ClientRowSchema.parse(row);
    return {
      id: found.id,
      name: found.name,
      keyPreview: found.key_preview,
      policy: storedPolicy(schema, `local client ${found.id}`, found.policy),
      createdAt: found.created_at,
      lastUsedAt: found.last_used_at,
      revokedAt: found.revoked_at,
    };
  }
  /** Sets one column. The names are this module's own, never a caller's. */
  const set = (column: 'name' | 'policy' | 'last_used_at' | 'revoked_at') => {
    const sql = `UPDATE stitchkit_local_clients SET ${column} = ? WHERE id = ?`;
    return (id: string, value: string | number): void => {
      db.prepare(sql).run(value, id);
    };
  };
  const setPolicyText = set('policy');
  return {
    get(id: string): LocalClient<TPolicy> {
      const row = db.prepare(`${CLIENTS} WHERE id = ?`).get(id);
      if (!row) throw refusal('CLIENT_NOT_FOUND', 'There is no client with this ID');
      return read(row);
    },
    byKeyHash(hash: string): LocalClient<TPolicy> | undefined {
      const row = db.prepare(`${CLIENTS} WHERE key_hash = ?`).get(hash);
      return row ? read(row) : undefined;
    },
    list(revoked: 'include' | 'omit'): readonly LocalClient<TPolicy>[] {
      const where = revoked === 'include' ? '' : 'WHERE revoked_at IS NULL';
      return db.prepare(`${CLIENTS} ${where} ORDER BY rowid DESC`).all().map(read);
    },
    /** How many can call. */
    count(): number {
      return totalOf(
        db
          .prepare(
            'SELECT COUNT(*) AS total FROM stitchkit_local_clients WHERE revoked_at IS NULL',
          )
          .get(),
      );
    },
    insert(row: {
      id: string;
      name: string;
      keyHash: string;
      keyPreview: string;
      policy: TPolicy;
      at: number;
    }): void {
      db.prepare(
        `INSERT INTO stitchkit_local_clients
          (id, name, key_hash, key_preview, policy, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.name,
        row.keyHash,
        row.keyPreview,
        JSON.stringify(row.policy),
        row.at,
      );
    },
    setName: set('name'),
    setLastUsed: set('last_used_at'),
    setRevoked: set('revoked_at'),
    setPolicy(id: string, policy: TPolicy): void {
      setPolicyText(id, JSON.stringify(policy));
    },
    /** Keeps the newest `kept` revoked clients, and drops the requests of the others with them. */
    dropRevoked(kept: number): void {
      db.prepare(
        `DELETE FROM stitchkit_local_clients WHERE revoked_at IS NOT NULL AND rowid NOT IN (
          SELECT rowid FROM stitchkit_local_clients WHERE revoked_at IS NOT NULL
          ORDER BY revoked_at DESC LIMIT ?)`,
      ).run(kept);
      db.exec(
        `DELETE FROM stitchkit_local_client_requests
          WHERE client_id NOT IN (SELECT id FROM stitchkit_local_clients)`,
      );
    },
  };
}

/** Requests as rows of `stitchkit_local_client_requests`. */
export function requestRows<TPolicy>(
  db: SqliteDatabase,
  schema: z.ZodType<TPolicy>,
  clientOf: (id: string) => LocalClient<TPolicy>,
) {
  function read(row: unknown): LocalClientRequest<TPolicy> {
    const found = RequestRowSchema.parse(row);
    return {
      id: found.id,
      client: clientOf(found.client_id),
      policy: storedPolicy(schema, `request ${found.id}`, found.policy),
      state: found.state,
      createdAt: found.created_at,
      expiresAt: found.expires_at,
      decidedAt: found.decided_at,
    };
  }
  return {
    get(id: string): LocalClientRequest<TPolicy> {
      const row = db
        .prepare('SELECT * FROM stitchkit_local_client_requests WHERE id = ?')
        .get(id);
      if (!row)
        throw refusal('CLIENT_REQUEST_NOT_FOUND', 'There is no request with this ID');
      return read(row);
    },
    waiting(): readonly LocalClientRequest<TPolicy>[] {
      return db
        .prepare(
          `SELECT * FROM stitchkit_local_client_requests WHERE state = 'waiting' ORDER BY rowid`,
        )
        .all()
        .map(read);
    },
    /** Adds a request that waits and drops the client's oldest decided ones. */
    insert(row: {
      id: string;
      clientId: string;
      policy: TPolicy;
      at: number;
      expiresAt: number;
    }): void {
      db.prepare(
        `INSERT INTO stitchkit_local_client_requests
          (id, client_id, policy, state, created_at, expires_at)
          VALUES (?, ?, ?, 'waiting', ?, ?)`,
      ).run(row.id, row.clientId, JSON.stringify(row.policy), row.at, row.expiresAt);
      db.prepare(
        `DELETE FROM stitchkit_local_client_requests
          WHERE client_id = ?1 AND state != 'waiting' AND rowid NOT IN (
            SELECT rowid FROM stitchkit_local_client_requests
            WHERE client_id = ?1 AND state != 'waiting' ORDER BY rowid DESC LIMIT ?2)`,
      ).run(row.clientId, DECIDED_KEPT);
    },
    settle(id: string, state: LocalClientRequestState, at: number): void {
      db.prepare(
        'UPDATE stitchkit_local_client_requests SET state = ?, decided_at = ? WHERE id = ?',
      ).run(state, at, id);
    },
    closeWaiting(clientId: string, state: 'replaced' | 'revoked', at: number): void {
      db.prepare(
        `UPDATE stitchkit_local_client_requests SET state = ?, decided_at = ?
          WHERE client_id = ? AND state = 'waiting'`,
      ).run(state, at, clientId);
    },
    /** Closes what waited too long. */
    expire(at: number): void {
      db.prepare(
        `UPDATE stitchkit_local_client_requests SET state = 'expired', decided_at = expires_at
          WHERE state = 'waiting' AND expires_at <= ?`,
      ).run(at);
    },
  };
}
