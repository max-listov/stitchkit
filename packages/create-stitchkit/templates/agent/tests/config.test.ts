import { describe, expect, test } from 'bun:test';
import { readAgentConfig } from '../src/config';

describe('agent config', () => {
  test('requires only an OpenRouter credential and accepts an optional preferred model', () => {
    expect(readAgentConfig({ OPENROUTER_API_KEY: 'secret' })).toEqual({
      apiKey: 'secret',
    });
    expect(
      readAgentConfig({
        OPENROUTER_API_KEY: 'secret',
        OPENROUTER_MODEL: 'provider/model',
      }),
    ).toEqual({ apiKey: 'secret', preferredModelId: 'provider/model' });
  });

  test('reads the blank optional values `cp .env.example .env` leaves as unset', () => {
    const config = readAgentConfig({
      OPENROUTER_API_KEY: 'secret',
      OPENROUTER_MODEL: '',
    });
    expect(config).toEqual({ apiKey: 'secret' });
    expect(config.preferredModelId).toBeUndefined();
  });

  test('a missing or blank key names the variable and where to get one', () => {
    for (const environment of [{}, { OPENROUTER_API_KEY: '' }]) {
      expect(() => readAgentConfig(environment)).toThrow(
        'OPENROUTER_API_KEY is required — create a key at https://openrouter.ai/settings/keys',
      );
    }
  });
});
