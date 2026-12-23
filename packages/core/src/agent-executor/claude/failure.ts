import type { ExecutorErrorKind } from '../vocabulary';
import type { ClaudeRecord } from './protocol';

const MAX_ERROR_PARTS = 64;
const MAX_INSPECTED_ERROR_ITEMS = 1_024;
export const MAX_ERROR_MESSAGE_CHARS = 16_384;
const MAX_ERROR_CODE_CHARS = 128;
const MAX_SCANNED_ERROR_CHARS = 65_536;
const MAX_CODE_SCAN_CHARS = 512;
const MAX_STATUS_STRING_CHARS = 64;

const HTTP_STATUS_STRING_RE = /^[1-5]\d{2}$/;

const AUTH_ASSISTANT_ERRORS: ReadonlySet<string> = new Set([
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'cloud_credential_error',
]);

/** Error metadata retained from a top-level synthetic Claude `assistant` error frame. */
export interface ClaudeAssistantErrorFallback {
  readonly error?: string;
  readonly apiErrorStatus?: number;
  readonly message?: string;
}

interface ScanBudget {
  remaining: number;
}

function isWhitespaceChar(value: string, index: number): boolean {
  const code = value.charCodeAt(index);
  if (code <= 0x20) {
    return (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0b ||
      code === 0x0c
    );
  }
  if (code < 0x80) return false;
  return /\s/.test(value.charAt(index));
}

function boundedTrimmedText(
  value: unknown,
  maxChars: number = MAX_ERROR_MESSAGE_CHARS,
  scanBudget?: ScanBudget,
): string | undefined {
  if (typeof value !== 'string' || maxChars <= 0) return undefined;
  const maxScan =
    scanBudget !== undefined ? scanBudget.remaining : MAX_SCANNED_ERROR_CHARS;
  if (maxScan <= 0) return undefined;
  const leadingLimit = Math.min(value.length, maxScan);
  let start = 0;
  while (start < leadingLimit && isWhitespaceChar(value, start)) {
    start += 1;
  }
  if (scanBudget !== undefined) {
    scanBudget.remaining -= start;
  }
  if (start >= value.length || start >= leadingLimit) return undefined;
  const sliceLen = Math.min(maxChars, value.length - start);
  if (scanBudget !== undefined) {
    scanBudget.remaining = Math.max(0, scanBudget.remaining - sliceLen);
  }
  const sliced = value.slice(start, start + sliceLen).trimEnd();
  return sliced.length > 0 ? sliced : undefined;
}

function boundedTrimmedCode(value: unknown): string | undefined {
  return boundedTrimmedText(value, MAX_ERROR_CODE_CHARS, {
    remaining: MAX_CODE_SCAN_CHARS,
  });
}

/** Parse a 3-digit HTTP status (`100..599`) without treating `""`, `null`, or `0` as a status. */
export function parseHttpStatus(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_STATUS_STRING_CHARS) return undefined;
    const trimmed = value.trim();
    if (!HTTP_STATUS_STRING_RE.test(trimmed)) return undefined;
    return Number(trimmed);
  }
  return undefined;
}

/** Whether a parsed `assistant` record is a synthetic API error frame (`isApiErrorMessage` or `error`). */
export function isSyntheticAssistantError(
  record: Extract<ClaudeRecord, { type: 'assistant' }>,
): boolean {
  return (
    record.isApiErrorMessage === true || boundedTrimmedCode(record.error) !== undefined
  );
}

function extractAssistantText(
  content: Extract<ClaudeRecord, { type: 'assistant' }>['message']['content'],
): string | undefined {
  if (typeof content === 'string') return boundedTrimmedText(content);
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  let charBudget = MAX_ERROR_MESSAGE_CHARS;
  const scanBudget: ScanBudget = { remaining: MAX_SCANNED_ERROR_CHARS };
  const limit = Math.min(content.length, MAX_INSPECTED_ERROR_ITEMS);
  for (
    let index = 0;
    index < limit &&
    parts.length < MAX_ERROR_PARTS &&
    charBudget > 0 &&
    scanBudget.remaining > 0;
    index += 1
  ) {
    const block = content[index];
    if (block === undefined || block.type !== 'text' || !('text' in block)) continue;
    const sepLen = parts.length > 0 ? 1 : 0;
    if (charBudget <= sepLen) break;
    const text = boundedTrimmedText(block.text, charBudget - sepLen, scanBudget);
    if (text === undefined) continue;
    parts.push(text);
    charBudget -= sepLen + text.length;
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/** Extract bounded fallback metadata from a synthetic top-level `assistant` error frame. */
export function extractAssistantErrorFallback(
  record: Extract<ClaudeRecord, { type: 'assistant' }>,
): ClaudeAssistantErrorFallback | undefined {
  const error = boundedTrimmedCode(record.error);
  const apiErrorStatus =
    parseHttpStatus(record.api_error_status) ?? parseHttpStatus(record.apiErrorStatus);
  const message = extractAssistantText(record.message.content);
  if (error === undefined && apiErrorStatus === undefined && message === undefined) {
    return undefined;
  }
  return {
    ...(error !== undefined && { error }),
    ...(apiErrorStatus !== undefined && { apiErrorStatus }),
    ...(message !== undefined && { message }),
  };
}

/** Extract a bounded `; `-joined message from `SDKResultError.errors` without failing on drift. */
export function extractResultErrorsMessage(rawErrors: unknown): string | undefined {
  if (!Array.isArray(rawErrors)) return undefined;
  const parts: string[] = [];
  let charBudget = MAX_ERROR_MESSAGE_CHARS;
  const scanBudget: ScanBudget = { remaining: MAX_SCANNED_ERROR_CHARS };
  const limit = Math.min(rawErrors.length, MAX_INSPECTED_ERROR_ITEMS);
  for (
    let index = 0;
    index < limit &&
    parts.length < MAX_ERROR_PARTS &&
    charBudget > 0 &&
    scanBudget.remaining > 0;
    index += 1
  ) {
    const sepLen = parts.length > 0 ? 2 : 0;
    if (charBudget <= sepLen) break;
    const entry = boundedTrimmedText(rawErrors[index], charBudget - sepLen, scanBudget);
    if (entry === undefined) continue;
    parts.push(entry);
    charBudget -= sepLen + entry.length;
  }
  return parts.length > 0 ? parts.join('; ') : undefined;
}

function failureKindFromStatus(
  status: number | undefined,
): Extract<ExecutorErrorKind, 'authRequired' | 'rateLimited'> | undefined {
  if (status === 401 || status === 403) return 'authRequired';
  if (status === 429) return 'rateLimited';
  return undefined;
}

function failureKindFromAssistantError(
  error: string | undefined,
): Extract<ExecutorErrorKind, 'authRequired' | 'rateLimited'> | undefined {
  if (error === undefined) return undefined;
  if (error === 'rate_limit') return 'rateLimited';
  if (AUTH_ASSISTANT_ERRORS.has(error)) return 'authRequired';
  return undefined;
}

/**
 * Resolve the failure `ExecutorErrorKind` from `result` status and synthetic `assistant` fallback.
 *
 * Precedence:
 * 1. `result` status `401 | 403` → `authRequired`; `429` → `rateLimited`.
 * 2. Another explicit `result` status never falls back to `assistant.apiErrorStatus`; non-`4xx`
 *    (`1xx..3xx`, `5xx`) or a conflicting status returns `restartRecommended`, while a
 *    matching/unpaired `4xx` (such as `400` on `account_on_hold` or `oauth_org_not_allowed`)
 *    still consults `assistant.error`.
 * 3. Absent `result` status applies the same status rule to `assistant.apiErrorStatus` (`401|403`
 *    → `authRequired`, `429` → `rateLimited`, non-`4xx` → `restartRecommended`, other `4xx` or
 *    absent → `assistant.error`), then falls back to `restartRecommended`.
 */
export function resolveClaudeFailureKind(
  resultStatus: number | undefined,
  assistantError: ClaudeAssistantErrorFallback | undefined,
): ExecutorErrorKind {
  if (resultStatus !== undefined) {
    const direct = failureKindFromStatus(resultStatus);
    if (direct !== undefined) return direct;
    if (
      resultStatus < 400 ||
      resultStatus >= 500 ||
      (assistantError?.apiErrorStatus !== undefined &&
        assistantError.apiErrorStatus !== resultStatus)
    ) {
      return 'restartRecommended';
    }
    return failureKindFromAssistantError(assistantError?.error) ?? 'restartRecommended';
  }
  const assistantStatus = assistantError?.apiErrorStatus;
  if (assistantStatus !== undefined) {
    const direct = failureKindFromStatus(assistantStatus);
    if (direct !== undefined) return direct;
    if (assistantStatus < 400 || assistantStatus >= 500) {
      return 'restartRecommended';
    }
  }
  return failureKindFromAssistantError(assistantError?.error) ?? 'restartRecommended';
}

/** Resolve the bounded failure message: `result.result` → `result.errors` → synthetic `assistant` → default. */
export function resolveClaudeFailureMessage(
  record: Extract<ClaudeRecord, { type: 'result' }>,
  assistantError: ClaudeAssistantErrorFallback | undefined,
): string {
  return (
    boundedTrimmedText(record.result) ??
    extractResultErrorsMessage(record.errors) ??
    assistantError?.message ??
    `Claude ended the turn with ${record.subtype}`
  );
}
