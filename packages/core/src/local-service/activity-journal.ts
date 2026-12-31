/**
 * Who asked a local service for what, and how it ended.
 *
 * An entry is written before the call runs, so a call that kills the service still leaves its
 * trace. The client is the one the key proved; where the call says it comes from — an agent, a
 * session, a project — is the caller's own word and stands in fields of its own.
 */
import { z } from 'zod';
import type { JsonValue } from '../internal/json-stringify';
import type { StitchLogger } from '../internal/logger';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import type { SqliteDatabase, SqliteValue } from '../internal/sqlite';
import { createChangeSignal } from './change-signal';
import {
  assertLocalServiceTables,
  atomically,
  integerColumn,
  SERVICE_INTERRUPTED,
  totalOf,
} from './database';

const DEFAULT_KEPT_CHANGES = 50_000;
const DEFAULT_KEPT_READS = 20_000;
const PRUNE_EVERY = 200;
const MAX_TEXT = 256;
const MAX_DETAILS_BYTES = 8 * 1024;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 500;

/** Whether a call only read or could change something. The two are kept apart by retention. */
export const ActivityKindSchema = z.enum(['read', 'change']);

/** Whether a call only read or could change something. */
export type ActivityKind = z.infer<typeof ActivityKindSchema>;

/** How a call ended; `running` until it did. The words are those of a command's outcome. */
export const ActivityOutcomeSchema = z.enum([
  'running',
  'succeeded',
  'rejected',
  'failed',
  'unknown',
]);

/** How a call ended; `running` until it did. */
export type ActivityOutcome = z.infer<typeof ActivityOutcomeSchema>;

/** Where the caller says the call comes from. Nothing verifies it. */
export interface ActivityOrigin {
  /** How the call was made, in the application's words: `screen`, `voice`, `rule`. */
  readonly via?: string;
  readonly agent?: string;
  readonly session?: string;
  readonly project?: string;
}

/** What is known when a call begins. Never put the call's content here: this is kept. */
export interface ActivityStart {
  readonly operation: string;
  readonly kind: ActivityKind;
  /** What the call acts on, as the owner would name it. Cut at 256 characters. */
  readonly target?: string;
  /** The client the key proved; its name is kept as it was. `undefined` for the owner. */
  readonly client?: { readonly id: string; readonly name: string };
  readonly origin?: ActivityOrigin;
  /** The right that allowed it, `use.grant.id` of the access store: its uses are counted by it. */
  readonly grantId?: string;
  /** The application's own fields, at most 8 KiB of JSON. */
  readonly details?: Readonly<Record<string, JsonValue>>;
}

/** One recorded call. Times are milliseconds since the epoch. */
export interface ActivityEntry {
  readonly id: number;
  readonly at: number;
  /** `null` while the call runs, and for one whose end nobody saw. */
  readonly durationMs: number | null;
  readonly operation: string;
  readonly kind: ActivityKind;
  readonly target: string | null;
  readonly outcome: ActivityOutcome;
  readonly code: string | null;
  readonly client: { readonly id: string; readonly name: string } | null;
  readonly origin: {
    readonly via: string | null;
    readonly agent: string | null;
    readonly session: string | null;
    readonly project: string | null;
  };
  /** The right that allowed it, when the call named one. */
  readonly grantId: string | null;
  readonly details: Readonly<Record<string, JsonValue>> | null;
}

/** Which entries to read; every field narrows. */
export interface ActivityQuery {
  readonly kind?: ActivityKind;
  readonly outcomes?: readonly ActivityOutcome[];
  readonly clientId?: string;
  readonly operation?: string;
  /** What the call acted on, exactly as it was given to `begin`. */
  readonly target?: string;
  /** Only what this right allowed. */
  readonly grantId?: string;
  /** Entries at or after this moment. */
  readonly since?: number;
  /** The `nextBefore` of the previous page. */
  readonly before?: number;
  /** Entries on a page, 1–500. Default 50. */
  readonly limit?: number;
}

/** One page of the journal, the newest first. */
export interface ActivityPage {
  readonly entries: readonly ActivityEntry[];
  /** How many entries the query matches on every page together. */
  readonly total: number;
  /** Pass it as `before` for the next page; `null` on the last one. */
  readonly nextBefore: number | null;
}

/** How often a right was used, by the entries that name it. */
export interface ActivityUse {
  readonly count: number;
  readonly lastAt: number;
}

/** Configuration for {@link createActivityJournal}. */
export interface ActivityJournalConfig {
  /** The application's database, with `LOCAL_SERVICE_MIGRATIONS` applied. */
  readonly db: SqliteDatabase;
  /**
   * How many entries are kept, the newest ones, for each kind apart: reads never push out the
   * history of changes. Default 50 000 changes and 20 000 reads.
   */
  readonly retention?: { readonly changes?: number; readonly reads?: number };
  readonly logger?: StitchLogger;
  readonly now?: () => number;
}

/** The activity journal of a local service, returned by {@link createActivityJournal}. */
export interface ActivityJournal {
  /** Writes a call down before it runs and answers with its ID. */
  begin(entry: ActivityStart): number;
  /** Writes how the call ended. An entry that already ended keeps its first outcome. */
  finish(
    id: number,
    result: { outcome: Exclude<ActivityOutcome, 'running'>; code?: string },
  ): void;
  list(query?: ActivityQuery): ActivityPage;
  /** Every right that kept entries name: how many since a moment, and when the last one was. */
  uses(since: number): ReadonlyMap<string, ActivityUse>;
  /** Marks the calls a previous process left running as `unknown`; answers how many. */
  recover(): number;
  /** Calls `listener` after anything was written. Returns the way to stop. */
  onChange(listener: () => void): () => void;
}

const UseRowSchema = z.object({
  grant_id: z.string(),
  count: integerColumn,
  last_at: integerColumn,
});

const DetailsSchema = z.record(z.string(), z.json());

const EntryRowSchema = z
  .object({
    id: integerColumn,
    at: integerColumn,
    duration_ms: integerColumn.nullable(),
    operation: z.string(),
    kind: ActivityKindSchema,
    target: z.string().nullable(),
    outcome: ActivityOutcomeSchema,
    code: z.string().nullable(),
    client_id: z.string().nullable(),
    client_name: z.string().nullable(),
    via: z.string().nullable(),
    agent: z.string().nullable(),
    session: z.string().nullable(),
    project: z.string().nullable(),
    grant_id: z.string().nullable(),
    details: z.string().nullable(),
  })
  .transform(
    (row): ActivityEntry => ({
      id: row.id,
      at: row.at,
      durationMs: row.duration_ms,
      operation: row.operation,
      kind: row.kind,
      target: row.target,
      outcome: row.outcome,
      code: row.code,
      client:
        row.client_id === null
          ? null
          : { id: row.client_id, name: row.client_name ?? row.client_id },
      origin: {
        via: row.via,
        agent: row.agent,
        session: row.session,
        project: row.project,
      },
      grantId: row.grant_id,
      details: row.details === null ? null : DetailsSchema.parse(JSON.parse(row.details)),
    }),
  );

/** A caller's text, cut to what the journal keeps; empty text is no text. */
function kept(text: string | undefined): string | null {
  if (!text) return null;
  const characters = [...text];
  return characters.length > MAX_TEXT
    ? `${characters.slice(0, MAX_TEXT - 1).join('')}…`
    : text;
}

function detailsText(details: ActivityStart['details']): string | null {
  if (details === undefined) return null;
  const text = JSON.stringify(DetailsSchema.parse(details));
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_DETAILS_BYTES) {
    throw new RangeError(
      `[stitchkit] activity details are ${bytes} bytes; an entry keeps at most ${MAX_DETAILS_BYTES}`,
    );
  }
  return text;
}

/** The conditions of a query without its page. */
function filterOf(query: ActivityQuery): { where: string[]; values: SqliteValue[] } {
  const where: string[] = [];
  const values: SqliteValue[] = [];
  const add = (condition: string, ...parameters: SqliteValue[]): void => {
    where.push(condition);
    values.push(...parameters);
  };
  if (query.kind !== undefined) add('kind = ?', query.kind);
  if (query.outcomes !== undefined)
    add(`outcome IN (${query.outcomes.map(() => '?').join(', ')})`, ...query.outcomes);
  if (query.clientId !== undefined) add('client_id = ?', query.clientId);
  if (query.operation !== undefined) add('operation = ?', query.operation);
  if (query.target !== undefined) add('target = ?', kept(query.target));
  if (query.grantId !== undefined) add('grant_id = ?', query.grantId);
  if (query.since !== undefined) add('at >= ?', query.since);
  return { where, values };
}

const whereOf = (conditions: readonly string[]): string =>
  conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`;

/** The activity journal in the application's database. */
export function createActivityJournal(config: ActivityJournalConfig): ActivityJournal {
  const { db } = config;
  assertPositiveSafeInteger(
    'createActivityJournal retention.changes',
    config.retention?.changes,
  );
  assertPositiveSafeInteger(
    'createActivityJournal retention.reads',
    config.retention?.reads,
  );
  const limits: readonly (readonly [ActivityKind, number])[] = [
    ['change', config.retention?.changes ?? DEFAULT_KEPT_CHANGES],
    ['read', config.retention?.reads ?? DEFAULT_KEPT_READS],
  ];
  const now = config.now ?? Date.now;
  const signal = createChangeSignal('activity journal', config.logger);
  assertLocalServiceTables('createActivityJournal', db);

  function prune(): void {
    for (const [kind, limit] of limits) {
      db.prepare(
        `DELETE FROM stitchkit_activity WHERE kind = ?1 AND id <= (
          SELECT id FROM stitchkit_activity WHERE kind = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)`,
      ).run(kind, limit);
    }
  }
  let untilPrune = 0;

  return {
    begin(entry) {
      const details = detailsText(entry.details);
      const id = atomically(db, () => {
        if (untilPrune === 0) {
          prune();
          untilPrune = PRUNE_EVERY;
        }
        untilPrune -= 1;
        const row = db
          .prepare(
            `INSERT INTO stitchkit_activity
              (at, operation, kind, target, outcome, client_id, client_name, via, agent, session, project, grant_id, details)
              VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          )
          .get(
            now(),
            entry.operation,
            entry.kind,
            kept(entry.target),
            entry.client?.id ?? null,
            kept(entry.client?.name),
            kept(entry.origin?.via),
            kept(entry.origin?.agent),
            kept(entry.origin?.session),
            kept(entry.origin?.project),
            entry.grantId ?? null,
            details,
          );
        return z.object({ id: integerColumn }).parse(row).id;
      });
      signal.changed();
      return id;
    },

    finish(id, result) {
      db.prepare(
        `UPDATE stitchkit_activity SET outcome = ?1, code = ?2, duration_ms = MAX(0, ?3 - at)
          WHERE id = ?4 AND outcome = 'running'`,
      ).run(result.outcome, result.code ?? null, now(), id);
      signal.changed();
    },

    list(query = {}) {
      assertPositiveSafeInteger('activity limit', query.limit);
      const limit = query.limit ?? DEFAULT_PAGE;
      if (limit > MAX_PAGE) throw new RangeError(`activity limit is at most ${MAX_PAGE}`);
      const { where, values } = filterOf(query);
      const total = totalOf(
        db
          .prepare(`SELECT COUNT(*) AS total FROM stitchkit_activity ${whereOf(where)}`)
          .get(...values),
      );
      if (query.before !== undefined) {
        where.push('id < ?');
        values.push(query.before);
      }
      const found = db
        .prepare(
          `SELECT * FROM stitchkit_activity ${whereOf(where)} ORDER BY id DESC LIMIT ?`,
        )
        .all(...values, limit + 1)
        .map((row) => EntryRowSchema.parse(row));
      const entries = found.slice(0, limit);
      return {
        entries,
        total,
        nextBefore: found.length > limit ? (entries.at(-1)?.id ?? null) : null,
      };
    },

    uses(since) {
      const rows = db
        .prepare(
          `SELECT grant_id, SUM(at >= ?) AS count, MAX(at) AS last_at FROM stitchkit_activity
            WHERE grant_id IS NOT NULL GROUP BY grant_id`,
        )
        .all(since)
        .map((row) => UseRowSchema.parse(row));
      return new Map(
        rows.map((row) => [row.grant_id, { count: row.count, lastAt: row.last_at }]),
      );
    },

    recover() {
      const interrupted = atomically(db, () => {
        const total = totalOf(
          db
            .prepare(
              `SELECT COUNT(*) AS total FROM stitchkit_activity WHERE outcome = 'running'`,
            )
            .get(),
        );
        db.prepare(
          `UPDATE stitchkit_activity SET outcome = 'unknown', code = ? WHERE outcome = 'running'`,
        ).run(SERVICE_INTERRUPTED);
        return total;
      });
      if (interrupted > 0) signal.changed();
      return interrupted;
    },

    onChange: signal.onChange,
  };
}
