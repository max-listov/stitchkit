/**
 * Shared widgets over a real grammY client with the outbound budget as its one
 * transformer: `is_shared` on a send, `sendSharedWidget` and
 * `editSharedWidgetData`, what each costs in the token budget, and the
 * `shared_widget_query` a forwarded shared widget sends. The type checks at the
 * end hold the hand-written parameter types to the installed grammY's own.
 */
import { describe, expect, test } from 'bun:test';
import type { RawApi } from 'grammy';
import { ZodError } from 'zod';
import {
  parseTelegramSharedWidgetQuery,
  TelegramNotDispatchedError,
} from '../src/entrypoints/telegram';
import {
  type TelegramAnswerWidgetQueryParams,
  type TelegramEditSharedWidgetDataParams,
  type TelegramSendSharedWidgetParams,
  type TelegramSendWidgetParams,
  telegramWidgetApi,
} from '../src/entrypoints/telegram/grammy';
import { createManualClock } from '../src/entrypoints/testing';
import { type BotApiAnswer, botClient } from './support/telegram-bot-client';
import { manualBudget } from './support/telegram-budget-clock';

function sharedMessage(widgetId: string | undefined) {
  return {
    message_id: 8,
    date: 1_794_547_507,
    chat: { id: 42, type: 'private', first_name: 'Fixture' },
    widget: { html: '<p>shared</p>', public_data: '{}', id: widgetId },
  };
}

function ok(result: unknown): BotApiAnswer {
  return { status: 200, body: { ok: true, result } };
}

function sharedClient(answers: Record<string, BotApiAnswer> = {}) {
  const clock = createManualClock();
  const { budget } = manualBudget(clock, { messagesPerSecond: 10 });
  const defaults: Record<string, BotApiAnswer> = {
    sendWidget: ok(sharedMessage('shared-1')),
    sendSharedWidget: ok(sharedMessage('shared-1')),
    editSharedWidgetData: ok(true),
    sendMessage: ok({ message_id: 1 }),
  };
  const { api, calls } = botClient(
    clock,
    budget,
    (_call, method) => answers[method] ?? defaults[method] ?? ok(true),
  );
  return { clock, budget, api, calls, widgets: telegramWidgetApi(api) };
}

function expectUnknownOutcome(failure: unknown): void {
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(ZodError);
  expect(failure).not.toBeInstanceOf(TelegramNotDispatchedError);
  expect(Reflect.get(Object(failure), 'cause')).toBeInstanceOf(ZodError);
  expect(String(Reflect.get(Object(failure), 'message'))).toContain('outcome is unknown');
}

describe('sendWidget with is_shared', () => {
  test('sends is_shared, spends one message and returns the shared widget id', async () => {
    const { widgets, calls, budget } = sharedClient();
    const message = await widgets.sendWidget({
      chat_id: 42,
      html: '<p>shared</p>',
      public_data: '{}',
      is_shared: true,
    });
    expect(calls.map((call) => [call.method, call.payload])).toEqual([
      [
        'sendWidget',
        { chat_id: 42, html: '<p>shared</p>', public_data: '{}', is_shared: true },
      ],
    ]);
    expect(message.widget.id).toBe('shared-1');
    expect(budget.stats()).toMatchObject({ granted: 1, messages: 1 });
  });

  test('an answer without the shared widget id is an unknown outcome, sent once', async () => {
    const { widgets, calls } = sharedClient({ sendWidget: ok(sharedMessage(undefined)) });
    const failure = await widgets
      .sendWidget({ chat_id: 42, html: '<p>shared</p>', is_shared: true })
      .catch((error: unknown) => error);
    expectUnknownOutcome(failure);
    expect(calls).toHaveLength(1);
  });

  test('the guide example compiles: the shared send types widget.id as a string', async () => {
    const { widgets, calls, clock } = sharedClient();
    const chat_id = 42;
    const other = 43;
    const html = '<p>board</p>';
    const board = '{"board":1}';
    const seat = '{"seat":"x"}';
    const next = '{"board":2}';
    const guide = async (): Promise<string> => {
      // The example of docs/guide/telegram.md, "Shared widgets", as formatted here; `bun x tsc`
      // refuses it if `widget.id` of a shared send is not typed as a string.
      const first = await widgets.sendWidget({
        chat_id,
        html,
        public_data: board,
        is_shared: true,
      });
      const widget_id = first.widget.id;
      await widgets.sendSharedWidget({ chat_id: other, widget_id, chat_data: seat });
      await widgets.editSharedWidgetData({
        widget_id,
        public_data: next,
        cache_time: 10,
      });
      return widget_id;
    };
    let settled = false;
    const done = guide().finally(() => {
      settled = true;
    });
    while (!settled) await clock.advance(100);
    expect(await done).toBe('shared-1');
    expect(calls.map((call) => call.method)).toEqual([
      'sendWidget',
      'sendSharedWidget',
      'editSharedWidgetData',
    ]);
  });

  test('is_shared is read once, with the rest of the payload', async () => {
    const { widgets, calls } = sharedClient({ sendWidget: ok(sharedMessage(undefined)) });
    let reads = 0;
    const params = {
      chat_id: 42,
      html: '<p>shared</p>',
      get is_shared(): boolean {
        reads += 1;
        return reads === 1;
      },
    };
    const failure = await widgets.sendWidget(params).catch((error: unknown) => error);
    expectUnknownOutcome(failure);
    expect(reads).toBe(1);
    expect(calls.map((call) => call.payload)).toEqual([
      { chat_id: 42, html: '<p>shared</p>', is_shared: true },
    ]);
  });

  test('without is_shared an answer without an id is an ordinary widget message', async () => {
    const { widgets } = sharedClient({ sendWidget: ok(sharedMessage(undefined)) });
    const message = await widgets.sendWidget({ chat_id: 42, html: '<p>w</p>' });
    expect(message.widget.id).toBeUndefined();
  });
});

describe('sendSharedWidget', () => {
  test('waits for its slot in the shared token schedule and costs one message', async () => {
    const { widgets, api, calls, clock, budget } = sharedClient();
    await api.sendMessage(1, 'first');
    const shared = widgets.sendSharedWidget({
      chat_id: 42,
      widget_id: 'shared-1',
      chat_data: '',
      caption: undefined,
    });
    await clock.advance(99);
    expect(calls.map((call) => call.method)).toEqual(['sendMessage']);
    await clock.advance(1);
    const message = await shared;
    expect(calls.map((call) => [call.method, call.at, call.payload])).toEqual([
      ['sendMessage', 0, { chat_id: 1, text: 'first' }],
      ['sendSharedWidget', 100, { chat_id: 42, widget_id: 'shared-1', chat_data: '' }],
    ]);
    expect(message.widget.id).toBe('shared-1');
    expect(budget.stats()).toMatchObject({ granted: 2, messages: 2 });
    expect(clock.pending()).toBe(0);
  });

  test('widget_id is read once: the answer is checked against the id that was sent', async () => {
    const { widgets, calls } = sharedClient();
    let reads = 0;
    const params = {
      chat_id: 42,
      get widget_id(): string {
        reads += 1;
        return reads === 1 ? 'shared-1' : 'another-widget';
      },
    };
    const message = await widgets.sendSharedWidget(params);
    expect(message.widget.id).toBe('shared-1');
    expect(reads).toBe(1);
    expect(calls.map((call) => call.payload)).toEqual([
      { chat_id: 42, widget_id: 'shared-1' },
    ]);
  });

  test('an answer carrying another widget is an unknown outcome, sent once', async () => {
    const { widgets, calls } = sharedClient({
      sendSharedWidget: ok(sharedMessage('another-widget')),
    });
    const failure = await widgets
      .sendSharedWidget({ chat_id: 42, widget_id: 'shared-1' })
      .catch((error: unknown) => error);
    expectUnknownOutcome(failure);
    expect(calls).toHaveLength(1);
  });
});

describe('editSharedWidgetData', () => {
  test('passes while the token is paused, spends no message and sends cache_time', async () => {
    const { widgets, api, calls, budget, clock } = sharedClient();
    budget.pause(60_000);
    const held = api.sendMessage(1, 'held');
    await widgets.editSharedWidgetData({
      widget_id: 'shared-1',
      public_data: '{"v":2}',
      cache_time: 5,
    });
    await widgets.editSharedWidgetData({ widget_id: 'shared-1', public_data: '' });
    expect(calls.map((call) => [call.method, call.payload])).toEqual([
      [
        'editSharedWidgetData',
        { widget_id: 'shared-1', public_data: '{"v":2}', cache_time: 5 },
      ],
      ['editSharedWidgetData', { widget_id: 'shared-1', public_data: '' }],
    ]);
    expect(budget.stats()).toMatchObject({ messages: 0 });
    await clock.advance(60_000);
    await held;
    expect(calls.at(-1)?.method).toBe('sendMessage');
  });

  test('an answer Telegram does not confirm is an unknown outcome', async () => {
    const { widgets, calls } = sharedClient({ editSharedWidgetData: ok(false) });
    const failure = await widgets
      .editSharedWidgetData({ widget_id: 'shared-1', public_data: '{}' })
      .catch((error: unknown) => error);
    expectUnknownOutcome(failure);
    expect(calls).toHaveLength(1);
  });
});

describe('shared widget input refused before the network', () => {
  const cases: {
    name: string;
    run: (w: ReturnType<typeof sharedClient>['widgets']) => Promise<unknown>;
  }[] = [
    {
      name: 'is_shared that is not a boolean',
      run: (w) =>
        Reflect.apply(w.sendWidget, w, [
          { chat_id: 1, html: '<p>s</p>', is_shared: 'yes' },
        ]),
    },
    {
      name: 'an empty widget_id on a send',
      run: (w) => w.sendSharedWidget({ chat_id: 1, widget_id: '' }),
    },
    {
      name: 'chat_data one byte over on a shared send',
      run: (w) =>
        w.sendSharedWidget({ chat_id: 1, widget_id: 's', chat_data: 'x'.repeat(1_025) }),
    },
    {
      name: 'an empty widget_id on an edit',
      run: (w) => w.editSharedWidgetData({ widget_id: '', public_data: '' }),
    },
    {
      name: 'public_data one byte over on a shared edit',
      run: (w) =>
        w.editSharedWidgetData({ widget_id: 's', public_data: 'x'.repeat(1_025) }),
    },
    {
      name: 'a shared edit without public_data',
      run: (w) => Reflect.apply(w.editSharedWidgetData, w, [{ widget_id: 's' }]),
    },
    {
      name: 'cache_time below 5 seconds',
      run: (w) =>
        w.editSharedWidgetData({ widget_id: 's', public_data: '', cache_time: 4 }),
    },
    {
      name: 'cache_time above an hour',
      run: (w) =>
        w.editSharedWidgetData({ widget_id: 's', public_data: '', cache_time: 3_601 }),
    },
  ];

  for (const { name, run } of cases) {
    test(`${name}: ZodError, nothing sent, nothing spent`, async () => {
      const { widgets, calls, budget } = sharedClient();
      const failure = await run(widgets).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ZodError);
      expect(calls).toHaveLength(0);
      expect(budget.stats()).toMatchObject({ granted: 0, messages: 0 });
    });
  }

  test('an aborted signal sends neither shared method', async () => {
    const { widgets, calls } = sharedClient();
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    const { signal } = controller;
    const failures = await Promise.all([
      widgets
        .sendSharedWidget({ chat_id: 1, widget_id: 's' }, { signal })
        .catch((error: unknown) => error),
      widgets
        .editSharedWidgetData({ widget_id: 's', public_data: '' }, { signal })
        .catch((error: unknown) => error),
    ]);
    for (const failure of failures)
      expect(failure).toBeInstanceOf(TelegramNotDispatchedError);
    expect(calls).toHaveLength(0);
  });
});

describe('parseTelegramSharedWidgetQuery', () => {
  const QUERY = {
    id: 'shared-query-1',
    from: { id: 42, is_bot: false, first_name: 'Fixture' },
    type: { type: 'data' },
    data: 'r',
    widget_id: 'shared-1',
  };

  test('reads a query from a forwarded shared widget', () => {
    const parsed = parseTelegramSharedWidgetQuery(QUERY);
    expect(parsed && 'query' in parsed ? parsed.query : undefined).toEqual({
      ...QUERY,
      type: { type: 'data' },
    });
  });

  test('a query without its widget id still yields the id to refuse it with', () => {
    const { widget_id: _, ...withoutWidget } = QUERY;
    const parsed = parseTelegramSharedWidgetQuery(withoutWidget);
    expect(parsed && 'id' in parsed ? parsed.id : undefined).toBe('shared-query-1');
    expect(parsed && 'error' in parsed ? parsed.error : undefined).toBeInstanceOf(
      ZodError,
    );
    expect(parseTelegramSharedWidgetQuery({ widget_id: 'shared-1' })).toBeUndefined();
  });
});

/** Compiles only when both key sets are the same: nothing on either side is missing from the other. */
function sameKeys<_Difference extends [never, never]>(): true {
  return true;
}
type KeyDifference<Left, Right> = [
  Exclude<keyof Left, keyof Right>,
  Exclude<keyof Right, keyof Left>,
];
/** Compiles only when grammY's arguments fit the hand-written type, field by field. */
function fits<Ours, _Theirs extends Ours>(): true {
  return true;
}
type Args<Method extends keyof RawApi> = Parameters<RawApi[Method]>[0];

describe('the hand-written parameter types against the installed grammY', () => {
  test('name the same fields, and every grammY argument fits', () => {
    expect([
      sameKeys<KeyDifference<TelegramSendWidgetParams, Args<'sendWidget'>>>(),
      sameKeys<KeyDifference<TelegramSendSharedWidgetParams, Args<'sendSharedWidget'>>>(),
      sameKeys<
        KeyDifference<TelegramEditSharedWidgetDataParams, Args<'editSharedWidgetData'>>
      >(),
      sameKeys<
        KeyDifference<TelegramAnswerWidgetQueryParams, Args<'answerWidgetQuery'>>
      >(),
      fits<TelegramSendWidgetParams, Args<'sendWidget'>>(),
      fits<TelegramSendSharedWidgetParams, Args<'sendSharedWidget'>>(),
      fits<TelegramEditSharedWidgetDataParams, Args<'editSharedWidgetData'>>(),
      fits<TelegramAnswerWidgetQueryParams, Args<'answerWidgetQuery'>>(),
    ]).toEqual(Array(8).fill(true));
  });
});
