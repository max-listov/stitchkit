import { z } from 'zod';
import { type SpendRecord, SpendTimestampSchema } from './schemas';

/** Failure code recorded when a provider rejected a request for balance/credits before model execution. */
export const PRE_EXECUTION_CREDIT_REFUSAL_CODE = 'pre-execution-credit-refusal';

/** Qualification proving a provider HTTP 402 refusal happened before billable model execution. */
export const SpendCreditRefusalQualificationSchema = z.strictObject({
  code: z.literal(PRE_EXECUTION_CREDIT_REFUSAL_CODE),
  gateway: z.string().min(1),
  stage: z.literal('before-model-execution'),
  billable: z.literal(false),
  httpStatus: z.literal(402),
  observedAt: SpendTimestampSchema,
});
/** Qualification of a non-billable pre-execution credit refusal. */
export type SpendCreditRefusalQualification = z.infer<
  typeof SpendCreditRefusalQualificationSchema
>;

/**
 * Qualify a failed HTTP 402 attempt as a pre-execution credit refusal (no
 * billable model work started).
 *
 * A 402 inside an HTTP 200/SSE stream, a non-failed outcome, or ANY observed
 * usage/cost/work measurement — including a measured zero — defeats this
 * qualification so potentially billable work is never misclassified.
 */
export function qualifyPreExecutionCreditRefusal(
  record: SpendRecord,
): SpendCreditRefusalQualification | undefined {
  const { attempt, receipt } = record;
  if (!receipt) return undefined;
  if (receipt.outcome !== 'failed') return undefined;
  if (receipt.facts.httpStatus !== 402) return undefined;
  if (
    receipt.facts.costUsd !== undefined ||
    receipt.facts.costStatus === 'reported' ||
    receipt.facts.costStatus === 'free' ||
    receipt.facts.inputTokens !== undefined ||
    receipt.facts.outputTokens !== undefined ||
    receipt.facts.reasoningTokens !== undefined ||
    receipt.facts.cacheReadTokens !== undefined ||
    receipt.facts.cacheWriteTokens !== undefined ||
    receipt.facts.workAmount !== undefined
  ) {
    return undefined;
  }
  return SpendCreditRefusalQualificationSchema.parse({
    code: PRE_EXECUTION_CREDIT_REFUSAL_CODE,
    gateway: attempt.gateway,
    stage: 'before-model-execution',
    billable: false,
    httpStatus: 402,
    observedAt: receipt.at,
  });
}

/** Input for {@link calculateSpendRunway}. */
export interface SpendRunwayInput {
  readonly balanceUsd: number;
  readonly windowSpendUsd: number;
  readonly windowDays: number;
  readonly warnBelowDays?: number;
}

/** Measured credit runway derived from provider balance and trailing window spend. */
export interface SpendRunway {
  readonly balanceUsd: number;
  readonly dailySpendUsd: number;
  /** `null` when trailing spend is zero and runway cannot be inferred. */
  readonly runwayDays: number | null;
  readonly low: boolean;
}

/**
 * Compute remaining provider credit runway in days from current balance and
 * trailing spend over `windowDays`. Zero trailing spend reports `runwayDays: null`
 * (never `0` or `Infinity`).
 */
export function calculateSpendRunway(input: SpendRunwayInput): SpendRunway {
  if (!Number.isFinite(input.balanceUsd) || input.balanceUsd < 0) {
    throw new RangeError(
      `balanceUsd must be a non-negative finite number, received ${input.balanceUsd}`,
    );
  }
  if (!Number.isFinite(input.windowSpendUsd) || input.windowSpendUsd < 0) {
    throw new RangeError(
      `windowSpendUsd must be a non-negative finite number, received ${input.windowSpendUsd}`,
    );
  }
  if (!Number.isFinite(input.windowDays) || input.windowDays <= 0) {
    throw new RangeError(
      `windowDays must be a positive finite number, received ${input.windowDays}`,
    );
  }
  if (
    input.warnBelowDays !== undefined &&
    (!Number.isFinite(input.warnBelowDays) || input.warnBelowDays < 0)
  ) {
    throw new RangeError(
      `warnBelowDays must be a non-negative finite number, received ${input.warnBelowDays}`,
    );
  }
  const dailySpendUsd = input.windowSpendUsd / input.windowDays;
  const runwayDays = dailySpendUsd > 0 ? input.balanceUsd / dailySpendUsd : null;
  const low =
    input.warnBelowDays !== undefined &&
    runwayDays !== null &&
    runwayDays < input.warnBelowDays;
  return {
    balanceUsd: input.balanceUsd,
    dailySpendUsd,
    runwayDays,
    low,
  };
}
