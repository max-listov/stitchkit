/**
 * One execution for one request, whatever the client repeats.
 *
 * A client that lost the answer sends the same command again. For a read that is harmless; for a
 * pump it is a second switch. Here a command is known by the client and the ID the client gave it:
 * the first call runs, every other call of that ID gets the same outcome — while it runs, after it
 * ended and after the service restarted.
 *
 * What a receipt can say after a crash depends on one line the command writes itself: `sent()`,
 * before anything leaves for the device. Without it nothing happened; with it nobody knows.
 */
import { z } from 'zod';
import { AppError, type StitchErrorCode } from '../contract/errors';
import { raceAbort } from '../internal/abort-race';
import type { StitchLogger } from '../internal/logger';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import type { SqliteDatabase } from '../internal/sqlite';
import { canonicalDigest } from '../internal/stable-digest';
import { reportFailure } from './change-signal';
import {
  assertLocalServiceTables,
  atomically,
  integerColumn,
  SERVICE_INTERRUPTED,
  totalOf,
} from './database';

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_MAX_PER_CLIENT = 10_000;
const MAX_RESULT_BYTES = 64 * 1024;

/** The ID a client gives one command: put it in the contract's input and send it again unchanged. */
export const CommandRequestIdSchema = z.string().min(1).max(128);

/** Why a command was not taken; the `code` of the `AppError` that `run` throws. */
export type CommandReceiptErrorCode = Extract<
  StitchErrorCode,
  'REQUEST_ID_REUSED' | 'COMMAND_RECEIPTS_FULL'
>;

/**
 * How a command ended.
 *
 * - `succeeded` — it was carried out;
 * - `rejected` — it was refused before anything was sent;
 * - `failed` — it was sent and the other side said no;
 * - `unknown` — it was sent and nobody knows what became of it. Read the device, never send again.
 */
export type CommandOutcome<TResult> =
  | {
      readonly state: 'succeeded';
      readonly result: TResult;
      /** This call did not run the command: it repeats one that did. */
      readonly repeated: boolean;
    }
  | {
      readonly state: 'rejected' | 'failed' | 'unknown';
      readonly code: string;
      readonly message: string;
      /**
       * Whether a new command could succeed: what the error said, `true` for one the service was
       * stopped before, `null` when nobody said. Always `false` for `unknown`.
       */
      readonly retryable: boolean | null;
      readonly repeated: boolean;
    };

/** Which command this is, and what its result looks like. */
export interface CommandCall<TSchema extends z.ZodType> {
  readonly clientId: string;
  readonly requestId: string;
  /** The operation's name. The same ID for another operation or input is refused. */
  readonly operation: string;
  /** The command's own input, as JSON. Compared by content, whatever the order of its keys. */
  readonly input: unknown;
  /** Reads the result back for a repeat, so every call gets the same value. At most 64 KiB. */
  readonly result: TSchema;
  /** Stops this call's wait. The command itself runs on: a repeat gets its outcome. */
  readonly signal?: AbortSignal;
}

/** The running command, given to the function that carries it out. */
export interface RunningCommand {
  /** Call it right before anything leaves for the device. Written to disk before it returns. */
  sent(): void;
  /** `throw command.failed(code, message)`: it was sent and the other side said no. */
  failed(code: string, message: string, options?: { retryable?: boolean }): Error;
}

/** Configuration for {@link createCommandReceipts}. */
export interface CommandReceiptsConfig {
  /** The application's database, with `LOCAL_SERVICE_MIGRATIONS` applied. */
  readonly db: SqliteDatabase;
  /**
   * How long a finished command is remembered. A repeat that comes later runs again, so keep it
   * longer than any client keeps trying. Default seven days.
   */
  readonly retentionMs?: number;
  /**
   * Remembered commands of one client. One more is refused with `COMMAND_RECEIPTS_FULL` instead of
   * forgetting a command that may still be repeated. Default 10 000.
   */
  readonly maxPerClient?: number;
  readonly logger?: StitchLogger;
  readonly now?: () => number;
}

/** What a restart left behind. */
export interface CommandRecovery {
  /** Taken and never sent: nothing happened. */
  readonly rejected: number;
  /** Sent without an outcome. */
  readonly unknown: number;
}

/** Command receipts of one local service, returned by {@link createCommandReceipts}. */
export interface CommandReceipts {
  /**
   * Runs `execute` once for the client's `requestId` and answers every call of that ID with the
   * same outcome. What `execute` throws becomes the outcome: `rejected` before `sent()`, `unknown`
   * after it. An `AppError` keeps its code and message; any other error is logged and stored as
   * `INTERNAL_SERVER_ERROR`.
   */
  run<TSchema extends z.ZodType>(
    call: CommandCall<TSchema>,
    execute: (command: RunningCommand) => z.input<TSchema> | Promise<z.input<TSchema>>,
  ): Promise<CommandOutcome<z.output<TSchema>>>;
  /**
   * Settles what the previous process left open. Call it once when the service starts; a command
   * nobody settled this way is settled when it is repeated.
   */
  recover(): CommandRecovery;
}

const ReceiptRowSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('accepted'), digest: z.string() }),
  z.object({ state: z.literal('sent'), digest: z.string() }),
  z.object({
    state: z.literal('succeeded'),
    digest: z.string(),
    result: z.string().nullable(),
  }),
  z.object({
    state: z.enum(['rejected', 'failed', 'unknown']),
    digest: z.string(),
    code: z.string(),
    message: z.string(),
    retryable: integerColumn.nullable(),
  }),
]);

/** An outcome as it is stored: the result is text until a caller's schema reads it. */
type Settled =
  | { readonly state: 'succeeded'; readonly result: string | null }
  | {
      readonly state: 'rejected' | 'failed' | 'unknown';
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean | null;
    };

interface Running {
  readonly digest: string;
  readonly settled: Promise<Settled>;
}

/** What this process runs now, by database: two stores on one handle see each other's commands. */
const runningByDatabase = new WeakMap<SqliteDatabase, Map<string, Running>>();

function runningOn(db: SqliteDatabase): Map<string, Running> {
  const known = runningByDatabase.get(db);
  if (known) return known;
  const created = new Map<string, Running>();
  runningByDatabase.set(db, created);
  return created;
}

/** The other side's answer «no», thrown by the command and told apart from a lost answer. */
class CommandFailedError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean | null,
  ) {
    super(message);
    this.name = 'CommandFailedError';
  }
}

const keyOf = (clientId: string, requestId: string): string =>
  JSON.stringify([clientId, requestId]);

function interrupted(state: 'accepted' | 'sent'): Settled {
  return state === 'accepted'
    ? {
        state: 'rejected',
        code: SERVICE_INTERRUPTED,
        message: 'The service stopped before this command was sent',
        retryable: true,
      }
    : {
        state: 'unknown',
        code: SERVICE_INTERRUPTED,
        message:
          'The service stopped after this command was sent, before its outcome was known',
        retryable: false,
      };
}

function assertSameCommand(known: string, digest: string): void {
  if (known === digest) return;
  throw new AppError('REQUEST_ID_REUSED', {
    message: 'This request ID already belongs to a different command',
    retryable: false,
  });
}

function encodeResult<TSchema extends z.ZodType>(
  schema: TSchema,
  value: unknown,
): string | null {
  if (value === undefined) {
    schema.parse(undefined);
    return null;
  }
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError('A command result must be JSON');
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_RESULT_BYTES) {
    throw new RangeError(
      `A command result is ${bytes} bytes; a receipt keeps at most ${MAX_RESULT_BYTES}`,
    );
  }
  schema.parse(JSON.parse(text));
  return text;
}

function outcomeOf<TSchema extends z.ZodType>(
  schema: TSchema,
  settled: Settled,
  repeated: boolean,
): CommandOutcome<z.output<TSchema>> {
  if (settled.state !== 'succeeded') return { ...settled, repeated };
  const value: unknown = settled.result === null ? undefined : JSON.parse(settled.result);
  return { state: 'succeeded', result: schema.parse(value), repeated };
}

/** How a command that threw ended; what is not an `AppError` goes to the log only. */
function settledBy(
  error: unknown,
  sent: boolean,
  call: CommandCall<z.ZodType>,
  logger: StitchLogger | undefined,
): Settled {
  if (error instanceof CommandFailedError)
    return {
      state: 'failed',
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    };
  const state = sent ? 'unknown' : 'rejected';
  // What was sent without an answer is not to be sent again, whatever the error says of itself.
  const retryable = sent ? false : AppError.is(error) ? (error.retryable ?? null) : null;
  if (AppError.is(error))
    return { state, code: error.code, message: error.message, retryable };
  reportFailure(logger, 'local service command failed', {
    operation: call.operation,
    clientId: call.clientId,
    requestId: call.requestId,
    outcome: state,
    error,
  });
  return {
    state,
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error',
    retryable,
  };
}

/** Command receipts in the application's database. One process at a time owns that database. */
export function createCommandReceipts(config: CommandReceiptsConfig): CommandReceipts {
  const { db } = config;
  assertPositiveSafeInteger('createCommandReceipts retentionMs', config.retentionMs);
  assertPositiveSafeInteger('createCommandReceipts maxPerClient', config.maxPerClient);
  const retentionMs = config.retentionMs ?? DEFAULT_RETENTION_MS;
  const maxPerClient = config.maxPerClient ?? DEFAULT_MAX_PER_CLIENT;
  const now = config.now ?? Date.now;
  assertLocalServiceTables('createCommandReceipts', db);
  const running = runningOn(db);

  function finish(clientId: string, requestId: string, settled: Settled): void {
    db.prepare(
      `UPDATE stitchkit_command_receipts
        SET state = ?, result = ?, code = ?, message = ?, retryable = ?, finished_at = ?
        WHERE client_id = ? AND request_id = ?`,
    ).run(
      settled.state,
      settled.state === 'succeeded' ? settled.result : null,
      settled.state === 'succeeded' ? null : settled.code,
      settled.state === 'succeeded' ? null : settled.message,
      settled.state === 'succeeded' || settled.retryable === null
        ? null
        : Number(settled.retryable),
      now(),
      clientId,
      requestId,
    );
  }

  /** Takes the command, or answers with what is stored for this ID. */
  function claim(
    call: { clientId: string; requestId: string; operation: string },
    digest: string,
  ): Settled | undefined {
    return atomically(db, () => {
      db.prepare('DELETE FROM stitchkit_command_receipts WHERE finished_at <= ?').run(
        now() - retentionMs,
      );
      const row = db
        .prepare(
          `SELECT digest, state, result, code, message, retryable FROM stitchkit_command_receipts
            WHERE client_id = ? AND request_id = ?`,
        )
        .get(call.clientId, call.requestId);
      if (row) {
        const stored = ReceiptRowSchema.parse(row);
        assertSameCommand(stored.digest, digest);
        if (stored.state === 'accepted' || stored.state === 'sent') {
          // Not one this process runs, so the process that ran it is gone.
          const settled = interrupted(stored.state);
          finish(call.clientId, call.requestId, settled);
          return settled;
        }
        if (stored.state === 'succeeded')
          return { state: stored.state, result: stored.result };
        const { state, code, message, retryable } = stored;
        return {
          state,
          code,
          message,
          retryable: retryable === null ? null : retryable === 1,
        };
      }
      const total = totalOf(
        db
          .prepare(
            'SELECT COUNT(*) AS total FROM stitchkit_command_receipts WHERE client_id = ?',
          )
          .get(call.clientId),
      );
      if (total >= maxPerClient) {
        throw new AppError('COMMAND_RECEIPTS_FULL', {
          message: `This client already has ${maxPerClient} remembered commands`,
          retryable: false,
        });
      }
      db.prepare(
        `INSERT INTO stitchkit_command_receipts
          (client_id, request_id, operation, digest, state, accepted_at)
          VALUES (?, ?, ?, ?, 'accepted', ?)`,
      ).run(call.clientId, call.requestId, call.operation, digest, now());
      return undefined;
    });
  }

  async function carryOut<TSchema extends z.ZodType>(
    call: CommandCall<TSchema>,
    execute: (command: RunningCommand) => z.input<TSchema> | Promise<z.input<TSchema>>,
  ): Promise<Settled> {
    let sent = false;
    const command: RunningCommand = {
      sent() {
        if (sent) return;
        db.prepare(
          `UPDATE stitchkit_command_receipts SET state = 'sent', sent_at = ?
            WHERE client_id = ? AND request_id = ? AND state = 'accepted'`,
        ).run(now(), call.clientId, call.requestId);
        sent = true;
      },
      failed: (code, message, options = {}) =>
        new CommandFailedError(code, message, options.retryable ?? null),
    };
    let settled: Settled;
    try {
      const value: unknown = await execute(command);
      settled = { state: 'succeeded', result: encodeResult(call.result, value) };
    } catch (error) {
      settled = settledBy(error, sent, call, config.logger);
    }
    finish(call.clientId, call.requestId, settled);
    return settled;
  }

  return {
    async run(call, execute) {
      call.signal?.throwIfAborted();
      const requestId = CommandRequestIdSchema.parse(call.requestId);
      const digest = canonicalDigest([call.operation, call.input]);
      const key = keyOf(call.clientId, requestId);
      const wait = (settled: Promise<Settled>) =>
        call.signal ? raceAbort(settled, call.signal) : settled;

      const live = running.get(key);
      if (live) {
        assertSameCommand(live.digest, digest);
        return outcomeOf(call.result, await wait(live.settled), true);
      }
      const stored = claim(call, digest);
      if (stored) return outcomeOf(call.result, stored, true);

      // Known as running before `execute` starts, so a repeat it makes itself is a repeat too.
      const settled = Promise.resolve()
        .then(() => carryOut(call, execute))
        .finally(() => running.delete(key));
      // A caller that stopped waiting leaves nobody to hear a receipt that could not be written.
      settled.catch((error: unknown) =>
        reportFailure(config.logger, 'local service receipt was not written', {
          operation: call.operation,
          clientId: call.clientId,
          requestId,
          error,
        }),
      );
      running.set(key, { digest, settled });
      return outcomeOf(call.result, await wait(settled), false);
    },

    recover() {
      return atomically(db, () => {
        const open = z
          .array(
            z.object({
              client_id: z.string(),
              request_id: z.string(),
              state: z.enum(['accepted', 'sent']),
            }),
          )
          .parse(
            db
              .prepare(
                `SELECT client_id, request_id, state FROM stitchkit_command_receipts
                  WHERE finished_at IS NULL`,
              )
              .all(),
          )
          .filter((row) => !running.has(keyOf(row.client_id, row.request_id)));
        for (const row of open)
          finish(row.client_id, row.request_id, interrupted(row.state));
        const rejected = open.filter((row) => row.state === 'accepted').length;
        return { rejected, unknown: open.length - rejected };
      });
    },
  };
}
