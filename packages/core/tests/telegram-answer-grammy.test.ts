/** A growing answer over a real grammY client that already carries the budget of its token. */
import { describe, expect, test } from 'bun:test';
import { openTelegramAnswer } from '../src/entrypoints/telegram';
import { telegramAnswerCall } from '../src/entrypoints/telegram/grammy';
import { createManualClock } from '../src/entrypoints/testing';
import { botClient, OK } from './support/telegram-bot-client';
import { manualBudget } from './support/telegram-budget-clock';

const refused = {
  status: 429,
  body: {
    ok: false,
    error_code: 429,
    description: 'Too Many Requests: retry after 2',
    parameters: { retry_after: 2 },
  },
};

describe('openTelegramAnswer over a grammY client with telegramBudgetTransformer', () => {
  test('counts each message once and delivers it once', async () => {
    const clock = createManualClock();
    const { budget } = manualBudget(clock);
    const { api, calls } = botClient(clock, budget);
    const answer = openTelegramAnswer({
      call: telegramAnswerCall(api),
      budget,
      chatId: 7,
      render: (text) => [text],
    });
    const finished = answer.finish(['one', 'two']);
    await clock.until(() => calls.length === 2, { limitMs: 1_000, stepMs: 1 });
    expect(await finished).toEqual([1, 1]);
    expect(calls.map((call) => call.method)).toEqual(['sendMessage', 'sendMessage']);
    expect(budget.stats()).toMatchObject({ granted: 2, messages: 2 });
    // One interval between them, not two.
    expect(calls[1]?.at).toBeLessThan(2 * (1_000 / 24));
  });

  test('a refused message pauses its chat for the stated wait and is then delivered', async () => {
    const clock = createManualClock();
    const { budget } = manualBudget(clock);
    const { api, calls } = botClient(clock, budget, (call) =>
      call === 1 ? refused : OK,
    );
    const answer = openTelegramAnswer({
      call: telegramAnswerCall(api),
      budget,
      chatId: 7,
      render: (text) => [text],
    });
    const finished = answer.finish(['one']);
    await clock.until(() => calls.length === 2, { limitMs: 5_000, stepMs: 10 });
    expect(await finished).toEqual([1]);
    expect(calls[1]?.at).toBe(2_000);
    expect(budget.stats()).toMatchObject({ messages: 2 });
  });
});

describe('a budget inside the same budget', () => {
  test('a second send, another method and another chat are messages of their own', async () => {
    const clock = createManualClock();
    const { budget } = manualBudget(clock);
    const { api, calls } = botClient(clock, budget);
    const run = budget.run('sendMessage', { chat_id: 7 }, undefined, async () => {
      await api.sendMessage(8, 'another chat');
      await api.sendDice(7, '🎲');
      await api.sendMessage(7, 'this one');
      await api.sendMessage(7, 'a repeat');
    });
    await clock.until(() => calls.length === 4, { limitMs: 1_000, stepMs: 1 });
    await run;
    expect(budget.stats().messages).toBe(4);
  });
});
