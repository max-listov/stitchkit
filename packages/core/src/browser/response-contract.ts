/**
 * Tolerant client-side response validation and structured contract-mismatch errors.
 *
 * The server remains a strict producer (`validateHandlerOutput` / `checkContractStreamItem`
 * parse against the author's original schemas unchanged). A client reading an answer from
 * another deployment strips unknown object keys recursively — including inside arrays,
 * tuples, records, unions, discriminated unions, intersections, wrappers, pipes, `z.lazy`
 * trees, and getter-recursive Zod v4 objects — while still enforcing every declared field,
 * type, enum, `.refine()`, `.loose()`, and `.catchall()` rule.
 *
 * Any remaining schema failure (or body-presence mismatch on a 2xx response) becomes a
 * typed `ApiError('RESPONSE_CONTRACT_MISMATCH', { status: 0, retryable: false, ... })`
 * carrying the operation name, `responseReceived: true`, and bounded Zod issues instead of
 * an untyped `ZodError`, `UNKNOWN_ERROR`, or `INTERNAL_SERVER_ERROR`. → ADR 0356.
 */

import { type ZodType, z } from 'zod';
import type { EndpointDef } from '../contract/define';
import { forgivingSchema } from '../internal/forgiving-schema';
import { transportResult } from '../internal/typed';
import { formatZodError, zodIssues } from '../internal/zod-issues';
import {
  MISSING_OUTPUT_BODY_MESSAGE,
  responseContractMismatch,
  VOID_RESPONSE_DATA_MESSAGE,
} from './response-mismatch';

/** Validate a decoded 2xx response against the endpoint's output contract with unknown-key stripping. */
export function parseClientResponse(
  endpoint: EndpointDef,
  value: unknown,
  operation: string,
  traceId?: string,
): unknown {
  const schema = endpoint.output;
  if (!schema) {
    if (value === undefined || value === null) return undefined;
    throw responseContractMismatch(
      operation,
      [{ path: '', code: 'invalid_type', message: VOID_RESPONSE_DATA_MESSAGE }],
      {
        message: `Response for ${operation} did not match its contract: ${VOID_RESPONSE_DATA_MESSAGE}`,
        traceId,
      },
    );
  }
  if (value === undefined) {
    throw responseContractMismatch(
      operation,
      [{ path: '', code: 'invalid_type', message: MISSING_OUTPUT_BODY_MESSAGE }],
      {
        message: `Response for ${operation} did not match its contract: ${MISSING_OUTPUT_BODY_MESSAGE}`,
        traceId,
      },
    );
  }
  const parsed = z.safeParse(forgivingSchema(schema), value);
  if (!parsed.success) {
    throw responseContractMismatch(operation, zodIssues(parsed.error), {
      message: `Response for ${operation} did not match its contract: ${formatZodError(parsed.error)}`,
      traceId,
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/** Validate one received stream item against `itemSchema` with unknown-key stripping. */
export function parseClientStreamItem<T>(
  itemSchema: ZodType<T>,
  candidate: unknown,
  operation: string | undefined,
  traceId?: string,
): T {
  const parsed = z.safeParse(forgivingSchema(itemSchema), candidate);
  if (!parsed.success) {
    const label = operation !== undefined ? ` for ${operation}` : '';
    throw responseContractMismatch(operation, zodIssues(parsed.error), {
      message: `Stream item${label} did not match its contract: ${formatZodError(parsed.error)}`,
      traceId,
      cause: parsed.error,
    });
  }
  return transportResult<T>(parsed.data);
}
