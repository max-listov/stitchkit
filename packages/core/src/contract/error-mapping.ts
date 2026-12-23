/**
 * Shared error-code mapping contract used across every StitchKit transport —
 * HTTP (`createErrorHook`), MCP, agent tools (`mountAgentTools`, `mountAgent`,
 * `createToolInvoker`), CLI (`createCli`, `createCliInvoker`) and `createToolkit`.
 *
 * Applications declare their public error vocabulary once (`defineErrors` or a
 * partial `codeMap` + optional `unmappedCode`) and optional public message
 * redaction (`redact`), then reuse that same mapping on every surface.
 *
 * Project-owned codes (not in `STITCH_ERROR_STATUS`) always pass through
 * unchanged; `codeMap` and `unmappedCode` only translate StitchKit's own
 * framework codes (`StitchErrorCode`). → ADR 0105.
 */
import { isRecord } from '../internal/typed';
import { type AppError, isStitchErrorCode, type StitchErrorCode } from './errors';

/** Mapping strategy translating framework error codes to public wire error codes. */
export type ErrorCodeMapping<TWireCode extends string = string> =
  | {
      /** A vocabulary returned by `defineErrors`; its generated map is canonical. */
      readonly vocabulary: {
        readonly codeMap: Partial<Record<StitchErrorCode, TWireCode>>;
      };
      readonly codeMap?: never;
      readonly unmappedCode?: never;
      /**
       * Replace the public wire message and strip `details`/`hint` for specific
       * wire codes (for example `{ internal_error: 'Internal server error' }`)
       * without hiding the raw error from server-side hooks or audit logs.
       */
      readonly redact?: Partial<Record<TWireCode, string>>;
    }
  | {
      readonly vocabulary?: never;
      /**
       * Remap stitchkit's own error codes to your public wire codes.
       *
       * **Partial on purpose.** The framework grows `StitchErrorCode` in ordinary
       * releases, so an exhaustive map would break every consumer on an additive
       * release; an unlisted code falls through to `unmappedCode` or passes
       * through unchanged. → ADR 0105.
       *
       * Codes you threw yourself (not stitchkit's) pass through as-is.
       */
      readonly codeMap?: Partial<Record<StitchErrorCode, TWireCode>>;
      /**
       * Wire code for every unmapped stitchkit code, or a resolver for grouping
       * them. Explicit `codeMap` entries win. Project-owned codes never use this
       * fallback and continue to pass through unchanged.
       */
      readonly unmappedCode?: TWireCode | ((code: StitchErrorCode) => TWireCode);
      /**
       * Replace the public wire message and strip `details`/`hint` for specific
       * wire codes (for example `{ internal_error: 'Internal server error' }`)
       * without hiding the raw error from server-side hooks or audit logs.
       */
      readonly redact?: Partial<Record<TWireCode, string>>;
    };

/** Wire-facing projection of an `AppError` after applying an {@link ErrorCodeMapping}. */
export interface ResolvedWireError {
  readonly code: string;
  readonly status: number;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly hint?: string;
  readonly redacted: boolean;
}

export function assertErrorCodeMapping(
  caller: string,
  mapping: ErrorCodeMapping | undefined,
): void {
  if (mapping === undefined) return;
  if (!isRecord(mapping)) {
    throw new TypeError(`[stitchkit] ${caller}: \`errors\` must be an object`);
  }
  const hasVocabulary = mapping.vocabulary !== undefined;
  if (
    hasVocabulary &&
    (mapping.codeMap !== undefined || mapping.unmappedCode !== undefined)
  ) {
    throw new Error(
      `[stitchkit] ${caller}: \`vocabulary\` carries the wire map — it cannot be combined with \`codeMap\` or \`unmappedCode\``,
    );
  }
  if (
    hasVocabulary &&
    (!isRecord(mapping.vocabulary) || !isRecord(mapping.vocabulary.codeMap))
  ) {
    throw new TypeError(
      `[stitchkit] ${caller}: \`vocabulary\` must be an object with a \`codeMap\` record`,
    );
  }
  if (mapping.codeMap !== undefined && !isRecord(mapping.codeMap)) {
    throw new TypeError(`[stitchkit] ${caller}: \`codeMap\` must be an object`);
  }
  const configuredMap = hasVocabulary ? mapping.vocabulary.codeMap : mapping.codeMap;
  if (configuredMap !== undefined) {
    const mapLabel = hasVocabulary ? 'vocabulary.codeMap' : 'codeMap';
    for (const [key, value] of Object.entries(configuredMap)) {
      if (
        value !== undefined &&
        (typeof value !== 'string' || value.trim().length === 0)
      ) {
        throw new TypeError(
          `[stitchkit] ${caller}: \`${mapLabel}["${key}"]\` must be a non-empty string`,
        );
      }
    }
  }
  if (
    mapping.unmappedCode !== undefined &&
    typeof mapping.unmappedCode !== 'string' &&
    typeof mapping.unmappedCode !== 'function'
  ) {
    throw new TypeError(
      `[stitchkit] ${caller}: \`unmappedCode\` must be a string or a function`,
    );
  }
  if (
    typeof mapping.unmappedCode === 'string' &&
    mapping.unmappedCode.trim().length === 0
  ) {
    throw new TypeError(
      `[stitchkit] ${caller}: \`unmappedCode\` must be a non-empty string`,
    );
  }
  if (mapping.redact !== undefined) {
    if (!isRecord(mapping.redact)) {
      throw new TypeError(`[stitchkit] ${caller}: \`redact\` must be an object`);
    }
    for (const [key, value] of Object.entries(mapping.redact)) {
      if (value !== undefined && typeof value !== 'string') {
        throw new TypeError(
          `[stitchkit] ${caller}: \`redact["${key}"]\` must be a string`,
        );
      }
    }
  }
}

/** Resolve one canonical error code through an optional {@link ErrorCodeMapping}. */
export function resolveWireErrorCode(
  canonicalCode: string,
  mapping: ErrorCodeMapping | undefined,
): string {
  if (mapping === undefined) return canonicalCode;
  const stitchCode = isStitchErrorCode(canonicalCode) ? canonicalCode : undefined;
  const configuredMap = mapping.vocabulary?.codeMap ?? mapping.codeMap;
  const mapped =
    stitchCode !== undefined &&
    configuredMap !== undefined &&
    Object.hasOwn(configuredMap, stitchCode)
      ? configuredMap[stitchCode]
      : undefined;
  const fallback =
    mapped === undefined && stitchCode !== undefined
      ? typeof mapping.unmappedCode === 'function'
        ? mapping.unmappedCode(stitchCode)
        : mapping.unmappedCode
      : undefined;
  return mapped ?? fallback ?? canonicalCode;
}

/**
 * Translate a normalised `AppError` into its wire representation, applying
 * code remapping and optional wire-code message/details redaction.
 */
export function resolveWireError(
  appErr: AppError,
  mapping: ErrorCodeMapping | undefined,
): ResolvedWireError {
  const code = resolveWireErrorCode(appErr.code, mapping);
  const redactedMessage =
    mapping?.redact !== undefined && Object.hasOwn(mapping.redact, code)
      ? mapping.redact[code]
      : undefined;
  if (redactedMessage !== undefined) {
    return {
      code,
      status: appErr.status,
      message: redactedMessage,
      details: undefined,
      hint: undefined,
      redacted: true,
    };
  }
  return {
    code,
    status: appErr.status,
    message: appErr.message,
    details: appErr.details,
    hint: appErr.hint,
    redacted: false,
  };
}

const canonicalErrorCodes = new WeakMap<object, string>();
const canonicalErrors = new WeakMap<object, AppError>();

/** Record the pre-mapping canonical error code beside a remapped wire failure object. */
export function rememberCanonicalErrorCode(target: object, canonicalCode: string): void {
  canonicalErrorCodes.set(target, canonicalCode);
}

/**
 * Record the pre-mapping canonical `AppError` (and its code) beside a remapped
 * wire failure object so server-side audit logs retain the raw message/details
 * even when `redact` replaces the wire message.
 */
export function rememberCanonicalError(target: object, canonical: AppError): void {
  canonicalErrors.set(target, canonical);
  canonicalErrorCodes.set(target, canonical.code);
}

/** Read the pre-mapping canonical `AppError` recorded for `target`, if any. */
export function canonicalErrorFor(target: object): AppError | undefined {
  return canonicalErrors.get(target);
}

/** Read the pre-mapping canonical error code recorded for `target`, or `fallback` when unmapped. */
export function canonicalErrorCodeFor(target: object, fallback: string): string {
  return canonicalErrorCodes.get(target) ?? fallback;
}
