import type { StitchLogger } from '../internal/logger';
import {
  type BoundedLoggerOptions,
  createBoundedLogger,
  logFields,
} from './bounded-logger';
import { prettyLine } from './pretty-line';

/**
 * A process journal: one JSON object per line on standard output.
 *
 * A long-running process without a request — a bot, a worker — had no journal
 * of its own here, so each one chose: a hand-written ndjson writer that cut the
 * stack, `console.log` strings, or pino, where an error logged under any key but
 * `err` became `"error":{}` and a production startup failure had to be
 * reproduced by hand to learn its cause.
 *
 * The line is pino's shape on purpose — numeric `level`, `time` in epoch
 * milliseconds, `msg` — so a supervisor that already recognises
 * `"level":50` as an error, and `pino-pretty` on a developer's terminal, read
 * it unchanged. What pino does not do, this does: every value passes through
 * `createBoundedLogger`, so an `Error` in *any* field — or passed as the data
 * itself, `log.error('…', error)`, written under `err` — keeps its name,
 * message, stack and cause, secrets are masked, and one line stays bounded.
 *
 * `format: 'pretty'` renders the same record for a developer's terminal, and
 * `stderrFrom` sends the lines a supervisor files as errors to standard error —
 * the two things a project kept pino and `pino-pretty` for.
 */

/** pino's numbers, which is the contract a line reader matches on. */
export const JSON_LOG_LEVELS = { debug: 20, info: 30, warn: 40, error: 50 } as const;
export type JsonLogLevel = keyof typeof JSON_LOG_LEVELS;

/**
 * The record a line carries, and where the finished line goes: the caller's
 * `write`, or the standard streams.
 */
export type JsonLoggerOptions = Omit<BoundedLoggerOptions, 'sink'> & {
  /** The lowest level written. Default `info`. */
  readonly level?: JsonLogLevel;
  /** Fields on every line — the service name, the release. A call's own fields win. */
  readonly fields?: Readonly<Record<string, unknown>>;
  /**
   * Default `json`: one pino-shaped line, what a supervisor and a release
   * signal read. `pretty`: the same record as local time, a coloured level,
   * the message and one field per line, an error with its stack and causes —
   * for a developer's terminal, never for a journal a machine reads.
   */
  readonly format?: 'json' | 'pretty';
  /** Default `Date.now`. */
  readonly now?: () => number;
} & (
    | {
        /** Receives each finished line, without a trailing newline. */
        readonly write: (line: string) => void;
        readonly stderrFrom?: never;
      }
    | {
        readonly write?: never;
        /**
         * Lines at this level and above go to standard error, the rest to
         * standard output — a supervisor that keeps a separate error log (PM2)
         * files them there. Default: every line to standard output.
         */
        readonly stderrFrom?: JsonLogLevel;
      }
  );

function standardStreams(stderrFrom: JsonLogLevel | undefined) {
  const from =
    stderrFrom === undefined ? Number.POSITIVE_INFINITY : JSON_LOG_LEVELS[stderrFrom];
  return (line: string, level: JsonLogLevel): void => {
    (JSON_LOG_LEVELS[level] >= from ? process.stderr : process.stdout).write(`${line}\n`);
  };
}

/** Last resort for a value `JSON.stringify` refuses after sanitising — the line is still written. */
function serialise(record: Record<string, unknown>): string {
  try {
    return JSON.stringify(record);
  } catch {
    return JSON.stringify({ level: record.level, time: record.time, msg: record.msg });
  }
}

export function createJsonLogger(options: JsonLoggerOptions = {}): StitchLogger<unknown> {
  const threshold = JSON_LOG_LEVELS[options.level ?? 'info'];
  const write: (line: string, level: JsonLogLevel) => void =
    options.write ?? standardStreams(options.stderrFrom);
  const render =
    options.format === 'pretty'
      ? prettyLine
      : (_level: JsonLogLevel, record: Record<string, unknown>) => serialise(record);
  const now = options.now ?? Date.now;
  const fields = options.fields ?? {};
  const line =
    (level: JsonLogLevel) =>
    (msg: string, data?: Record<string, unknown>): void => {
      // The contract fields lead the line and cannot be overwritten by a
      // call's own `level` or `msg`: a reader matching `"level":50` must not
      // be told otherwise by application data.
      const own = { level: JSON_LOG_LEVELS[level], time: now(), msg };
      write(render(level, Object.assign({ ...own }, data, own)), level);
    };
  const sink: StitchLogger = {
    debug: line('debug'),
    info: line('info'),
    warn: line('warn'),
    error: line('error'),
  };
  const bounded = createBoundedLogger({
    ...options,
    ...(options.repeat !== undefined && {
      repeat: { ...options.repeat, now: options.repeat.now ?? now },
    }),
    sink,
  });
  const gated =
    (level: JsonLogLevel) =>
    (msg: string, data?: unknown): void => {
      if (JSON_LOG_LEVELS[level] < threshold) return;
      bounded[level](msg, { ...fields, ...logFields(data) });
    };
  return {
    debug: gated('debug'),
    info: gated('info'),
    warn: gated('warn'),
    error: gated('error'),
  };
}
