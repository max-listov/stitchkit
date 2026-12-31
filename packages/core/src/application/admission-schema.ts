/**
 * What a bounded admission is told and what it answers, as schemas. The admission itself reads its policy
 * with `admission-policy.ts`, so a small program can have it without Zod; one test holds the two together.
 */
import { z } from 'zod';

const PositiveSafeIntegerSchema = z.number().int().positive();

export const BoundedRateBudgetSchema = z
  .object({
    limit: PositiveSafeIntegerSchema,
    intervalMs: PositiveSafeIntegerSchema,
  })
  .strict()
  .readonly();
/** So many starts within so many milliseconds. */
export type BoundedRateBudget = z.infer<typeof BoundedRateBudgetSchema>;

export const BoundedAdmissionPerKeyLimitsSchema = z
  .object({
    maxConcurrent: PositiveSafeIntegerSchema,
    rate: BoundedRateBudgetSchema.optional(),
  })
  .strict()
  .readonly();
/** The ceiling of one key. */
export type BoundedAdmissionPerKeyLimits = z.infer<
  typeof BoundedAdmissionPerKeyLimitsSchema
>;

/**
 * A ceiling declared per key rather than once for all keys.
 *
 * Resolved on a key's first admission and cached with its record, so a resolver that reads
 * configuration is called once per live key rather than once per acquire. Eviction under
 * `maxKeys` drops the record and the cached ceiling together, which is also how a changed
 * configuration is adopted: evict the key, and the next admission resolves it again.
 */
export type BoundedAdmissionPerKeyLimitResolver = (
  key: string,
) => BoundedAdmissionPerKeyLimits;

const PerKeyLimitResolverSchema = z.custom<BoundedAdmissionPerKeyLimitResolver>(
  (value) => typeof value === 'function',
  { message: 'perKey.limits must be a function of the key' },
);

export const BoundedAdmissionPolicySchema = z
  .object({
    global: z
      .object({
        maxConcurrent: PositiveSafeIntegerSchema,
        rate: BoundedRateBudgetSchema.optional(),
      })
      .strict(),
    // One ceiling for every key, or one resolved from the key — never both.
    //
    // The `never` members are what make that exclusive to the COMPILER. Without them the union
    // refuses a mixed shape only at construction, because an excess-property check against a
    // union admits any property some member declares — so `{ maxKeys, maxConcurrent, limits }`
    // typechecks and throws when the admission is built. A consuming session found the cost of
    // that: their tests happened to construct an admission, so it surfaced; on a path exercised
    // only in production it would have surfaced there. `limits?: never` on the flat branch and
    // `maxConcurrent?: never` / `rate?: never` on the resolver branch move the refusal to `tsc`
    // and change nothing at runtime, where both branches already refused it.
    perKey: z
      .union([
        z
          .object({
            maxConcurrent: PositiveSafeIntegerSchema,
            maxKeys: PositiveSafeIntegerSchema,
            rate: BoundedRateBudgetSchema.optional(),
            limits: z.never().optional(),
          })
          .strict(),
        z
          .object({
            maxKeys: PositiveSafeIntegerSchema,
            limits: PerKeyLimitResolverSchema,
            maxConcurrent: z.never().optional(),
            rate: z.never().optional(),
          })
          .strict(),
      ])
      .optional(),
  })
  .strict()
  .readonly();
/** The bounds of an admission: for all work, and for each key. */
export type BoundedAdmissionPolicy = z.infer<typeof BoundedAdmissionPolicySchema>;

export const BoundedAdmissionStateSchema = z.enum(['accepting', 'draining', 'closed']);
/** Whether new work is taken, only the old one ends, or nothing is left. */
export type BoundedAdmissionState = z.infer<typeof BoundedAdmissionStateSchema>;

export const BoundedAdmissionRefusalReasonSchema = z.enum([
  'not-accepting',
  'global-concurrency',
  'key-required',
  'key-capacity',
  'key-concurrency',
  'global-rate',
  'key-rate',
  'upstream',
]);
/** The bound that refused. */
export type BoundedAdmissionRefusalReason = z.infer<
  typeof BoundedAdmissionRefusalReasonSchema
>;

const RefusalCountersSchema = z
  .object({
    'not-accepting': z.number().int().nonnegative(),
    'global-concurrency': z.number().int().nonnegative(),
    'key-required': z.number().int().nonnegative(),
    'key-capacity': z.number().int().nonnegative(),
    'key-concurrency': z.number().int().nonnegative(),
    'global-rate': z.number().int().nonnegative(),
    'key-rate': z.number().int().nonnegative(),
    upstream: z.number().int().nonnegative(),
  })
  .strict()
  .readonly();

export const BoundedAdmissionSnapshotSchema = z
  .object({
    state: BoundedAdmissionStateSchema,
    active: z.number().int().nonnegative(),
    accepted: z.number().int().nonnegative(),
    released: z.number().int().nonnegative(),
    refused: z.number().int().nonnegative(),
    keys: z.number().int().nonnegative(),
    globalRateSamples: z.number().int().nonnegative(),
    keyRateSamples: z.number().int().nonnegative(),
    refusals: RefusalCountersSchema,
  })
  .strict()
  .readonly();
/** The counters of an admission at one moment. */
export type BoundedAdmissionSnapshot = z.infer<typeof BoundedAdmissionSnapshotSchema>;
