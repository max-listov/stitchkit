import { describe, expect, test } from 'bun:test';
import { parseCliOptions, resolveCompatProviderPlan } from '../scripts/live-provider-smoke';

describe('live-provider-smoke CLI and OpenRouter compat plan', () => {
  test('parseCliOptions applies defaults and accepts both spaced and = flags', () => {
    expect(parseCliOptions([])).toEqual({
      provider: 'all',
      viaOpenrouter: false,
      openrouterOpenai: 'openai/gpt-5-mini',
      openrouterAnthropic: 'anthropic/claude-haiku-4.5',
      openrouterGemini: 'google/gemini-2.5-flash',
      openaiModel: 'gpt-5-mini',
      anthropicModel: 'claude-haiku-4-5',
    });

    expect(
      parseCliOptions([
        '--provider',
        'anthropic',
        '--via-openrouter=true',
        '--openrouter-anthropic=anthropic/claude-sonnet-4.5',
        '--anthropic-model',
        'claude-sonnet-4-5',
      ]),
    ).toMatchObject({
      provider: 'anthropic',
      viaOpenrouter: true,
      openrouterAnthropic: 'anthropic/claude-sonnet-4.5',
      anthropicModel: 'claude-sonnet-4-5',
    });

    expect(parseCliOptions(['--via-openrouter=false']).viaOpenrouter).toBe(false);
    expect(() => parseCliOptions(['--unknown-flag'])).toThrow('Unknown CLI flag');
    expect(() => parseCliOptions(['--provider'])).toThrow('Missing value for CLI flag');
    expect(() => parseCliOptions(['--via-openrouter=maybe'])).toThrow('Invalid boolean value');
  });

  test('resolveCompatProviderPlan routes direct, auto-compat, forced --via-openrouter, and unverified', () => {
    // 1. Direct key wins when --via-openrouter is false
    expect(
      resolveCompatProviderPlan({
        directEnvName: 'ANTHROPIC_API_KEY',
        directKey: 'sk-ant-direct',
        openrouterKey: 'sk-or-key',
        directModelId: 'claude-haiku-4-5',
        compatModelId: 'anthropic/claude-haiku-4.5',
        viaOpenrouter: false,
      }),
    ).toEqual({
      mode: 'direct',
      apiKey: 'sk-ant-direct',
      modelId: 'claude-haiku-4-5',
    });

    // 2. Absent direct key falls back to OpenRouter compat when OPENROUTER_API_KEY is present
    expect(
      resolveCompatProviderPlan({
        directEnvName: 'OPENAI_API_KEY',
        directKey: undefined,
        openrouterKey: 'sk-or-key',
        directModelId: 'gpt-5-mini',
        compatModelId: 'openai/gpt-5-mini',
        viaOpenrouter: false,
      }),
    ).toEqual({
      mode: 'compat-openrouter',
      apiKey: 'sk-or-key',
      modelId: 'openai/gpt-5-mini',
    });

    // 3. Forced --via-openrouter overrides direct key
    expect(
      resolveCompatProviderPlan({
        directEnvName: 'ANTHROPIC_API_KEY',
        directKey: 'sk-ant-direct',
        openrouterKey: 'sk-or-key',
        directModelId: 'claude-haiku-4-5',
        compatModelId: 'anthropic/claude-haiku-4.5',
        viaOpenrouter: true,
      }),
    ).toEqual({
      mode: 'compat-openrouter',
      apiKey: 'sk-or-key',
      modelId: 'anthropic/claude-haiku-4.5',
    });

    // 4. Forced --via-openrouter without OPENROUTER_API_KEY reports unverified even if directKey exists
    expect(
      resolveCompatProviderPlan({
        directEnvName: 'OPENAI_API_KEY',
        directKey: 'sk-openai-direct',
        openrouterKey: undefined,
        directModelId: 'gpt-5-mini',
        compatModelId: 'openai/gpt-5-mini',
        viaOpenrouter: true,
      }),
    ).toEqual({
      mode: 'unverified',
      missingEnv: 'OPENROUTER_API_KEY for --via-openrouter',
    });

    // 5. Neither key present reports unverified naming both direct and compat env vars
    expect(
      resolveCompatProviderPlan({
        directEnvName: 'ANTHROPIC_API_KEY',
        directKey: undefined,
        openrouterKey: undefined,
        directModelId: 'claude-haiku-4-5',
        compatModelId: 'anthropic/claude-haiku-4.5',
        viaOpenrouter: false,
      }),
    ).toEqual({
      mode: 'unverified',
      missingEnv: 'ANTHROPIC_API_KEY or OPENROUTER_API_KEY',
    });
  });
});
