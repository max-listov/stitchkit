/**
 * What a tool call answers — success with data, or a canonical failure — and
 * the one place a thrown value becomes that failure. The normalized error and
 * the raw cause ride beside a failure in-process, never inside it.
 */
import {
  canonicalErrorCodeFor,
  type ErrorCodeMapping,
  rememberCanonicalError,
  resolveWireError,
} from '../contract/error-mapping';
import {
  AppError,
  isRetryableStatus,
  isStitchErrorCode,
  STITCH_ERROR_STATUS,
} from '../contract/errors';
import { normalizeError } from '../contract/normalize';
import { isRecord } from '../internal/typed';
import { projectedToolError } from './internal/tool-error-projection';

export type ToolResult =
  | { ok: true; data: unknown }
  | {
      ok: false;
      code: string;
      details?: unknown;
      hint?: string;
      /**
       * A declared retry class, carried so it survives a process hop.
       *
       * The normalized `AppError` lives in a `WeakMap` keyed by the result
       * object, which a serialized failure crossing MCP or the CLI cannot take
       * with it — `toolErrorFromResult` rebuilds from `{code, details, hint}`
       * and resolves the status from the code. A declaration that contradicts
       * its status class would be lost exactly there, which is the failure
       * already recorded for coding-tool refusals.
       */
      retryable?: boolean;
    };

export type ToolFailure = Extract<ToolResult, { ok: false }>;

interface RetainedToolError {
  readonly normalized: AppError;
  readonly canonical: AppError;
  readonly canonicalCode: string;
  readonly cause: unknown;
  readonly mapped: boolean;
}

/**
 * The model-facing failure deliberately omits HTTP status and the raw cause.
 * In-process composition still needs the exact normalized AppError, canonical
 * framework code (before wire remapping) and raw cause, so retain them
 * out-of-band for the lifetime of the result object. A WeakMap keeps the
 * public envelope and its JSON representation unchanged.
 */
const normalizedToolErrors = new WeakMap<ToolFailure, RetainedToolError>();

/**
 * Normalise any thrown value into a failed `ToolResult` — the one place an
 * `AppError` becomes a tool error. Shared by `executeToolMethod` and both
 * transport mounts so every tool error has one shape.
 */
export function toolResultFromError(err: unknown): ToolFailure {
  const appErr = normalizeError(projectedToolError(err) ?? err, { logUnexpected: false });
  const result: ToolFailure = {
    ok: false,
    code: appErr.code,
    details: appErr.details ?? { message: appErr.message },
    ...(appErr.hint && { hint: appErr.hint }),
    // Resolved HERE, declared or derived, and carried on the failure — because
    // the only other place the status is known is the WeakMap this object
    // keys, and a failure that crosses a process boundary does not take it
    // along. Rebuilt from `{code, details, hint}` on the far side, an
    // application's `status: 429` would resolve to 500 and read as
    // unrecoverable. The failure is the one thing that crosses; the answer
    // rides on it.
    retryable: appErr.retryable ?? isRetryableStatus(appErr.status),
  };
  normalizedToolErrors.set(result, {
    normalized: appErr,
    canonical: appErr,
    canonicalCode: appErr.code,
    cause: err,
    mapped: false,
  });
  return result;
}

/**
 * Translate a failed `ToolResult` through an {@link ErrorCodeMapping}.
 *
 * Idempotent: a failure already mapped by an inner runner returns unchanged.
 * Preserves the original canonical code and raw cause out-of-band so audit
 * classification and CLI default exit codes remain truthful even when a
 * framework code is renamed or redacted on the wire.
 */
export function applyToolErrorMapping(
  result: ToolFailure,
  mapping: ErrorCodeMapping | undefined,
): ToolFailure {
  if (mapping === undefined) return result;
  const retained = normalizedToolErrors.get(result);
  if (retained?.mapped) return result;

  const canonical =
    retained?.canonical ?? retained?.normalized ?? toolErrorFromResult(result);
  const canonicalCode = retained?.canonicalCode ?? canonical.code;
  const cause = retained?.cause;
  const resolved = resolveWireError(canonical, mapping);
  const retryable =
    result.retryable ?? canonical.retryable ?? isRetryableStatus(canonical.status);

  const wireError = resolved.redacted
    ? new AppError(resolved.code, {
        message: resolved.message,
        status: resolved.status,
        ...(canonical.traceId !== undefined && { traceId: canonical.traceId }),
        retryable,
      })
    : resolved.code === canonical.code && retryable === canonical.retryable
      ? canonical
      : new AppError(resolved.code, {
          message: canonical.message,
          status: canonical.status,
          details: canonical.details,
          hint: canonical.hint,
          ...(canonical.traceId !== undefined && { traceId: canonical.traceId }),
          retryable,
        });

  const mappedResult: ToolFailure = resolved.redacted
    ? {
        ok: false,
        code: resolved.code,
        details: { message: resolved.message },
        retryable,
      }
    : {
        ...result,
        code: resolved.code,
        retryable,
      };

  normalizedToolErrors.set(mappedResult, {
    normalized: wireError,
    canonical,
    canonicalCode,
    cause,
    mapped: true,
  });
  rememberCanonicalError(mappedResult, canonical);
  return mappedResult;
}

/**
 * Canonical code behind a failed tool result prior to wire remapping — used by
 * server-side audit classification and CLI default exit codes.
 */
export function canonicalToolErrorCode(result: ToolFailure): string {
  return (
    normalizedToolErrors.get(result)?.canonicalCode ??
    canonicalErrorCodeFor(result, result.code)
  );
}

/** Recover the normalized AppError behind one canonical failed tool result. */
export function toolErrorFromResult(result: ToolFailure): AppError {
  const retained = normalizedToolErrors.get(result);
  if (retained) return retained.normalized;

  const details = isRecord(result.details) ? result.details : undefined;
  const message = typeof details?.message === 'string' ? details.message : result.code;
  const status = isStitchErrorCode(result.code) ? STITCH_ERROR_STATUS[result.code] : 500;
  return new AppError(result.code, {
    message,
    status,
    details,
    hint: result.hint,
    retryable: result.retryable,
  });
}

/**
 * Wire-facing message behind an in-process failed tool result without
 * synthesising the code as a message when a synthetic failure omitted one.
 */
export function toolErrorMessageFromResult(result: ToolFailure): string | undefined {
  const retained = normalizedToolErrors.get(result);
  if (retained) return retained.normalized.message;
  return isRecord(result.details) && typeof result.details.message === 'string'
    ? result.details.message
    : undefined;
}

/** Original in-process failure; never part of the serialized tool envelope. */
export function toolCauseFromResult(result: ToolFailure): unknown {
  return normalizedToolErrors.get(result)?.cause;
}
