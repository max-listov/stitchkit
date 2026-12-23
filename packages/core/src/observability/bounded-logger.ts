import type { StitchLogger } from '../internal/logger';
import { isUnsafeKey } from '../internal/safe-json';
import { isRecord } from '../internal/typed';
import { getRequestContext } from './context';
import { type RepeatLimitOptions, repeatLimited } from './log-repeat';
import { type JsonValue, measureSize, sanitizePayload } from './sanitize';

export const DEFAULT_REDACT_PATHS = Object.freeze([
  '*.password',
  '*.token',
  '*.cookie',
  '*.authorization',
  '*.secret',
  '**.password',
  '**.token',
  '**.cookie',
  '**.authorization',
  '**.secret',
]);

export interface BoundedLoggerBounds {
  readonly stringLength?: number;
  /** A string bound for particular keys, wherever they sit — see `SanitizeOptions.maxStringLengthByKey`. */
  readonly stringLengthByKey?: Readonly<Record<string, number>>;
  readonly collectionLength?: number;
  readonly depth?: number;
  readonly entryBytes?: number;
}

export interface BoundedLoggerOptions {
  readonly sink: StitchLogger;
  readonly redact?: {
    readonly paths?: readonly string[];
    readonly keys?: RegExp;
  };
  readonly bounds?: BoundedLoggerBounds;
  readonly sensitiveUrlPatterns?: readonly RegExp[];
  /** Exact secret values masked in every string — see `SanitizeOptions.sensitiveValues`. */
  readonly sensitiveValues?: readonly string[];
  /** Windowed deduplication for repeated `warn` and `error` entries. */
  readonly repeat?: RepeatLimitOptions;
}

type LogLevel = keyof StitchLogger;

function asLogRecord(value: JsonValue | null): {
  message: string;
  data?: Record<string, unknown>;
} {
  if (isRecord(value)) {
    if (value._truncated === true) {
      return {
        message: '[truncated log entry]',
        data: {
          _truncated: true,
          _originalBytes: value._originalBytes,
          preview: value.preview,
        },
      };
    }
    const message =
      typeof value.message === 'string' ? value.message : '[sanitized log entry]';
    const data = value.data;
    return { message, ...(isRecord(data) ? { data } : {}) };
  }
  return { message: '[truncated log entry]', data: { entry: value } };
}

function byteLength(value: unknown): number {
  return measureSize(value).responseBytes;
}

function fitLogRecord(
  record: { message: string; data?: Record<string, unknown> },
  maxBytes: number,
): { message: string; data?: Record<string, unknown> } {
  let message = record.message;
  let data = record.data ? { ...record.data } : undefined;
  while (byteLength({ message, data }) > maxBytes) {
    if (typeof data?.preview === 'string' && data.preview.length > 0) {
      const points = Array.from(data.preview);
      data.preview =
        points.length <= 1 ? '' : `${points.slice(0, points.length / 2).join('')}…`;
      continue;
    }
    if (message.length > 16) {
      const points = Array.from(message);
      message = `${points.slice(0, points.length / 2).join('')}…`;
      continue;
    }
    data = { _truncated: true };
    message = '[truncated]';
    break;
  }
  return { message, ...(data && { data }) };
}

/**
 * What a call's data becomes on the line. A plain object is its fields. An
 * `Error` — `catch (error) { log.error('…', error) }`, the call every pino-era
 * wrapper accepted — goes under `err`, pino's key, and is written with its name,
 * message, stack and cause; spread as fields it had none and vanished. Any
 * other value — a thrown string, an array, a class instance — goes under `value`.
 *
 * The fields are copied one by one: a getter that throws marks its own field
 * `[unreadable]`, as the sanitiser does inside an error, and the line is still
 * written — a spread would throw on it and cost the whole line. Data that
 * refuses even to be inspected (a hostile `Proxy`) is `data: '[unreadable]'`.
 */
export function logFields(data: unknown): Record<string, unknown> | undefined {
  if (data === undefined) return undefined;
  try {
    if (data instanceof Error) return { err: data };
    if (isRecord(data)) {
      const prototype: unknown = Object.getPrototypeOf(data);
      if (prototype === Object.prototype || prototype === null)
        return readableFields(data);
    }
  } catch {
    return { data: '[unreadable]' };
  }
  return { value: data };
}

function readableFields(record: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    // A `__proto__` key would set the prototype of the copy; the sanitiser drops it too.
    if (isUnsafeKey(key)) continue;
    try {
      fields[key] = Reflect.get(record, key);
    } catch {
      fields[key] = '[unreadable]';
    }
  }
  return fields;
}

function swallowRejection(result: unknown): void {
  if (result instanceof Promise) result.catch(() => undefined);
}

/** Decorate any canonical logger with context, redaction, and hard bounds. */
export function createBoundedLogger(
  options: BoundedLoggerOptions,
): StitchLogger<unknown> {
  const entryBytes = options.bounds?.entryBytes ?? 65_536;
  if (!Number.isSafeInteger(entryBytes) || entryBytes < 128) {
    throw new TypeError(
      'createBoundedLogger entryBytes must be an integer of at least 128',
    );
  }
  const emitToSink =
    (level: LogLevel) =>
    (message: string, data?: Record<string, unknown>): void => {
      const fitted = fitLogRecord({ message, data }, entryBytes);
      swallowRejection(options.sink[level](fitted.message, fitted.data));
    };
  const safeSink: StitchLogger = {
    info: emitToSink('info'),
    warn: emitToSink('warn'),
    error: emitToSink('error'),
    debug: emitToSink('debug'),
  };
  const target = options.repeat ? repeatLimited(safeSink, options.repeat) : safeSink;
  const write = (level: LogLevel, message: string, data: unknown): void => {
    try {
      const context = getRequestContext();
      const enriched: Record<string, unknown> = {
        ...logFields(data),
        ...(context?.trace.traceId !== undefined && { traceId: context.trace.traceId }),
        ...(context?.trace.spanId !== undefined && { spanId: context.trace.spanId }),
        ...(context?.userId !== undefined && { userId: context.userId }),
        ...(context?.dimensions !== undefined && { dimensions: context.dimensions }),
      };
      const value = sanitizePayload(
        { message, data: enriched },
        {
          sensitiveKeys: options.redact?.keys,
          includeDefaultSensitiveKeys: true,
          sensitivePaths: [
            ...DEFAULT_REDACT_PATHS,
            ...(options.redact?.paths ?? []).map((path) => `data.${path}`),
          ],
          sensitiveUrlPatterns: options.sensitiveUrlPatterns,
          sensitiveValues: options.sensitiveValues,
          maxStringLength: options.bounds?.stringLength ?? 4_000,
          ...(options.bounds?.stringLengthByKey !== undefined && {
            maxStringLengthByKey: options.bounds.stringLengthByKey,
          }),
          maxCollectionLength: options.bounds?.collectionLength ?? 100,
          maxDepth: options.bounds?.depth ?? 6,
          maxBytes: entryBytes,
        },
      );
      const record = asLogRecord(value);
      target[level](record.message, record.data);
    } catch {
      // Logging must never become the application's failure path.
    }
  };
  return {
    info: (message, data) => write('info', message, data),
    warn: (message, data) => write('warn', message, data),
    error: (message, data) => write('error', message, data),
    debug: (message, data) => write('debug', message, data),
  };
}
