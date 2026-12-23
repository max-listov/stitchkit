import { z } from 'zod';
import { anthropicProvider } from '../src/entrypoints/agent-runtime/anthropic';
import { openAiProvider } from '../src/entrypoints/agent-runtime/openai';
import { openRouterProvider } from '../src/entrypoints/agent-runtime/openrouter';
import {
  ANTHROPIC_THINKING_MAX_TOKENS,
  type CompatBoundarySummary,
  type CrossDriverLeg,
  printSummaryTable,
  REASONING_MAX_OUTPUT_TOKENS,
  runCrossDriverHandoffScenario,
  runNegativeModelUnavailableScenario,
  runOpenRouterHandoffChainScenario,
} from './live-provider-smoke-cross';
import {
  emptyMetrics,
  type ProviderTarget,
  runTimedScenario,
  type ScenarioResult,
  STANDARD_MAX_OUTPUT_TOKENS,
} from './live-provider-smoke-helpers';
import { runModelSuite } from './live-provider-smoke-scenarios';

const OPENROUTER_COMPAT_BASE_URL = 'https://openrouter.ai/api/v1';
const OPENROUTER_BAD_MODEL = 'nonexistent-vendor/does-not-exist-0000';

const CliOptionsSchema = z.strictObject({
  provider: z.enum(['openrouter', 'openai', 'anthropic', 'all']).default('all'),
  viaOpenrouter: z.boolean().default(false),
  openrouterOpenai: z.string().min(1).default('openai/gpt-6.1-terra'),
  openrouterAnthropic: z.string().min(1).default('anthropic/claude-haiku-5.5'),
  openrouterGemini: z.string().min(1).default('google/gemini-4-hydrogen'),
  openaiModel: z.string().min(1).default('gpt-6.1-terra'),
  anthropicModel: z.string().min(1).default('claude-haiku-5-5'),
});

type CliOptions = z.infer<typeof CliOptionsSchema>;

const VALUE_FLAG_TO_FIELD: Readonly<
  Record<string, Exclude<keyof CliOptions, 'viaOpenrouter'>>
> = {
  '--provider': 'provider',
  '--openrouter-openai': 'openrouterOpenai',
  '--openrouter-anthropic': 'openrouterAnthropic',
  '--openrouter-gemini': 'openrouterGemini',
  '--openai-model': 'openaiModel',
  '--anthropic-model': 'anthropicModel',
};

const REFUSAL_LINE =
  'Refused: STITCHKIT_LIVE_SMOKE=1 is required to execute paid live provider API calls.';

const USAGE_TEXT = [
  'Usage:',
  '  STITCHKIT_LIVE_SMOKE=1 bun packages/core/scripts/live-provider-smoke.ts [options]',
  '',
  'Options:',
  '  --provider openrouter|openai|anthropic|all   Target provider(s) (default: all)',
  '  --via-openrouter                             Route openai/anthropic drivers via OpenRouter compat endpoints',
  '  --openrouter-openai <modelId>                Default: openai/gpt-6.1-terra',
  '  --openrouter-anthropic <modelId>             Default: anthropic/claude-haiku-5.5',
  '  --openrouter-gemini <modelId>                Default: google/gemini-4-hydrogen',
  '  --openai-model <modelId>                     Default: gpt-6.1-terra',
  '  --anthropic-model <modelId>                  Default: claude-haiku-5-5',
  '',
  'Env keys:',
  '  Direct: OPENROUTER_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY.',
  '  Single-key OpenRouter compat: when OPENROUTER_API_KEY is set and OPENAI_API_KEY / ANTHROPIC_API_KEY',
  '  are absent (or when --via-openrouter is passed), openAiProvider runs against /api/v1/responses and',
  '  anthropicProvider runs against /api/v1/messages using the --openrouter-* model slugs.',
  '  Direct api.openai.com encrypted reasoning & prompt cache and direct api.anthropic.com native prompt',
  '  cache & error/tool quirks remain UNVERIFIED when running in OpenRouter compat mode.',
].join('\n');

function parseBooleanFlagValue(flag: string, rawValue: string): boolean {
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`Invalid boolean value for CLI flag ${flag}: ${rawValue}`);
}

export function parseCliOptions(argv: readonly string[]): CliOptions {
  const raw: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) continue;
    const eqIndex = token.indexOf('=');
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    if (flag === '--via-openrouter') {
      raw.viaOpenrouter =
        eqIndex >= 0 ? parseBooleanFlagValue(flag, token.slice(eqIndex + 1)) : true;
      continue;
    }
    const field = VALUE_FLAG_TO_FIELD[flag];
    if (field === undefined) throw new Error(`Unknown CLI flag: ${flag}`);
    let value: string | undefined;
    if (eqIndex >= 0) {
      value = token.slice(eqIndex + 1);
    } else {
      i += 1;
      value = argv[i];
    }
    if (value === undefined || value.trim().length === 0) {
      throw new Error(`Missing value for CLI flag: ${flag}`);
    }
    raw[field] = value.trim();
  }
  return CliOptionsSchema.parse(raw);
}

export type DirectProviderResolution =
  | { readonly mode: 'direct'; readonly apiKey: string; readonly modelId: string }
  | {
      readonly mode: 'compat-openrouter';
      readonly apiKey: string;
      readonly modelId: string;
    }
  | { readonly mode: 'unverified'; readonly missingEnv: string };

export function resolveCompatProviderPlan(input: {
  readonly directEnvName: 'OPENAI_API_KEY' | 'ANTHROPIC_API_KEY';
  readonly directKey: string | undefined;
  readonly openrouterKey: string | undefined;
  readonly directModelId: string;
  readonly compatModelId: string;
  readonly viaOpenrouter: boolean;
}): DirectProviderResolution {
  if (input.viaOpenrouter) {
    return input.openrouterKey
      ? {
          mode: 'compat-openrouter',
          apiKey: input.openrouterKey,
          modelId: input.compatModelId,
        }
      : { mode: 'unverified', missingEnv: 'OPENROUTER_API_KEY for --via-openrouter' };
  }
  if (input.directKey) {
    return { mode: 'direct', apiKey: input.directKey, modelId: input.directModelId };
  }
  if (input.openrouterKey) {
    return {
      mode: 'compat-openrouter',
      apiKey: input.openrouterKey,
      modelId: input.compatModelId,
    };
  }
  return {
    mode: 'unverified',
    missingEnv: `${input.directEnvName} or OPENROUTER_API_KEY`,
  };
}

function readEnvKey(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

function unverifiedRow(provider: ProviderTarget, envVar: string): ScenarioResult {
  const detail = `UNVERIFIED (missing ${envVar})`;
  console.log(`[UNVERIFIED] ${provider} :: ${detail}`);
  return {
    provider,
    model: '-',
    scenario: 'provider-env-key',
    status: 'UNVERIFIED',
    durationMs: 0,
    metrics: emptyMetrics(),
    detail,
  };
}

interface ProviderSuiteOutcome {
  readonly results: ScenarioResult[];
  readonly crossLeg: CrossDriverLeg;
}

interface DirectSuiteInput {
  readonly apiKey: string;
  readonly modelId: string;
  readonly compatOpenRouter: boolean;
  readonly secretKeys: readonly string[];
}

function runNegativeModelRow(
  provider: ProviderTarget,
  factory: { create(modelId: string): CrossDriverLeg['driver'] },
  badModel: string,
  secretKeys: readonly string[],
): Promise<ScenarioResult> {
  return runTimedScenario(
    { provider, model: badModel, scenario: '8-negative-model-unavailable', secretKeys },
    (signal) =>
      runNegativeModelUnavailableScenario(factory.create(badModel), secretKeys, signal),
  );
}

async function runOpenRouterSuite(
  apiKey: string,
  options: CliOptions,
  secretKeys: readonly string[],
): Promise<ProviderSuiteOutcome> {
  const factory = openRouterProvider(
    { apiKey, appName: 'stitchkit-live-provider-smoke' },
    { sessionPerConversation: true },
  );
  const openaiDriver = factory.create(options.openrouterOpenai);
  const anthropicDriver = factory.create(options.openrouterAnthropic);
  const geminiDriver = factory.create(options.openrouterGemini);
  const results: ScenarioResult[] = [
    ...(await runModelSuite({
      provider: 'openrouter',
      family: 'openai',
      modelId: options.openrouterOpenai,
      driver: openaiDriver,
      standardProviderOptions: { openrouter: { reasoning: { effort: 'low' } } },
      reasoningProviderOptions: { openrouter: { reasoning: { effort: 'low' } } },
      reasoningMaxOutputTokens: REASONING_MAX_OUTPUT_TOKENS,
      cacheProviderOptions: (cacheKey) => ({
        openrouter: { sessionId: cacheKey, reasoning: { effort: 'low' } },
      }),
      secretKeys,
    })),
    ...(await runModelSuite({
      provider: 'openrouter',
      family: 'anthropic',
      modelId: options.openrouterAnthropic,
      driver: anthropicDriver,
      reasoningProviderOptions: { openrouter: { reasoning: { effort: 'high' } } },
      reasoningMaxOutputTokens: ANTHROPIC_THINKING_MAX_TOKENS,
      cacheProviderOptions: (cacheKey) => ({ openrouter: { sessionId: cacheKey } }),
      secretKeys,
    })),
    ...(await runModelSuite({
      provider: 'openrouter',
      family: 'gemini',
      modelId: options.openrouterGemini,
      driver: geminiDriver,
      reasoningProviderOptions: { openrouter: { reasoning: { effort: 'low' } } },
      reasoningMaxOutputTokens: REASONING_MAX_OUTPUT_TOKENS,
      cacheProviderOptions: (cacheKey) => ({ openrouter: { sessionId: cacheKey } }),
      secretKeys,
    })),
  ];
  results.push(
    await runTimedScenario(
      {
        provider: 'openrouter',
        model: 'anthropic->openai->gemini->anthropic',
        scenario: '7-handoff-chain',
        secretKeys,
      },
      (signal) =>
        runOpenRouterHandoffChainScenario(
          { anthropic: anthropicDriver, openai: openaiDriver, gemini: geminiDriver },
          signal,
        ),
    ),
  );
  results.push(
    await runNegativeModelRow('openrouter', factory, OPENROUTER_BAD_MODEL, secretKeys),
  );
  return {
    results,
    crossLeg: {
      label: `openrouter:${options.openrouterGemini}`,
      driver: geminiDriver,
      maxOutputTokens: STANDARD_MAX_OUTPUT_TOKENS,
    },
  };
}

async function runOpenAiSuite(input: DirectSuiteInput): Promise<ProviderSuiteOutcome> {
  const { apiKey, modelId, compatOpenRouter, secretKeys } = input;
  if (compatOpenRouter) {
    console.log(
      `[COMPAT] openai :: routing openAiProvider via OpenRouter compat (${OPENROUTER_COMPAT_BASE_URL}/responses, model=${modelId})`,
    );
  }
  const factory = openAiProvider(
    {
      apiKey,
      ...(compatOpenRouter && { baseUrl: OPENROUTER_COMPAT_BASE_URL }),
    },
    { defaultPolicy: { store: false }, cachePerConversation: true },
  );
  const driver = factory.create(modelId);
  const results = await runModelSuite({
    provider: 'openai',
    family: 'openai',
    modelId,
    driver,
    compatOpenRouter,
    standardProviderOptions: { openai: { store: false, reasoning: { effort: 'low' } } },
    reasoningProviderOptions: {
      openai: { store: false, reasoning: { effort: 'low', summary: 'auto' } },
    },
    reasoningMaxOutputTokens: REASONING_MAX_OUTPUT_TOKENS,
    cacheProviderOptions: (cacheKey) => ({
      openai: { store: false, promptCacheKey: cacheKey, reasoning: { effort: 'low' } },
    }),
    secretKeys,
  });
  const badModel = compatOpenRouter ? OPENROUTER_BAD_MODEL : 'gpt-nonexistent-0000';
  results.push(await runNegativeModelRow('openai', factory, badModel, secretKeys));
  return {
    results,
    crossLeg: {
      label: compatOpenRouter ? `openai[compat]:${modelId}` : `openai:${modelId}`,
      driver,
      maxOutputTokens: STANDARD_MAX_OUTPUT_TOKENS,
      providerOptions: { openai: { store: false, reasoning: { effort: 'low' } } },
    },
  };
}

async function runAnthropicSuite(input: DirectSuiteInput): Promise<ProviderSuiteOutcome> {
  const { apiKey, modelId, compatOpenRouter, secretKeys } = input;
  if (compatOpenRouter) {
    console.log(
      `[COMPAT] anthropic :: routing anthropicProvider via OpenRouter compat (${OPENROUTER_COMPAT_BASE_URL}/messages, model=${modelId})`,
    );
  }
  const factory = anthropicProvider({
    apiKey,
    ...(compatOpenRouter && {
      baseUrl: OPENROUTER_COMPAT_BASE_URL,
      headers: { authorization: `Bearer ${apiKey}` },
    }),
  });
  const driver = factory.create(modelId);
  const results = await runModelSuite({
    provider: 'anthropic',
    family: 'anthropic',
    modelId,
    driver,
    isDirectAnthropic: true,
    compatOpenRouter,
    reasoningProviderOptions: {
      anthropic: {
        thinking: { type: 'adaptive', display: 'summarized' },
        effort: 'high',
      },
    },
    reasoningMaxOutputTokens: ANTHROPIC_THINKING_MAX_TOKENS,
    cacheProviderOptions: () => undefined,
    secretKeys,
  });
  const badModel = compatOpenRouter ? OPENROUTER_BAD_MODEL : 'claude-nonexistent-0000';
  results.push(await runNegativeModelRow('anthropic', factory, badModel, secretKeys));
  return {
    results,
    crossLeg: {
      label: compatOpenRouter ? `anthropic[compat]:${modelId}` : `anthropic:${modelId}`,
      driver,
      maxOutputTokens: STANDARD_MAX_OUTPUT_TOKENS,
    },
  };
}

async function main(): Promise<void> {
  if (process.env.STITCHKIT_LIVE_SMOKE !== '1') {
    console.error(`${REFUSAL_LINE}\n\n${USAGE_TEXT}`);
    process.exitCode = 1;
    return;
  }

  let options: CliOptions;
  try {
    options = parseCliOptions(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Invalid arguments: ${message}\n\n${USAGE_TEXT}`);
    process.exitCode = 1;
    return;
  }

  const openrouterKey = readEnvKey('OPENROUTER_API_KEY');
  const openaiKey = readEnvKey('OPENAI_API_KEY');
  const anthropicKey = readEnvKey('ANTHROPIC_API_KEY');
  const secretKeys = [openrouterKey, openaiKey, anthropicKey].filter(
    (value): value is string => value !== undefined,
  );
  const targets: ProviderTarget[] =
    options.provider === 'all'
      ? ['openrouter', 'openai', 'anthropic']
      : [options.provider];

  const startedAt = performance.now();
  const results: ScenarioResult[] = [];
  const crossLegs: CrossDriverLeg[] = [];
  let missingRequestedExplicitProvider = false;
  let openaiViaOpenRouter = false;
  let anthropicViaOpenRouter = false;

  for (const target of targets) {
    if (target === 'openrouter') {
      if (!openrouterKey) {
        results.push(unverifiedRow('openrouter', 'OPENROUTER_API_KEY'));
        if (options.provider === 'openrouter') missingRequestedExplicitProvider = true;
      } else {
        const outcome = await runOpenRouterSuite(openrouterKey, options, secretKeys);
        results.push(...outcome.results);
        crossLegs.push(outcome.crossLeg);
      }
      continue;
    }
    if (target === 'openai') {
      const plan = resolveCompatProviderPlan({
        directEnvName: 'OPENAI_API_KEY',
        directKey: openaiKey,
        openrouterKey,
        directModelId: options.openaiModel,
        compatModelId: options.openrouterOpenai,
        viaOpenrouter: options.viaOpenrouter,
      });
      if (plan.mode === 'unverified') {
        results.push(unverifiedRow('openai', plan.missingEnv));
        if (options.provider === 'openai') missingRequestedExplicitProvider = true;
      } else {
        const compatOpenRouter = plan.mode === 'compat-openrouter';
        if (compatOpenRouter) openaiViaOpenRouter = true;
        const outcome = await runOpenAiSuite({
          apiKey: plan.apiKey,
          modelId: plan.modelId,
          compatOpenRouter,
          secretKeys,
        });
        results.push(...outcome.results);
        crossLegs.push(outcome.crossLeg);
      }
      continue;
    }
    const plan = resolveCompatProviderPlan({
      directEnvName: 'ANTHROPIC_API_KEY',
      directKey: anthropicKey,
      openrouterKey,
      directModelId: options.anthropicModel,
      compatModelId: options.openrouterAnthropic,
      viaOpenrouter: options.viaOpenrouter,
    });
    if (plan.mode === 'unverified') {
      results.push(unverifiedRow('anthropic', plan.missingEnv));
      if (options.provider === 'anthropic') missingRequestedExplicitProvider = true;
    } else {
      const compatOpenRouter = plan.mode === 'compat-openrouter';
      if (compatOpenRouter) anthropicViaOpenRouter = true;
      const outcome = await runAnthropicSuite({
        apiKey: plan.apiKey,
        modelId: plan.modelId,
        compatOpenRouter,
        secretKeys,
      });
      results.push(...outcome.results);
      crossLegs.push(outcome.crossLeg);
    }
  }

  if (crossLegs.length >= 2) {
    results.push(
      await runTimedScenario(
        {
          provider: 'cross-driver',
          model: crossLegs.map((leg) => leg.label).join('->'),
          scenario: '7b-cross-driver-handoff',
          secretKeys,
        },
        (signal) => runCrossDriverHandoffScenario(crossLegs, signal),
      ),
    );
  }

  const compatBoundary: CompatBoundarySummary = {
    openaiViaOpenRouter,
    anthropicViaOpenRouter,
  };
  printSummaryTable(results, performance.now() - startedAt, compatBoundary);

  const executedCount = results.filter((r) => r.status !== 'UNVERIFIED').length;
  const failedCount = results.filter((r) => r.status === 'FAIL').length;
  if (failedCount > 0 || missingRequestedExplicitProvider || executedCount === 0) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
