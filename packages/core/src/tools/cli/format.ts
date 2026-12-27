/**
 * Render a `ToolResult` for the CLI surface and map it to a process exit code.
 *
 * Output is JSON — the CLI's audience is agents (Skills via Bash), scripts and
 * `| jq`, for which structured JSON is the right shape, not a hand-formatted
 * table. The default is pretty-printed (indented, the same shape an MCP tool
 * returns); `--json` switches success and error records to one compact line.
 *
 * stdout is reserved for that result; an error goes to stderr as the same
 * model-facing `{ error, retryable, details, _hint }` object the MCP / agent transports
 * return (`formatToolError`), so a script can keep `2>/dev/null` clean while
 * still parsing a success.
 */

import type { ErrorCodeMapping } from '../../contract/error-mapping';
import type { ErrorHintFn } from '../execute-hooks';
import {
  applyToolErrorMapping,
  canonicalToolErrorCode,
  type ToolFailure,
  type ToolResult,
} from '../execute-result';
import { stringifyJsonSafe } from '../internal/json-projection';
import { formatToolError } from '../mount';

/** Map a `ToolResult.code` to a process exit code. */
export type ExitCodeMap = Record<string, number>;

/**
 * Conventional exit codes — `0` success, distinct non-zero per error class so a
 * script can branch on `$?`. Merged under any `CliConfig.exitCodes` override.
 */
export const DEFAULT_EXIT_CODES: ExitCodeMap = {
  VALIDATION_ERROR: 1,
  BAD_REQUEST: 1,
  UNAUTHORIZED: 2,
  FORBIDDEN: 3,
  NOT_FOUND: 4,
  // A remote surface that has no such operation: the same class to a script as a missing object.
  UNKNOWN_OPERATION: 4,
  CONFLICT: 5,
  RATE_LIMITED: 6,
  TIMEOUT: 7,
  REQUEST_ABORTED: 130,
  REQUEST_TIMEOUT: 7,
  CONNECTION_TIMEOUT: 7,
  STREAM_LIFETIME_EXCEEDED: 7,
  CONNECTION_RESPONSE_TOO_LARGE: 1,
  CONNECTION_REQUEST_FAILED: 1,
  RESPONSE_CONTRACT_MISMATCH: 1,
  UPSTREAM_TOOL_ERROR: 1,
  MCP_STRUCTURED_CONTENT_MISSING: 1,
  WAIT_FAILED: 1,
  CLI_COMMAND_UNAVAILABLE: 1,
  CLI_PRESENTATION_FAILED: 8,
  // Local unix-socket transport outcomes — distinct codes so scripts can tell
  // "never reached the application" apart from "sent, outcome unknown" and
  // from a response failure (exit 1).
  UNIX_CONNECT_FAILED: 9,
  UNIX_TARGET_REFUSED: 9,
  UNIX_CLIENT_CLOSED: 9,
  UNIX_CONNECTION_LIMIT: 9,
  UNIX_REQUEST_TOO_LARGE: 9,
  UNIX_DELIVERY_UNCERTAIN: 10,
  UNIX_HEADERS_TIMEOUT: 10,
  INTERNAL_SERVER_ERROR: 1,
};

export interface CliWriters {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface EmitOptions {
  /** Compact single-line success/error JSON; otherwise pretty-printed. */
  json: boolean;
  toolName: string;
  errorHint?: ErrorHintFn;
  exitCodes?: ExitCodeMap;
  errors?: ErrorCodeMapping;
}

/** The emit options every result path shares; only `json` and the tool name vary. */
export function emitOptionsFor(
  { errorHint, exitCodes, errors }: Omit<EmitOptions, 'json' | 'toolName'>,
  json: boolean,
  toolName: string,
): EmitOptions {
  return { json, toolName, errorHint, exitCodes, errors };
}

/**
 * The exit code a result earns, without writing anything.
 *
 * Extracted so a caller that runs an operation in process — a stdin loop, a
 * resumable batch — gets the SAME code the printed path gives, from the same
 * table, rather than re-deriving one from the error code and drifting. It was
 * computed inside `emitResult`, which meant the only way to learn it was to
 * print.
 */
export function cliExitCode(result: ToolResult, exitCodes?: ExitCodeMap): number {
  if (result.ok) return 0;
  // Precedence: explicit override on wire code → explicit override on canonical
  // framework code → framework default on wire code → framework default on
  // canonical code → 1. Using `hasOwn` throughout ensures arbitrary remote codes
  // (`constructor`, `toString`) can never read off `Object.prototype`.
  const canonical = canonicalToolErrorCode(result);
  if (exitCodes !== undefined && Object.hasOwn(exitCodes, result.code)) {
    return exitCodes[result.code] ?? 1;
  }
  if (
    exitCodes !== undefined &&
    canonical !== result.code &&
    Object.hasOwn(exitCodes, canonical)
  ) {
    return exitCodes[canonical] ?? 1;
  }
  if (Object.hasOwn(DEFAULT_EXIT_CODES, result.code)) {
    return DEFAULT_EXIT_CODES[result.code] ?? 1;
  }
  if (canonical !== result.code && Object.hasOwn(DEFAULT_EXIT_CODES, canonical)) {
    return DEFAULT_EXIT_CODES[canonical] ?? 1;
  }
  return 1;
}

export function emitResult(
  result: ToolResult,
  writers: CliWriters,
  opts: EmitOptions,
): number {
  if (result.ok) {
    // A no-payload success (`data === undefined`) prints nothing — explicit,
    // rather than relying on `JSON.stringify(undefined)` being a falsy value.
    if (result.data === undefined) return 0;
    const text = stringifyJsonSafe(result.data, opts.json ? undefined : 2);
    writers.stdout(`${text}\n`);
    return 0;
  }
  const mapped = applyToolErrorMapping(result, opts.errors);
  const error = formatToolError(mapped, opts.toolName, opts.errorHint);
  const text = opts.json ? JSON.stringify(error) : JSON.stringify(error, null, 2);
  writers.stderr(`${text}\n`);
  return cliExitCode(mapped, opts.exitCodes);
}

function presentationFailureHint(repeatable: boolean, printed: boolean): string {
  if (repeatable) {
    return 'The result was not printed: this command only reads. Repeat it with a corrected view.';
  }
  return printed
    ? 'The complete, unformatted result is on stdout. Do not repeat the command to recover its result.'
    : 'The command returned no result. Do not repeat it.';
}

/**
 * A presentation failure cannot erase a successfully completed operation.
 *
 * A command with an effect prints its complete result, because a second call
 * would repeat the effect instead of recovering the answer. A command that only
 * reads withholds it: the answer is one corrected call away, and an unformatted
 * payload is exactly what the caller asked not to receive.
 */
export function emitPresentationFailure(
  result: Extract<ToolResult, { ok: true }>,
  failure: ToolFailure,
  writers: CliWriters,
  opts: EmitOptions & { repeatable: boolean },
): number {
  // A success without a payload prints nothing either way.
  const printed = !opts.repeatable && result.data !== undefined;
  if (printed) emitResult(result, writers, opts);
  const mappedCause = applyToolErrorMapping(failure, opts.errors);
  return emitResult(
    {
      ok: false,
      code: 'CLI_PRESENTATION_FAILED',
      retryable: false,
      details: {
        message:
          'The command completed successfully, but its result presentation failed.',
        command: opts.toolName,
        operationSucceeded: true,
        resultOnStdout: printed,
        cause: formatToolError(mappedCause),
      },
      hint: presentationFailureHint(opts.repeatable, printed),
    },
    writers,
    // A domain error hint may suggest retrying the operation; no operation failed here.
    {
      json: opts.json,
      toolName: opts.toolName,
      exitCodes: opts.exitCodes,
      errors: opts.errors,
    },
  );
}
