/** The rows of rights and of the requests for them: one statement each, no decision. */
import { z } from 'zod';
import { serializeCanonicalJson } from '../internal/canonical-json';
import type { SqliteDatabase } from '../internal/sqlite';
import type {
  AccessGrant,
  AccessRequest,
  AccessTerm,
  AccessWant,
} from './access-declaration';
import { LocalClientRequestStateSchema } from './client-request-state';
import { integerColumn, totalOf } from './database';

/** Ended rights and answered requests that are kept, the newest ones. */
const ENDED_KEPT = 2_000;
/** Answered requests of one program that its state still shows. */
const ANSWERED_SHOWN = 3;

/** How a right ended. `client`: the program was stopped. */
export type AccessEnd = 'revoked' | 'expired' | 'spent' | 'client';

const GrantRowSchema = z.object({
  id: z.string(),
  client_id: z.string(),
  place: z.string(),
  ability: z.string(),
  action: z.string(),
  once: integerColumn,
  until_at: integerColumn.nullable(),
  reason: z.string().nullable(),
  confirmed_by: z.string().nullable(),
  created_at: integerColumn,
});
const RequestRowSchema = z.object({
  id: z.string(),
  client_id: z.string(),
  wants: z.string(),
  reason: z.string(),
  term: z.string().nullable(),
  state: LocalClientRequestStateSchema.exclude(['replaced']),
  created_at: integerColumn,
  expires_at: integerColumn,
  decided_at: integerColumn.nullable(),
  grant_ids: z.string(),
});
const TermSchema = z.object({ once: z.boolean(), until: z.number().nullable() });
const LIVE = 'ended_at IS NULL AND (until_at IS NULL OR until_at > ?)';

/** A place as the text that finds it again: the order of its keys does not matter. */
export const placeText = (where: unknown): string => serializeCanonicalJson(where);

/** Rights as rows of `stitchkit_access_grants`. */
export function grantRows<TWhere>(
  db: SqliteDatabase,
  where: z.ZodType<TWhere, TWhere>,
  isKnown: (want: { ability: string; action: string }) => boolean,
) {
  function read(raw: unknown): AccessGrant<TWhere> {
    const row = GrantRowSchema.parse(raw);
    return {
      id: row.id,
      clientId: row.client_id,
      where: where.parse(JSON.parse(row.place)),
      ability: row.ability,
      action: row.action,
      once: row.once === 1,
      until: row.until_at,
      reason: row.reason,
      confirmedBy: row.confirmed_by,
      createdAt: row.created_at,
    };
  }
  /** A row the declaration does not read any more opens nothing, and does not stop the service. */
  function readable(raw: unknown): AccessGrant<TWhere>[] {
    const row = GrantRowSchema.parse(raw);
    return isKnown(row) && where.safeParse(JSON.parse(row.place)).success
      ? [read(raw)]
      : [];
  }
  return {
    get(id: string): AccessGrant<TWhere> | undefined {
      const row = db
        .prepare('SELECT * FROM stitchkit_access_grants WHERE id = ?')
        .get(id);
      return row ? read(row) : undefined;
    },
    /** How it ended, or `null` for one that holds. */
    endOf(id: string): string | null {
      const row = db
        .prepare('SELECT ended_by FROM stitchkit_access_grants WHERE id = ?')
        .get(id);
      return z.object({ ended_by: z.string().nullable() }).parse(row).ended_by;
    },
    live(at: number, clientIds?: readonly string[]): AccessGrant<TWhere>[] {
      const some =
        clientIds && `AND client_id IN (${clientIds.map(() => '?').join(', ')})`;
      const values = [at, ...(clientIds ?? [])];
      return db
        .prepare(
          `SELECT * FROM stitchkit_access_grants WHERE ${LIVE} ${some ?? ''} ORDER BY rowid`,
        )
        .all(...values)
        .flatMap(readable);
    },
    /** Rights that hold, of an ability or a place the declaration does not know. */
    unread(at: number): number {
      const total = totalOf(
        db
          .prepare(`SELECT COUNT(*) AS total FROM stitchkit_access_grants WHERE ${LIVE}`)
          .get(at),
      );
      return total - this.live(at).length;
    },
    holders(): string[] {
      return db
        .prepare(
          `SELECT client_id FROM stitchkit_access_grants WHERE ended_at IS NULL
            UNION SELECT client_id FROM stitchkit_access_requests WHERE state = 'waiting'`,
        )
        .all()
        .map((row) => z.object({ client_id: z.string() }).parse(row).client_id);
    },
    /** Writes a right down, or changes the time and the reason of the same one. */
    put(row: {
      id: string;
      clientId: string;
      want: AccessWant<TWhere>;
      term: AccessTerm;
      reason: string | null;
      confirmedBy: string | null;
      at: number;
    }): AccessGrant<TWhere> {
      return read(
        db
          .prepare(
            `INSERT INTO stitchkit_access_grants
              (id, client_id, place, ability, action, once, until_at, reason, confirmed_by, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (client_id, ability, action, place) WHERE ended_at IS NULL
              DO UPDATE SET once = excluded.once, until_at = excluded.until_at,
                reason = coalesce(excluded.reason, reason), confirmed_by = excluded.confirmed_by
              RETURNING *`,
          )
          .get(
            row.id,
            row.clientId,
            placeText(row.want.where),
            row.want.ability,
            row.want.action,
            row.term.once ? 1 : 0,
            row.term.until,
            row.reason,
            row.confirmedBy,
            row.at,
          ),
      );
    },
    end(id: string, by: AccessEnd, at: number): void {
      db.prepare(
        `UPDATE stitchkit_access_grants SET ended_at = ?, ended_by = ?
          WHERE id = ? AND ended_at IS NULL`,
      ).run(at, by, id);
    },
    endOfClient(clientId: string, at: number): void {
      db.prepare(
        `UPDATE stitchkit_access_grants SET ended_at = ?, ended_by = 'client'
          WHERE client_id = ? AND ended_at IS NULL`,
      ).run(at, clientId);
    },
    expire(at: number): void {
      db.prepare(
        `UPDATE stitchkit_access_grants SET ended_at = until_at, ended_by = 'expired'
          WHERE ended_at IS NULL AND until_at <= ?`,
      ).run(at);
    },
    prune(): void {
      db.prepare(
        `DELETE FROM stitchkit_access_grants WHERE ended_at IS NOT NULL AND rowid NOT IN (
          SELECT rowid FROM stitchkit_access_grants WHERE ended_at IS NOT NULL
          ORDER BY ended_at DESC LIMIT ?)`,
      ).run(ENDED_KEPT);
    },
  };
}

/** Requests as rows of `stitchkit_access_requests`. */
export function accessRequestRows<TWhere>(
  db: SqliteDatabase,
  where: z.ZodType<TWhere, TWhere>,
) {
  const WantsSchema = z.array(
    z.object({ where, ability: z.string(), action: z.string() }),
  );
  function read(raw: unknown): AccessRequest<TWhere> {
    const row = RequestRowSchema.parse(raw);
    return {
      id: row.id,
      clientId: row.client_id,
      wants: WantsSchema.parse(JSON.parse(row.wants)),
      reason: row.reason,
      term: row.term === null ? null : TermSchema.parse(JSON.parse(row.term)),
      state: row.state,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      decidedAt: row.decided_at,
      grantIds: z.array(z.string()).parse(JSON.parse(row.grant_ids)),
    };
  }
  /** One whose places the declaration does not read any more is not shown. */
  function readable(raw: unknown): AccessRequest<TWhere>[] {
    const { wants } = RequestRowSchema.parse(raw);
    return WantsSchema.safeParse(JSON.parse(wants)).success ? [read(raw)] : [];
  }
  return {
    get(id: string): AccessRequest<TWhere> | undefined {
      const row = db
        .prepare('SELECT * FROM stitchkit_access_requests WHERE id = ?')
        .get(id);
      return row ? read(row) : undefined;
    },
    /** The last request of a program for exactly this. */
    same(clientId: string, digest: string): AccessRequest<TWhere> | undefined {
      const row = db
        .prepare(
          `SELECT * FROM stitchkit_access_requests WHERE client_id = ? AND digest = ?
            ORDER BY rowid DESC LIMIT 1`,
        )
        .get(clientId, digest);
      return row ? read(row) : undefined;
    },
    waiting(clientId: string): number {
      return totalOf(
        db
          .prepare(
            `SELECT COUNT(*) AS total FROM stitchkit_access_requests
              WHERE client_id = ? AND state = 'waiting'`,
          )
          .get(clientId),
      );
    },
    /** What waits, and the last answers of each program. */
    shown(clientId?: string): AccessRequest<TWhere>[] {
      const one = clientId === undefined ? '' : 'WHERE client_id = ?';
      const values = clientId === undefined ? [] : [clientId];
      return db
        .prepare(
          `SELECT * FROM (
            SELECT *, rowid AS place, ROW_NUMBER() OVER (
              PARTITION BY client_id, state = 'waiting' ORDER BY rowid DESC) AS nth
            FROM stitchkit_access_requests ${one}
          ) WHERE state = 'waiting' OR nth <= ${ANSWERED_SHOWN} ORDER BY place`,
        )
        .all(...values)
        .flatMap(readable);
    },
    insert(row: {
      id: string;
      clientId: string;
      digest: string;
      wants: readonly AccessWant<TWhere>[];
      reason: string;
      term: AccessTerm | null;
      at: number;
      expiresAt: number;
    }): void {
      db.prepare(
        `INSERT INTO stitchkit_access_requests
          (id, client_id, digest, wants, reason, term, state, created_at, expires_at, grant_ids)
          VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?, '[]')`,
      ).run(
        row.id,
        row.clientId,
        row.digest,
        JSON.stringify(row.wants),
        row.reason,
        row.term && JSON.stringify(row.term),
        row.at,
        row.expiresAt,
      );
    },
    settle(
      id: string,
      state: 'accepted' | 'denied',
      at: number,
      grantIds: readonly string[],
    ): void {
      db.prepare(
        `UPDATE stitchkit_access_requests SET state = ?, decided_at = ?, grant_ids = ?
          WHERE id = ?`,
      ).run(state, at, JSON.stringify(grantIds), id);
    },
    endOfClient(clientId: string, at: number): void {
      db.prepare(
        `UPDATE stitchkit_access_requests SET state = 'revoked', decided_at = ?
          WHERE client_id = ? AND state = 'waiting'`,
      ).run(at, clientId);
    },
    expire(at: number): void {
      db.prepare(
        `UPDATE stitchkit_access_requests SET state = 'expired', decided_at = expires_at
          WHERE state = 'waiting' AND expires_at <= ?`,
      ).run(at);
    },
    prune(): void {
      db.prepare(
        `DELETE FROM stitchkit_access_requests WHERE state != 'waiting' AND rowid NOT IN (
          SELECT rowid FROM stitchkit_access_requests WHERE state != 'waiting'
          ORDER BY rowid DESC LIMIT ?)`,
      ).run(ENDED_KEPT);
    },
  };
}

/** When the next right or request runs out by itself, or `null`. */
export function nextEnd(db: SqliteDatabase): number | null {
  const row = db
    .prepare(
      `SELECT MIN(at) AS at FROM (
        SELECT MIN(until_at) AS at FROM stitchkit_access_grants WHERE ended_at IS NULL
        UNION ALL SELECT MIN(expires_at) FROM stitchkit_access_requests WHERE state = 'waiting')`,
    )
    .get();
  return z.object({ at: integerColumn.nullable() }).parse(row).at;
}
