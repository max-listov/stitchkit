import { z } from 'zod';
import type {
  OpenRouterCatalogSnapshot,
  OpenRouterEndpoint,
  OpenRouterSnapshotModel,
} from './openrouter-catalog';
import { NonNegativeInt, NonNegativeNum, Percentage } from './provider-usage';

/** Worst-case per-unit pricing ceiling across base pricing and any conditional pricing tiers. */
export const OpenRouterModelPricingCeilingSchema = z.strictObject({
  promptUsdPerMillion: NonNegativeNum.optional(),
  completionUsdPerMillion: NonNegativeNum.optional(),
  cacheWriteUsdPerMillion: NonNegativeNum.optional(),
  requestUsd: NonNegativeNum.optional(),
});
/** Worst-case pricing ceiling inferred from `OpenRouterModelPricingCeilingSchema`. */
export type OpenRouterModelPricingCeiling = z.infer<
  typeof OpenRouterModelPricingCeilingSchema
>;

/** Aggregated telemetry summary across a model's upstream endpoints. */
export const OpenRouterEndpointSummarySchema = z.strictObject({
  providers: NonNegativeInt,
  latencyP50Ms: NonNegativeNum.optional(),
  throughputP50: NonNegativeNum.optional(),
  uptime1d: Percentage.optional(),
});
/** Aggregated endpoint telemetry summary inferred from `OpenRouterEndpointSummarySchema`. */
export type OpenRouterEndpointSummary = z.infer<typeof OpenRouterEndpointSummarySchema>;

/** Filter criteria for querying models from an {@link OpenRouterCatalogSnapshot}. */
export interface OpenRouterModelFilter {
  /** Require (`true`) or exclude (`false`) models supporting `tools`. */
  readonly tools?: boolean;
  /** Require (`true`) or exclude (`false`) models supporting `reasoning`, `include_reasoning`, or reasoning efforts. */
  readonly reasoning?: boolean;
  /** Every listed input modality must be present on the model. */
  readonly inputModalities?: readonly string[];
  /** Every listed output modality must be present on the model. */
  readonly outputModalities?: readonly string[];
  /** Minimum effective context length (`min(contextLength, topProviderContextLength)` when both are defined); models without a known context length are excluded. */
  readonly minContextLength?: number;
  /** Maximum worst-case prompt price ceiling (USD per million tokens); models without a known prompt price ceiling are excluded. */
  readonly maxPromptUsdPerMillion?: number;
  /** Maximum worst-case completion price ceiling (USD per million tokens); models without a known completion price ceiling are excluded. */
  readonly maxCompletionUsdPerMillion?: number;
  /** Maximum worst-case cache-write price ceiling across 5m and 1h rates (USD per million tokens); models with unknown cache-write or unverified conditional pricing are excluded. */
  readonly maxCacheWriteUsdPerMillion?: number;
  /** When `true`, keep only models with known zero pricing across all base and conditional charges. */
  readonly freeOnly?: boolean;
  /** Exact author prefix before `/` in `model.id` (case-insensitive). */
  readonly author?: string;
}

/** Return `min(contextLength, topProviderContextLength)` when both are defined, whichever is defined, or `undefined`. */
export function effectiveContextLength(
  model: OpenRouterSnapshotModel,
): number | undefined {
  if (model.contextLength !== undefined && model.topProviderContextLength !== undefined) {
    return Math.min(model.contextLength, model.topProviderContextLength);
  }
  return model.contextLength ?? model.topProviderContextLength;
}

/** Summarize distinct provider count and best observed latency, throughput and uptime across endpoints. */
export function summarizeOpenRouterEndpoints(
  endpoints: readonly OpenRouterEndpoint[],
): OpenRouterEndpointSummary {
  const providers = new Set<string>();
  let latencyP50Ms: number | undefined;
  let throughputP50: number | undefined;
  let uptime1d: number | undefined;
  for (const endpoint of endpoints) {
    providers.add(endpoint.provider);
    if (endpoint.latencyP50Ms !== undefined) {
      latencyP50Ms =
        latencyP50Ms === undefined
          ? endpoint.latencyP50Ms
          : Math.min(latencyP50Ms, endpoint.latencyP50Ms);
    }
    if (endpoint.throughputP50 !== undefined) {
      throughputP50 =
        throughputP50 === undefined
          ? endpoint.throughputP50
          : Math.max(throughputP50, endpoint.throughputP50);
    }
    if (endpoint.uptime1d !== undefined) {
      uptime1d =
        uptime1d === undefined
          ? endpoint.uptime1d
          : Math.max(uptime1d, endpoint.uptime1d);
    }
  }
  return {
    providers: providers.size,
    ...(latencyP50Ms !== undefined && { latencyP50Ms }),
    ...(throughputP50 !== undefined && { throughputP50 }),
    ...(uptime1d !== undefined && { uptime1d }),
  };
}

function collectUnknownPricingFields(model: OpenRouterSnapshotModel): Set<string> {
  const unknown = new Set<string>(model.unknownPricingFields ?? []);
  for (const tier of model.pricingTiers ?? []) {
    for (const field of tier.unknownPricingFields ?? []) unknown.add(field);
  }
  return unknown;
}

function hasOpaqueConditionalPricing(model: OpenRouterSnapshotModel): boolean {
  if (model.hasUnverifiedPricingOverrides === true) return true;
  const tiers = model.pricingTiers ?? [];
  const conditionalCeiling = model.conditionalPricingCeiling;
  const conditional =
    model.hasConditionalPricing === true ||
    tiers.length > 0 ||
    conditionalCeiling !== undefined;
  return conditional && tiers.length === 0 && conditionalCeiling === undefined;
}

/**
 * Compute worst-case per-unit pricing ceilings across base pricing and any conditional tiers.
 * Partial overrides inherit untouched sides from base pricing, whereas explicitly unknown keys
 * (`null`, `"-1"`, invalid) or unverified overrides refuse the affected ceiling side (`undefined`).
 */
export function resolveOpenRouterModelCeiling(
  model: OpenRouterSnapshotModel,
): OpenRouterModelPricingCeiling {
  if (hasOpaqueConditionalPricing(model)) return {};
  const tiers = model.pricingTiers ?? [];
  const conditionalCeiling = model.conditionalPricingCeiling;
  const unknown = collectUnknownPricingFields(model);

  let promptCeiling: number | undefined;
  if (model.promptUsdPerMillion !== undefined && !unknown.has('prompt')) {
    let current = model.promptUsdPerMillion;
    for (const tier of tiers) {
      if (tier.promptUsdPerMillion !== undefined) {
        current = Math.max(current, tier.promptUsdPerMillion);
      }
    }
    if (conditionalCeiling?.promptUsdPerMillion !== undefined) {
      current = Math.max(current, conditionalCeiling.promptUsdPerMillion);
    }
    promptCeiling = current;
  }

  let completionCeiling: number | undefined;
  if (model.completionUsdPerMillion !== undefined && !unknown.has('completion')) {
    let current = model.completionUsdPerMillion;
    for (const tier of tiers) {
      if (tier.completionUsdPerMillion !== undefined) {
        current = Math.max(current, tier.completionUsdPerMillion);
      }
    }
    if (conditionalCeiling?.completionUsdPerMillion !== undefined) {
      current = Math.max(current, conditionalCeiling.completionUsdPerMillion);
    }
    completionCeiling = current;
  }

  let cacheWriteCeiling: number | undefined;
  if (!unknown.has('cacheWrite') && !unknown.has('cacheWrite1h')) {
    let current: number | undefined;
    const include = (value: number | undefined): void => {
      if (value !== undefined) {
        current = current === undefined ? value : Math.max(current, value);
      }
    };
    include(model.cacheWriteUsdPerMillion);
    include(model.cacheWrite1hUsdPerMillion);
    for (const tier of tiers) {
      include(tier.cacheWriteUsdPerMillion);
      include(tier.cacheWrite1hUsdPerMillion);
    }
    include(conditionalCeiling?.cacheWriteUsdPerMillion);
    include(conditionalCeiling?.cacheWrite1hUsdPerMillion);
    cacheWriteCeiling = current;
  }

  let requestCeiling: number | undefined;
  if (!unknown.has('request')) {
    let current = model.requestUsd;
    for (const tier of tiers) {
      if (tier.requestUsd !== undefined) {
        current =
          current === undefined ? tier.requestUsd : Math.max(current, tier.requestUsd);
      }
    }
    if (conditionalCeiling?.requestUsd !== undefined) {
      current =
        current === undefined
          ? conditionalCeiling.requestUsd
          : Math.max(current, conditionalCeiling.requestUsd);
    }
    requestCeiling = current;
  }

  return {
    ...(promptCeiling !== undefined && { promptUsdPerMillion: promptCeiling }),
    ...(completionCeiling !== undefined && {
      completionUsdPerMillion: completionCeiling,
    }),
    ...(cacheWriteCeiling !== undefined && {
      cacheWriteUsdPerMillion: cacheWriteCeiling,
    }),
    ...(requestCeiling !== undefined && { requestUsd: requestCeiling }),
  };
}

type ObservedPriceLabel = 'prompt' | 'completion' | 'cache-write' | 'cache-write-1h';

interface ObservedPrice {
  readonly price: number;
  readonly label: ObservedPriceLabel;
}

function highestObservedPrice(
  model: OpenRouterSnapshotModel,
  side: 'prompt' | 'completion' | 'cache-write',
): ObservedPrice | undefined {
  let best: ObservedPrice | undefined;
  const consider = (value: number | undefined, label: ObservedPriceLabel): void => {
    if (value === undefined) return;
    if (best === undefined || value > best.price) {
      best = { price: value, label };
    }
  };
  if (side === 'prompt') {
    consider(model.promptUsdPerMillion, 'prompt');
    for (const tier of model.pricingTiers ?? []) {
      consider(tier.promptUsdPerMillion, 'prompt');
    }
    consider(model.conditionalPricingCeiling?.promptUsdPerMillion, 'prompt');
  } else if (side === 'completion') {
    consider(model.completionUsdPerMillion, 'completion');
    for (const tier of model.pricingTiers ?? []) {
      consider(tier.completionUsdPerMillion, 'completion');
    }
    consider(model.conditionalPricingCeiling?.completionUsdPerMillion, 'completion');
  } else {
    consider(model.cacheWriteUsdPerMillion, 'cache-write');
    consider(model.cacheWrite1hUsdPerMillion, 'cache-write-1h');
    for (const tier of model.pricingTiers ?? []) {
      consider(tier.cacheWriteUsdPerMillion, 'cache-write');
      consider(tier.cacheWrite1hUsdPerMillion, 'cache-write-1h');
    }
    consider(model.conditionalPricingCeiling?.cacheWriteUsdPerMillion, 'cache-write');
    consider(
      model.conditionalPricingCeiling?.cacheWrite1hUsdPerMillion,
      'cache-write-1h',
    );
  }
  return best;
}

export interface OpenRouterPriceLimits {
  readonly maxPromptUsdPerMillion?: number | undefined;
  readonly maxCompletionUsdPerMillion?: number | undefined;
  readonly maxCacheWriteUsdPerMillion?: number | undefined;
}

export type OpenRouterPriceLimitOutcome =
  | { readonly state: 'ok' }
  | { readonly state: 'rejected'; readonly reason: 'over-price'; readonly detail: string }
  | {
      readonly state: 'unverified';
      readonly reason: 'price-unknown';
      readonly detail: string;
    };

/**
 * Evaluate prompt, completion, and cache-write price ceilings shared by admission and catalog
 * filtering. Every stated price is checked before an unstated one answers so a known
 * over-budget rate rejects even when another side is unknown.
 */
export function evaluateOpenRouterPriceLimits(
  model: OpenRouterSnapshotModel,
  limits: OpenRouterPriceLimits,
): OpenRouterPriceLimitOutcome {
  const ceiling = resolveOpenRouterModelCeiling(model);
  const unknownFields = collectUnknownPricingFields(model);
  const opaqueConditional = hasOpaqueConditionalPricing(model);
  let unknown: Extract<OpenRouterPriceLimitOutcome, { state: 'unverified' }> | undefined;
  const checks: readonly (readonly [
    number | undefined,
    'prompt' | 'completion' | 'cache-write',
  ])[] = [
    [limits.maxPromptUsdPerMillion, 'prompt'],
    [limits.maxCompletionUsdPerMillion, 'completion'],
    [limits.maxCacheWriteUsdPerMillion, 'cache-write'],
  ];
  for (const [limit, side] of checks) {
    if (limit === undefined) continue;
    const observed = highestObservedPrice(model, side);
    if (observed !== undefined && observed.price > limit) {
      return {
        state: 'rejected',
        reason: 'over-price',
        detail: `the ${observed.label} price ${observed.price} USD per million exceeds ${limit}`,
      };
    }
    if (side === 'cache-write') {
      if (
        opaqueConditional ||
        unknownFields.has('cacheWrite') ||
        unknownFields.has('cacheWrite1h')
      ) {
        unknown ??= {
          state: 'unverified',
          reason: 'price-unknown',
          detail: 'the cache-write price ceiling is not stated',
        };
      } else if (ceiling.cacheWriteUsdPerMillion !== undefined) {
        if (ceiling.cacheWriteUsdPerMillion > limit) {
          return {
            state: 'rejected',
            reason: 'over-price',
            detail: `the ${observed?.label ?? 'cache-write'} price ${ceiling.cacheWriteUsdPerMillion} USD per million exceeds ${limit}`,
          };
        }
      } else if (ceiling.promptUsdPerMillion === undefined) {
        unknown ??= {
          state: 'unverified',
          reason: 'price-unknown',
          detail: 'the cache-write price ceiling is not stated',
        };
      }
      continue;
    }
    const ceilingPrice =
      side === 'prompt' ? ceiling.promptUsdPerMillion : ceiling.completionUsdPerMillion;
    if (ceilingPrice === undefined) {
      unknown ??= {
        state: 'unverified',
        reason: 'price-unknown',
        detail: `the ${side} price ceiling is not stated`,
      };
    } else if (ceilingPrice > limit) {
      return {
        state: 'rejected',
        reason: 'over-price',
        detail: `the ${side} price ${ceilingPrice} USD per million exceeds ${limit}`,
      };
    }
  }
  return unknown ?? { state: 'ok' };
}

function hasNonZeroRate(rates: {
  readonly promptUsdPerMillion?: number | undefined;
  readonly completionUsdPerMillion?: number | undefined;
  readonly cacheReadUsdPerMillion?: number | undefined;
  readonly cacheWriteUsdPerMillion?: number | undefined;
  readonly cacheWrite1hUsdPerMillion?: number | undefined;
  readonly requestUsd?: number | undefined;
  readonly imageUsd?: number | undefined;
}): boolean {
  return (
    (rates.promptUsdPerMillion ?? 0) > 0 ||
    (rates.completionUsdPerMillion ?? 0) > 0 ||
    (rates.cacheReadUsdPerMillion ?? 0) > 0 ||
    (rates.cacheWriteUsdPerMillion ?? 0) > 0 ||
    (rates.cacheWrite1hUsdPerMillion ?? 0) > 0 ||
    (rates.requestUsd ?? 0) > 0 ||
    (rates.imageUsd ?? 0) > 0
  );
}

function isFreeModel(model: OpenRouterSnapshotModel): boolean {
  if (model.promptUsdPerMillion !== 0 || model.completionUsdPerMillion !== 0)
    return false;
  if ((model.unknownPricingFields?.length ?? 0) > 0) return false;
  if (hasNonZeroRate(model)) return false;

  const tiers = model.pricingTiers ?? [];
  const conditionalCeiling = model.conditionalPricingCeiling;
  const hasConditional =
    model.hasConditionalPricing === true ||
    tiers.length > 0 ||
    conditionalCeiling !== undefined ||
    model.hasUnverifiedPricingOverrides === true;

  if (!hasConditional) return true;
  if (model.hasUnverifiedPricingOverrides === true) return false;
  if (tiers.length === 0 && conditionalCeiling === undefined) return false;

  for (const tier of tiers) {
    if ((tier.unknownPricingFields?.length ?? 0) > 0 || hasNonZeroRate(tier))
      return false;
  }
  if (conditionalCeiling !== undefined && hasNonZeroRate(conditionalCeiling))
    return false;

  const ceiling = resolveOpenRouterModelCeiling(model);
  return (
    ceiling.promptUsdPerMillion === 0 &&
    ceiling.completionUsdPerMillion === 0 &&
    (ceiling.cacheWriteUsdPerMillion ?? 0) === 0 &&
    (ceiling.requestUsd ?? 0) === 0
  );
}

/** Validate numeric thresholds in an {@link OpenRouterModelFilter}, throwing `RangeError` on invalid values. */
export function validateOpenRouterModelFilter(
  filter: OpenRouterModelFilter | undefined,
): void {
  if (!filter) return;
  const checks: readonly (readonly [string, number | undefined])[] = [
    ['minContextLength', filter.minContextLength],
    ['maxPromptUsdPerMillion', filter.maxPromptUsdPerMillion],
    ['maxCompletionUsdPerMillion', filter.maxCompletionUsdPerMillion],
    ['maxCacheWriteUsdPerMillion', filter.maxCacheWriteUsdPerMillion],
  ];
  for (const [name, value] of checks) {
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`${name} must be a non-negative finite number`);
    }
  }
}

function matchesFilter(
  model: OpenRouterSnapshotModel,
  filter: OpenRouterModelFilter,
): boolean {
  if (
    filter.tools !== undefined &&
    model.supportedParameters.includes('tools') !== filter.tools
  ) {
    return false;
  }
  if (filter.reasoning !== undefined) {
    const supportsReasoning =
      model.supportedParameters.includes('reasoning') ||
      model.supportedParameters.includes('include_reasoning') ||
      (model.reasoning !== undefined &&
        (model.reasoning.supportedEfforts.length > 0 ||
          model.reasoning.defaultEffort !== undefined));
    if (supportsReasoning !== filter.reasoning) return false;
  }
  if (
    filter.inputModalities !== undefined &&
    !filter.inputModalities.every((modality) => model.inputModalities.includes(modality))
  ) {
    return false;
  }
  if (filter.outputModalities !== undefined && filter.outputModalities.length > 0) {
    if (
      model.outputModalities === undefined ||
      !filter.outputModalities.every((modality) =>
        model.outputModalities?.includes(modality),
      )
    ) {
      return false;
    }
  }
  if (filter.minContextLength !== undefined) {
    const contextLength = effectiveContextLength(model);
    if (contextLength === undefined || !(contextLength >= filter.minContextLength))
      return false;
  }
  if (
    filter.maxPromptUsdPerMillion !== undefined ||
    filter.maxCompletionUsdPerMillion !== undefined ||
    filter.maxCacheWriteUsdPerMillion !== undefined
  ) {
    if (evaluateOpenRouterPriceLimits(model, filter).state !== 'ok') return false;
  }
  if (filter.freeOnly === true && !isFreeModel(model)) return false;
  if (filter.author !== undefined) {
    const slash = model.id.indexOf('/');
    const author = slash === -1 ? '' : model.id.slice(0, slash);
    if (author.toLowerCase() !== filter.author.trim().toLowerCase()) return false;
  }
  return true;
}

/** Find a model in a catalog snapshot by exact `id`, falling back to exact `canonicalSlug`. */
export function findOpenRouterModel(
  snapshot: OpenRouterCatalogSnapshot,
  idOrSlug: string,
): OpenRouterSnapshotModel | undefined {
  return (
    snapshot.models.find((model) => model.id === idOrSlug) ??
    snapshot.models.find((model) => model.canonicalSlug === idOrSlug)
  );
}

/** List models in a catalog snapshot matching all provided filter criteria. */
export function listOpenRouterModels(
  snapshot: OpenRouterCatalogSnapshot,
  filter?: OpenRouterModelFilter,
): OpenRouterSnapshotModel[] {
  validateOpenRouterModelFilter(filter);
  if (!filter) return [...snapshot.models];
  return snapshot.models.filter((model) => matchesFilter(model, filter));
}
