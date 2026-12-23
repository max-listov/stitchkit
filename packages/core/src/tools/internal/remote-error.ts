import type { ApiError } from '../../browser/api-error';
import { AppError, STITCH_ERROR_STATUS } from '../../contract/errors';
import { isRecord } from '../../internal/typed';

/**
 * The `AppError` a remote failure becomes, in one rule: the status decides
 * retryability unless the error declares it. The origin's own envelope keeps its
 * code, status, details and hint. A failure without an envelope — an HTML 503
 * page, a rate-limiting proxy, a refused connection — is projected to a fixed
 * message and no details, because its body and message can carry upstream
 * content, URLs or credentials; it keeps the upstream status, or answers
 * `CONNECTION_REQUEST_FAILED` when no response arrived. The original `ApiError`
 * stays on `cause` on both branches for downstream transport classifiers and
 * in-process observers.
 */
export function projectRemoteError(err: ApiError): AppError {
  if (err.code === 'HTTP_ERROR' || err.code === 'UNKNOWN_ERROR') {
    const answered = err.status > 0;
    const projected = new AppError(
      answered ? 'HTTP_ERROR' : 'CONNECTION_REQUEST_FAILED',
      {
        message: answered
          ? 'Remote service answered with an error'
          : 'Remote request failed',
        status: answered ? err.status : STITCH_ERROR_STATUS.CONNECTION_REQUEST_FAILED,
        traceId: err.traceId,
      },
    );
    projected.cause = err;
    return projected;
  }
  const cancelled = err.status === 0 && err.code === 'REQUEST_ABORTED';
  const timedOut = err.status === 0 && err.code === 'REQUEST_TIMEOUT';
  const projected = new AppError(err.code, {
    message: err.message,
    status: cancelled ? 499 : timedOut ? 408 : err.status > 0 ? err.status : undefined,
    details: isRecord(err.details) ? err.details : undefined,
    hint: err.hint,
    traceId: err.traceId,
    retryable: err.retryable,
  });
  projected.cause = err;
  return projected;
}
