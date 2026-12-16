/**
 * A framework for the `onError` hook — the project supplies a code map and an
 * envelope shape, `createErrorHook` does the normalisation.
 *
 * Every project writes the same `onError`: turn a thrown value into one wire
 * shape, mapping stitchkit's own error codes to the app's public codes. The map
 * is partial — list the codes you have an opinion about, and an unlisted one
 * travels as itself unless `unmappedCode` supplies one declarative fallback.
 * Codes the project throws on its own always pass through unchanged. A
 * project whose envelope is a published contract adds `satisfies
 * Record<StitchErrorCode, …>` to its own map and buys the stricter deal: a code
 * added by a later release then breaks the build instead of reaching the wire
 * in stitchkit's spelling. The envelope stays app-owned via `render`, so the
 * core prescribes no domain shape (ADR 0002).
 *
 * The thrown value is classified through the framework's own `normalizeError`
 * first, so invalid contract input is an honest `VALIDATION_ERROR` 400 — not a
 * 500 — exactly as the framework default would render it, and a `ZodError` from
 * handler code is a generic 500.
 *
 * ```ts
 * const onError = createErrorHook({
 *   codeMap: {
 *     BAD_REQUEST: 'bad_request', VALIDATION_ERROR: 'bad_request',
 *     UNAUTHORIZED: 'unauthenticated', FORBIDDEN: 'forbidden',
 *     NOT_FOUND: 'not_found', METHOD_NOT_ALLOWED: 'not_found',
 *     UNKNOWN_OPERATION: 'not_found',
 *     CONFLICT: 'conflict', RATE_LIMITED: 'rate_limited',
 *     INTERNAL_SERVER_ERROR: 'internal',
 *   },
 *   render: (info, ctx) => ({
 *     ok: false,
 *     error: { code: info.code, message: info.message },
 *     traceId: ctx.traceId,
 *   }),
 * });
 * createServer({ services, hooks: { onError } });
 * ```
 */

import {
  assertErrorCodeMapping,
  type ErrorCodeMapping,
  resolveWireError,
} from '../contract/error-mapping';
import { normalizeError } from '../contract/normalize';
import type { RuntimeContext } from '../contract/runtime-context';
import type { LifecycleHooks, MethodDef } from './types';

export type { ErrorCodeMapping };

/** The normalised error handed to `render` — code already remapped. */
export interface ResolvedError {
  /** Wire code — the app code from `codeMap` for a stitch error, else the thrown code. */
  code: string;
  /** HTTP status. */
  status: number;
  /** Safe message — the `AppError` message, or a generic string for any other throw. */
  message: string;
  /** Structured details, when the thrown `AppError` carried them. */
  details?: Record<string, unknown>;
  /** Recovery hint, when the thrown `AppError` carried one. */
  hint?: string;
}

/** Config for `createErrorHook`. */
export interface ErrorHookBase {
  /** Build the response body from the resolved error. */
  render: (
    info: ResolvedError,
    ctx: RuntimeContext,
    endpoint?: MethodDef,
  ) => unknown | Promise<unknown>;
  /**
   * Observe the raw thrown value before rendering. With an observer the hook
   * writes nothing to `console.error`: the observer is where an unexpected
   * error's cause is logged. Without one, it is written there as the
   * framework default does.
   */
  onError?: (
    error: unknown,
    info: ResolvedError,
    ctx: RuntimeContext,
    endpoint?: MethodDef,
  ) => unknown | Promise<unknown>;
}

/** Configuration options for `createErrorHook`. */
export type ErrorHookConfig<TWireCode extends string = string> = ErrorHookBase &
  ErrorCodeMapping<TWireCode>;

/** Build an `onError` hook from a code map + envelope renderer. */
export function createErrorHook<TWireCode extends string = string>(
  config: ErrorHookConfig<TWireCode>,
): NonNullable<LifecycleHooks['onError']> {
  // The type already makes these exclusive; the runtime says so for a caller
  // outside the type system, instead of silently preferring one map.
  assertErrorCodeMapping('createErrorHook', config);
  return async (ctx, error, endpoint) => {
    // Normalise first — the same classification the framework default uses:
    // an `AppError` (invalid contract input is one, `VALIDATION_ERROR` 400)
    // keeps its code / status / details, anything else — a `ZodError` thrown
    // by handler code included — becomes a generic 500 with no message leak.
    // An observer receives the raw throw and owns where its cause is written
    // (a JSON logger, with redaction); a second, unredacted copy on stderr
    // would skip both. Without one, the cause goes to stderr as the framework
    // default writes it, so it is never lost.
    const appErr = normalizeError(error, { logUnexpected: config.onError === undefined });
    const resolved = resolveWireError(appErr, config);
    const info: ResolvedError = {
      code: resolved.code,
      status: resolved.status,
      message: resolved.message,
      details: resolved.details,
      hint: resolved.hint,
    };
    await config.onError?.(error, info, ctx, endpoint);
    const body = await config.render(info, ctx, endpoint);
    return new Response(JSON.stringify(body), {
      status: info.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}
