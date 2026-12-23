/** Keep transport errors usable without loading contract schema validation. */
import { isRecord } from '../internal/typed';
import type { ZodIssueSummary } from '../internal/zod-issues';
import { ApiError } from './api-error';

/** Maximum structured issues attached to one `RESPONSE_CONTRACT_MISMATCH` error. */
const MAX_RESPONSE_ISSUES = 20;

export const VOID_RESPONSE_DATA_MESSAGE =
  'Server returned data for an endpoint with no output contract';
export const MISSING_OUTPUT_BODY_MESSAGE =
  'Server returned no body for an endpoint with an output contract';

/** Build the canonical non-retryable client-side `RESPONSE_CONTRACT_MISMATCH` error. */
export function responseContractMismatch(
  operation: string | undefined,
  issues: readonly ZodIssueSummary[],
  options: { message?: string; traceId?: string; cause?: unknown } = {},
): ApiError {
  const capped = issues.slice(0, MAX_RESPONSE_ISSUES);
  const message =
    options.message ??
    (operation !== undefined
      ? `Response for ${operation} did not match its contract`
      : 'Response did not match its contract');
  return new ApiError('RESPONSE_CONTRACT_MISMATCH', {
    status: 0,
    message,
    details: {
      message,
      ...(operation !== undefined && { operation }),
      responseReceived: true,
      issues: capped,
    },
    retryable: false,
    ...(options.traceId !== undefined && { traceId: options.traceId }),
    ...('cause' in options && options.cause !== undefined
      ? { cause: options.cause }
      : {}),
  });
}

function readMismatchIssues(raw: unknown): ZodIssueSummary[] {
  if (!Array.isArray(raw)) return [];
  const issues: ZodIssueSummary[] = [];
  for (const entry of raw) {
    if (
      isRecord(entry) &&
      typeof entry.path === 'string' &&
      typeof entry.code === 'string' &&
      typeof entry.message === 'string'
    ) {
      issues.push({ path: entry.path, code: entry.code, message: entry.message });
    }
  }
  return issues;
}

/**
 * Attach `operation` to a local `RESPONSE_CONTRACT_MISMATCH` raised before the
 * operation name was known (e.g. a void response carrying body bytes in `http-fetch`),
 * without touching remote `502` errors forwarded from a downstream proxy.
 */
export function attachResponseMismatchOperation(
  error: unknown,
  operation: string,
): unknown {
  if (
    !ApiError.is(error) ||
    error.code !== 'RESPONSE_CONTRACT_MISMATCH' ||
    error.status !== 0
  ) {
    return error;
  }
  const details = isRecord(error.details) ? error.details : undefined;
  if (details !== undefined && typeof details.operation === 'string') return error;
  const issues = readMismatchIssues(details?.issues);
  const reason =
    details !== undefined && typeof details.message === 'string'
      ? details.message
      : error.message;
  return responseContractMismatch(operation, issues, {
    message: `Response for ${operation} did not match its contract: ${reason}`,
    traceId: error.traceId,
    cause: error.cause ?? error,
  });
}
