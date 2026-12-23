import type { ZodType, z } from 'zod';
import { omitUndefinedProperties } from '../internal/json-stringify';
import { isRecord } from '../internal/typed';
import { formatZodError, zodIssues } from '../internal/zod-issues';
import { AppError } from './errors';

/**
 * Every failure, as the contract's error: normalization of thrown values into
 * `AppError`, the stable code of a thrown value, and validation of a handler's
 * result against the declared output. Transport-neutral — HTTP, tools and
 * realtime all answer through these. Split from the zod formatting in
 * `internal/zod-issues`, which needs no contract and stays the graph's leaf.
 */

/** Cap on structured issues carried in a `VALIDATION_ERROR`'s `details`. */
const MAX_DETAIL_ISSUES = 20;

/**
 * The stable error code for a thrown value — `AppError.code`, else `undefined`.
 * Side-effect-free (unlike `normalizeError`, it never logs): for access-log
 * attribution on a path where the response is produced elsewhere — a custom
 * `onError` hook that returns its own `Response`.
 */
export function errorCode(err: unknown): string | undefined {
  if (AppError.is(err)) return err.code;
  return undefined;
}

/**
 * The caller's input failed the contract: `VALIDATION_ERROR` 400 with the
 * structured field issues in `details` (so a machine client matches on fields
 * instead of parsing the message) and the `ZodError` as `cause`.
 *
 * Only the contract boundary raises this — {@link parseContractInput}. A
 * `ZodError` thrown anywhere else is the server's own schema failing on data it
 * produced or fetched, and `normalizeError` answers it as an internal error.
 */
export function invalidInput(error: z.ZodError): AppError {
  return new AppError('VALIDATION_ERROR', {
    message: formatZodError(error),
    status: 400,
    details: {
      issues: zodIssues(error).slice(0, MAX_DETAIL_ISSUES),
    },
    cause: error,
  });
}

/** Validate what the caller sent against a contract schema; a failure is {@link invalidInput}. */
export function parseContractInput<T>(schema: ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalidInput(parsed.error);
  return parsed.data;
}

/**
 * The message a **server-side record** should carry for a failure — an audit
 * row, not a response.
 *
 * Normally the envelope's: it is truthful for an `AppError` or a `ZodError`, and
 * it is what the caller was told, so the record and the response agree. The
 * exception is the scrubbed one — an unexpected throw becomes
 * `INTERNAL_SERVER_ERROR` / "Internal server error", which tells a later reader
 * nothing at all, and there the raw message goes in instead.
 *
 * The line this holds is not "the framework never touches a raw message" but
 * **"a raw message never crosses to the caller"**. Shared by the HTTP and tool
 * paths so that line is one rule in one place. → ADR 0042.
 */
export function recordedErrorMessage(
  code: string,
  envelopeMessage: string | undefined,
  thrown: unknown,
): string | undefined {
  // Both codes scrub the caller-facing envelope, so the record must take the
  // raw message instead — for a realtime violation that is the line naming the
  // event, direction and phase.
  if (
    (code === 'INTERNAL_SERVER_ERROR' || code === 'REALTIME_CONTRACT_VIOLATION') &&
    thrown !== undefined
  ) {
    if (thrown instanceof Error) return thrown.message;
    if (typeof thrown === 'string') return thrown;
  }
  return envelopeMessage;
}

/** Internal transport policy; HTTP records unexpected causes, tool runners retain them out-of-band. */
export interface NormalizeErrorOptions {
  logUnexpected?: boolean;
}

export function normalizeError(
  err: unknown,
  options: NormalizeErrorOptions = {},
): AppError {
  if (AppError.is(err)) {
    // A realtime contract violation is a SERVER bug whose details — event
    // name, direction, field paths — are internal shape. Scrub them before
    // they cross to the caller; the full message still reaches observability
    // through `recordedErrorMessage`, which receives the raw thrown error.
    if (err.code === 'REALTIME_CONTRACT_VIOLATION') {
      return new AppError('REALTIME_CONTRACT_VIOLATION', {
        message: 'Realtime contract violation',
        status: 500,
      });
    }
    return err;
  }

  // An unexpected error: log the real cause server-side, but return a generic
  // message to the caller — a raw `Error.message` can carry internal detail
  // (a DB connection string, a file path, a stack fragment). A `ZodError` is one
  // of these: the caller's input was already validated at the contract boundary
  // (`parseContractInput`), so a schema failing here is the server's own parse
  // of an upstream answer or a stored row, and its paths are internal shape.
  if (options.logUnexpected !== false) console.error('[stitchkit] unhandled error:', err);
  return new AppError('INTERNAL_SERVER_ERROR', {
    message: 'Internal server error',
    status: 500,
  });
}

/**
 * Every key present before validation and absent after it, as dot-paths.
 *
 * Deep on purpose: a field trimmed three levels down is exactly what a top-level
 * comparison misses, and a half-answer sends someone hunting the wrong endpoint.
 * Arrays are walked by index; a `.loose()` / `.catchall()` schema keeps its
 * extras, so it reports nothing.
 */
function strippedPaths(
  before: unknown,
  after: unknown,
  prefix: string,
  ancestors: Set<object> = new Set(),
): string[] {
  if (before === after) return [];
  if (Array.isArray(before)) {
    if (!Array.isArray(after) || ancestors.has(before)) return [];
    ancestors.add(before);
    try {
      return before.flatMap((item, i) =>
        strippedPaths(item, after[i], `${prefix}[${i}]`, ancestors),
      );
    } finally {
      ancestors.delete(before);
    }
  }
  if (!isRecord(before) || !isRecord(after) || ancestors.has(before)) return [];
  ancestors.add(before);
  try {
    const paths: string[] = [];
    for (const [key, value] of Object.entries(before)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!(key in after)) {
        paths.push(path);
        continue;
      }
      paths.push(...strippedPaths(value, after[key], path, ancestors));
    }
    return paths;
  } finally {
    ancestors.delete(before);
  }
}

/**
 * Validate a handler's return value against the contract `output` schema in its
 * JSON wire form (omitting `undefined`-valued plain-object properties while
 * keeping non-JSON values such as functions, `NaN` and array-element `undefined`
 * so the schema still refuses them at their field paths). A mismatch is a
 * **server** fault (the handler broke its own contract) — shared by the HTTP and
 * tool transports so both report it identically.
 *
 * `onStripped` is the migration diagnostic: a handler returning more than its
 * contract declares has the extra fields **deleted**, correctly but invisibly —
 * types cannot catch it (structural typing does not reject excess properties) and
 * nothing logs it. Pass a reporter to find out; omit it and nothing is computed.
 */
export function validateHandlerOutput(
  schema: ZodType,
  data: unknown,
  onStripped?: (paths: string[]) => void,
): { ok: true; data: unknown } | { ok: false; message: string; error?: z.ZodError } {
  const wire = omitUndefinedProperties(data);
  const parsed = schema.safeParse(wire);
  if (parsed.success) {
    const normalized = omitUndefinedProperties(parsed.data);
    // The diff runs ONLY when a diagnostic is attached — with the flag off there
    // is no walk and no cost on the response path. → ADR 0037.
    if (onStripped) {
      const paths = strippedPaths(wire, normalized, '');
      if (paths.length > 0) onStripped(paths);
    }
    return { ok: true, data: normalized };
  }
  return {
    ok: false,
    message: `Handler output does not match the contract: ${formatZodError(parsed.error)}`,
    error: parsed.error,
  };
}

/**
 * Enforce the presence or absence of a contract output before a transport
 * presents it. `null` is JSON data when a schema accepts it; `undefined` never
 * is. Without a schema, nullish returns mean "no result" and any other value is
 * an undeclared response.
 */
export function validateDeclaredOutput(
  schema: ZodType | undefined,
  data: unknown,
  onStripped?: (paths: string[]) => void,
): { ok: true; data: unknown } | { ok: false; message: string; error?: z.ZodError } {
  if (!schema) {
    if (data === undefined || data === null) return { ok: true, data };
    return {
      ok: false,
      message: 'Handler returned data but the contract declares no output',
    };
  }
  if (data === undefined) {
    return {
      ok: false,
      message: 'Handler returned undefined but the contract declares an output',
    };
  }
  return validateHandlerOutput(schema, data, onStripped);
}
