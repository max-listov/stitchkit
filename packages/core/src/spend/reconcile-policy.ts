import { z } from 'zod';
import { assertTimerMs } from '../internal/deadline';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import type { SpendOutcome } from './schemas';

/** Machine-readable classification for a failed or delayed spend reconciliation lookup. */
export const SpendReconcileFailureClassificationSchema = z.enum([
  'provider-receipt-delayed',
  'receipt-unavailable',
  'billing-access-denied',
  'billing-lookup-unsupported',
  'request-id-missing',
  'billing-lookup-failed',
]);
/** Machine-readable classification for a failed or delayed spend reconciliation lookup. */
export type SpendReconcileFailureClassification = z.infer<
  typeof SpendReconcileFailureClassificationSchema
>;

/** Input to {@link planSpendReconcileFailure}. */
export interface SpendReconcileFailurePlanInput {
  /** Machine reason code from the failed lookup (e.g. `BILLING_HTTP_404`, `BILLING_HTTP_403`). */
  readonly reason: string;
  /** Attempt number including the current failure (`>= 1`). */
  readonly attempts: number;
  /** Previous stored reconcile error code, if any. */
  readonly previousReason?: string | null;
  /** Current attempt outcome (`pending` vs terminal). */
  readonly outcome: SpendOutcome;
  /** Current timestamp; defaults to `new Date()`. */
  readonly now?: Date;
  /** Initial backoff delay in milliseconds. Default `60_000` (1 min). */
  readonly baseDelayMs?: number;
  /** Maximum backoff delay in milliseconds. Default `3_600_000` (1 hour). */
  readonly maxDelayMs?: number;
  /** Max retries for delayed/404 receipts before stopping. Default `7`. */
  readonly receiptDelayMaxAttempts?: number;
  /** Max retries for transient provider/network failures. Default `12`. */
  readonly transientMaxAttempts?: number;
  /** Max retries when a terminal attempt has no provider request ID. Default `3`. */
  readonly missingRequestIdMaxAttempts?: number;
}

/** Next-step decision for a failed spend reconciliation lookup. */
export interface SpendReconcileFailurePlan {
  readonly reason: string;
  readonly classification: SpendReconcileFailureClassification;
  readonly disposition: 'retrying' | 'stopped';
  readonly nextRetryAt: string | null;
  readonly maxAttempts: number | null;
}

const DELAYABLE_MISSING_REASONS = new Set<string>([
  'BILLING_HTTP_404',
  'BILLING_REQUEST_NOT_FOUND',
  'BILLING_USD_UNAVAILABLE',
]);

const PERMANENT_CLIENT_REASONS = new Set<string>([
  'BILLING_HTTP_400',
  'BILLING_HTTP_405',
  'BILLING_HTTP_422',
]);

const ACCESS_CONFIG_REASONS = new Set<string>([
  'BILLING_HTTP_403',
  'BILLING_HTTP_401',
  'BILLING_CREDENTIAL_UNAVAILABLE',
]);

function backoffDelayMs(
  completedBefore: number,
  baseDelayMs: number,
  maxDelayMs: number,
): number {
  const exponent = Math.max(0, Math.min(completedBefore, 10));
  return Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
}

/**
 * Classify one failed spend reconciliation lookup into either a bounded retry
 * schedule or a permanent stop. Never fabricates a zero price; unconfirmed
 * spend stays `unknown` with an explicit reason and classification.
 */
export function planSpendReconcileFailure(
  input: SpendReconcileFailurePlanInput,
): SpendReconcileFailurePlan {
  assertPositiveSafeInteger('attempts', input.attempts, TypeError, { absent: 'refused' });
  assertTimerMs('baseDelayMs', input.baseDelayMs);
  assertTimerMs('maxDelayMs', input.maxDelayMs);
  assertPositiveSafeInteger('receiptDelayMaxAttempts', input.receiptDelayMaxAttempts);
  assertPositiveSafeInteger('transientMaxAttempts', input.transientMaxAttempts);
  assertPositiveSafeInteger(
    'missingRequestIdMaxAttempts',
    input.missingRequestIdMaxAttempts,
  );

  const baseDelayMs = input.baseDelayMs ?? 60_000;
  const maxDelayMs = input.maxDelayMs ?? 3_600_000;
  if (maxDelayMs < baseDelayMs) {
    throw new RangeError(
      `maxDelayMs (${maxDelayMs}) must be greater than or equal to baseDelayMs (${baseDelayMs})`,
    );
  }
  const receiptDelayMaxAttempts = input.receiptDelayMaxAttempts ?? 7;
  const transientMaxAttempts = input.transientMaxAttempts ?? 12;
  const missingRequestIdMaxAttempts = input.missingRequestIdMaxAttempts ?? 3;
  const now = input.now ?? new Date();
  const completedBefore = Math.max(0, input.attempts - 1);
  const retryAt = (delayMs: number) => new Date(now.getTime() + delayMs).toISOString();

  if (input.reason === 'BILLING_LOOKUP_UNSUPPORTED') {
    return {
      reason: input.reason,
      classification: 'billing-lookup-unsupported',
      disposition: 'stopped',
      nextRetryAt: null,
      maxAttempts: 1,
    };
  }

  if (input.reason === 'PROVIDER_REQUEST_ID_UNAVAILABLE') {
    const maxAttempts =
      input.outcome === 'pending' ? transientMaxAttempts : missingRequestIdMaxAttempts;
    if (input.attempts < maxAttempts) {
      return {
        reason: input.reason,
        classification: 'request-id-missing',
        disposition: 'retrying',
        nextRetryAt: retryAt(maxDelayMs),
        maxAttempts,
      };
    }
    return {
      reason: input.reason,
      classification: 'request-id-missing',
      disposition: 'stopped',
      nextRetryAt: null,
      maxAttempts,
    };
  }

  if (input.reason === 'BILLING_HTTP_410') {
    return {
      reason: input.reason,
      classification: 'receipt-unavailable',
      disposition: 'stopped',
      nextRetryAt: null,
      maxAttempts: 1,
    };
  }

  if (DELAYABLE_MISSING_REASONS.has(input.reason)) {
    const previouslyMissing =
      input.previousReason === 'BILLING_RECEIPT_DELAYED' ||
      (input.previousReason != null &&
        (DELAYABLE_MISSING_REASONS.has(input.previousReason) ||
          input.previousReason === 'BILLING_HTTP_410'));
    if (input.attempts >= receiptDelayMaxAttempts && previouslyMissing) {
      return {
        reason: input.reason,
        classification: 'receipt-unavailable',
        disposition: 'stopped',
        nextRetryAt: null,
        maxAttempts: receiptDelayMaxAttempts,
      };
    }
    return {
      reason: 'BILLING_RECEIPT_DELAYED',
      classification: 'provider-receipt-delayed',
      disposition: 'retrying',
      nextRetryAt: retryAt(backoffDelayMs(completedBefore, baseDelayMs, maxDelayMs)),
      maxAttempts: receiptDelayMaxAttempts,
    };
  }

  if (PERMANENT_CLIENT_REASONS.has(input.reason)) {
    return {
      reason: input.reason,
      classification: 'billing-lookup-failed',
      disposition: 'stopped',
      nextRetryAt: null,
      maxAttempts: 1,
    };
  }

  if (ACCESS_CONFIG_REASONS.has(input.reason)) {
    return {
      reason: input.reason,
      classification:
        input.reason === 'BILLING_HTTP_403'
          ? 'billing-access-denied'
          : 'billing-lookup-failed',
      disposition: 'retrying',
      nextRetryAt: retryAt(backoffDelayMs(completedBefore, baseDelayMs, maxDelayMs)),
      maxAttempts: null,
    };
  }

  if (input.attempts < transientMaxAttempts) {
    return {
      reason: input.reason,
      classification: 'billing-lookup-failed',
      disposition: 'retrying',
      nextRetryAt: retryAt(backoffDelayMs(completedBefore, baseDelayMs, maxDelayMs)),
      maxAttempts: transientMaxAttempts,
    };
  }

  return {
    reason: input.reason,
    classification: 'billing-lookup-failed',
    disposition: 'stopped',
    nextRetryAt: null,
    maxAttempts: transientMaxAttempts,
  };
}
