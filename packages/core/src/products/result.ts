/**
 * What the product installer answers: a state, a plan, an outcome and the events in between.
 * Browser-safe, so a contract can name them as its outputs and a screen can read them.
 */
import { z } from 'zod';
import {
  ProductBriefStatusSchema,
  ProductIdSchema,
  ProductUpdateLimitSchema,
  ProductVersionSchema,
} from './release';

/** What was read about one product on one machine. */
export const ProductStateSchema = z.object({
  product: ProductIdSchema,
  /** `unknown` is not `absent`: the machine or the command did not answer, see `reason`. */
  presence: z.enum(['installed', 'absent', 'unknown']),
  version: ProductVersionSchema.nullable(),
  /** The product's own answer; `null` when it gave none that follows the contract. */
  status: ProductBriefStatusSchema.nullable(),
  /** Why something above is unknown. Every reason here and below is one line. */
  reason: z.string().nullable(),
  /** The newest release of its source; `null` when it was not asked for or not read. */
  latestVersion: ProductVersionSchema.nullable(),
  latestReason: z.string().nullable(),
  /**
   * `available`: a newer version may be installed now. `held`: there is a newer one, and the
   * product's own limit stops it. `null` when the product is absent.
   */
  update: z.enum(['current', 'available', 'held', 'unknown']).nullable(),
});
/** One product on one machine, as it was read. */
export type ProductState = z.infer<typeof ProductStateSchema>;

/** Why nothing will be installed. */
export const ProductRefusalCodeSchema = z.enum([
  /** What is installed could not be read, so nothing is installed over it. */
  'state-unknown',
  /** The release or one of its files could not be read. */
  'release-unavailable',
  /** The signature, a checksum, the product's name or the version does not match. */
  'release-unverified',
  /** The signed files do not follow the release contract. */
  'release-invalid',
  'downgrade',
  /** The product's own `update.maxVersion` is below the version asked for. */
  'held',
  /** Something the release requires cannot be installed. */
  'requirement',
  'unsupported-machine',
]);
/** The reason a plan will not run, for a program. */
export type ProductRefusalCode = z.infer<typeof ProductRefusalCodeSchema>;

/** One installation of a plan. */
export const ProductPlanStepSchema = z.object({
  product: ProductIdSchema,
  action: z.enum(['install', 'update']),
  fromVersion: ProductVersionSchema.nullable(),
  toVersion: ProductVersionSchema,
  source: z.enum(['github-release', 'folder']),
  /** SHA-256 of what seals the release: its `SHA256SUMS`, or Bun's archive. */
  sha256: z.string(),
  /** The key whose signature was checked; `null` for Bun, whose checksums come over HTTPS. */
  keyId: z.string().nullable(),
  /** Steps of this plan it cannot do without: when one of them is not done, it is skipped. */
  requires: z.array(ProductIdSchema),
});
/** One verified installation of a plan. */
export type ProductPlanStep = z.infer<typeof ProductPlanStepSchema>;

/** What the plan does for one product that was asked for. */
export const PlannedProductSchema = z.object({
  product: ProductIdSchema,
  action: z.enum(['install', 'update', 'noop', 'refused']),
  fromVersion: ProductVersionSchema.nullable(),
  toVersion: ProductVersionSchema.nullable(),
  refusal: z.object({ code: ProductRefusalCodeSchema, reason: z.string() }).nullable(),
  /** The limit in force, the product's own or the application's: why a plan stops below the newest release. */
  limit: ProductUpdateLimitSchema.nullable(),
});
/** The answer of a plan for one of the products it was asked for. */
export type PlannedProduct = z.infer<typeof PlannedProductSchema>;

/** What an installation would do. Reading it changes nothing. */
export const ProductPlanSchema = z.object({
  machine: z.string(),
  /** One entry per product asked for, in that order. A refused one leaves the others as they are. */
  products: z.array(PlannedProductSchema),
  /** What runs, in order: requirements first and each once. What is already there is not in it. */
  steps: z.array(ProductPlanStepSchema),
  /** Confirms all steps together; `null` when there is nothing to apply. */
  digest: z.string().nullable(),
});
/** What an installation would do, or why it would not. */
export type ProductPlan = z.infer<typeof ProductPlanSchema>;

/** How one step ended. */
export const ProductStepOutcomeSchema = z.object({
  product: ProductIdSchema,
  outcome: z.enum([
    'done',
    'failed',
    /** Stopped by the caller, and the machine still has what it had. */
    'cancelled',
    /** The installer refused by its own rule. */
    'refused',
    /** The installer started and how it ended could not be established. Never a success. */
    'unknown',
    /** It did not start: a step it requires is not done, or the machine is not as planned any more. */
    'skipped',
  ]),
  fromVersion: ProductVersionSchema.nullable(),
  toVersion: ProductVersionSchema,
  /** Read from the machine after the step, not taken from the installer; `null` when it was not read. */
  observedVersion: ProductVersionSchema.nullable(),
  reason: z.string().nullable(),
});
/** How one step ended, with the version the machine has after it. */
export type ProductStepOutcome = z.infer<typeof ProductStepOutcomeSchema>;

/** How an application of a plan ended. */
export const ProductOutcomeSchema = z.object({
  /**
   * `done`: every step is. `incomplete`: at least one is not, see `steps`. `plan-changed`: the
   * digest is not that of the plan as it is now, so nothing ran.
   */
  outcome: z.enum(['done', 'incomplete', 'plan-changed']),
  /** The plan that was applied, or the current one when the digest did not match it. */
  plan: ProductPlanSchema,
  /** Every step of the plan, in its order; empty when nothing ran. */
  steps: z.array(ProductStepOutcomeSchema),
});
/** How an application of a plan ended. */
export type ProductOutcome = z.infer<typeof ProductOutcomeSchema>;

/** What happens while a plan is applied, in order. */
export const ProductInstallEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('step-started'),
    step: ProductPlanStepSchema,
    /** From 1. */
    index: z.number().int().positive(),
    total: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('output'),
    product: ProductIdSchema,
    channel: z.enum(['stdout', 'stderr']),
    text: z.string(),
  }),
  /** Also for a skipped step, which has no `step-started`. */
  z.object({ type: z.literal('step-finished'), result: ProductStepOutcomeSchema }),
]);
/** One event of an installation while it runs. */
export type ProductInstallEvent = z.infer<typeof ProductInstallEventSchema>;
