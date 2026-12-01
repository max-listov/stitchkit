import { describe, expect, test } from 'bun:test';
import { readEnv } from '../src/env';

describe('the bot environment', () => {
  test('a missing or blank BOT_TOKEN says where the token comes from', () => {
    for (const source of [{}, { BOT_TOKEN: '' }]) {
      expect(() => readEnv(source)).toThrow(
        'Invalid configuration:\n  BOT_TOKEN is required — create a bot with @BotFather',
      );
    }
  });

  test('reads the blank optional values `cp .env.example .env` leaves as unset', () => {
    const env = readEnv({
      BOT_TOKEN: '1:token',
      LOG_LEVEL: '',
      DATABASE_PATH: '',
      OPERATOR_CHAT_ID: '',
      BOT_API_URL: '',
      BOT_API_FILES_ROOT: '',
    });
    expect(env).toEqual({
      BOT_TOKEN: '1:token',
      LOG_LEVEL: 'info',
      DATABASE_PATH: '.data/bot.sqlite',
    });
  });

  test('an invalid value is named with its variable', () => {
    expect(() => readEnv({ BOT_TOKEN: '1:token', LOG_LEVEL: 'loud' })).toThrow(
      'Invalid configuration:\n  LOG_LEVEL: ',
    );
  });
});
