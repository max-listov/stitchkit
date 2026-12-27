import { describe, expect, test } from 'bun:test';
import {
  classifyTelegramSendFailure,
  createTelegramForumTopic,
  ensureTelegramForumTopic,
  TELEGRAM_FORUM_TOPIC_ICON_COLORS,
  TelegramBotApiError,
  type TelegramForumTopicIconColor,
  TelegramForumTopicIconColorSchema,
  TelegramForumTopicSchema,
  type TelegramForumTopicStore,
  telegramOutboundBudget,
  validateTelegramForumTopicName,
} from '../src/entrypoints/telegram';

function topicResponse(
  message_thread_id: number,
  name: string,
  icon_color: TelegramForumTopicIconColor = 7322096,
  icon_custom_emoji_id?: string,
): Response {
  return Response.json({
    ok: true,
    result: {
      message_thread_id,
      name,
      icon_color,
      ...(icon_custom_emoji_id !== undefined && { icon_custom_emoji_id }),
    },
  });
}

function memoryStore(initial?: Record<string, number>): TelegramForumTopicStore & {
  readonly data: Map<string, number>;
  readonly deleteCalls: string[];
} {
  const data = new Map<string, number>(Object.entries(initial ?? {}));
  const deleteCalls: string[] = [];
  return {
    data,
    deleteCalls,
    get: (chatId, key) => data.get(`${chatId}:${key}`),
    set: (chatId, key, threadId) => {
      data.set(`${chatId}:${key}`, threadId);
    },
    delete: (chatId, key) => {
      const composite = `${chatId}:${key}`;
      deleteCalls.push(composite);
      data.delete(composite);
    },
  };
}

describe('Telegram forum topic constants and validation', () => {
  test('exposes the six official Telegram forum topic icon colors and validates them strictly', () => {
    expect(TELEGRAM_FORUM_TOPIC_ICON_COLORS).toEqual([
      7322096, 16766590, 13338331, 9367192, 16749490, 16478047,
    ]);
    for (const color of TELEGRAM_FORUM_TOPIC_ICON_COLORS) {
      expect(TelegramForumTopicIconColorSchema.parse(color)).toBe(color);
    }
    expect(TelegramForumTopicIconColorSchema.safeParse(123456).success).toBe(false);
    expect(TelegramForumTopicIconColorSchema.safeParse(0).success).toBe(false);
  });

  test('validates forum topic names between 1 and 128 characters', () => {
    expect(validateTelegramForumTopicName('  Alerts  ')).toBe('Alerts');
    expect(validateTelegramForumTopicName('a'.repeat(128))).toBe('a'.repeat(128));
    expect(() => validateTelegramForumTopicName('')).toThrow(RangeError);
    expect(() => validateTelegramForumTopicName('   ')).toThrow(RangeError);
    expect(() => validateTelegramForumTopicName('a'.repeat(129))).toThrow(RangeError);
  });
});

describe('createTelegramForumTopic', () => {
  test('calls createForumTopic through callTelegramBotApi + telegramOutboundBudget with validated payload', async () => {
    const seen: Array<{ url: string; body: unknown }> = [];
    const budget = telegramOutboundBudget({
      token: '700100:forum-topic-create-test',
    });
    const topic = await createTelegramForumTopic({
      token: '700100:forum-topic-create-test',
      chatId: -1001234567890,
      name: '  Production Alerts  ',
      iconColor: 16766590,
      iconCustomEmojiId: '5368324170671202286',
      apiRoot: 'https://bot-api.example.test',
      budget,
      lane: 'bulk',
      maxWaitMs: 5_000,
      signal: new AbortController().signal,
      fetch: async (url, init) => {
        seen.push({
          url: String(url),
          body: JSON.parse(String(init?.body ?? '{}')),
        });
        return topicResponse(42, 'Production Alerts', 16766590, '5368324170671202286');
      },
    });

    expect(TelegramForumTopicSchema.parse(topic)).toEqual({
      messageThreadId: 42,
      name: 'Production Alerts',
      iconColor: 16766590,
      iconCustomEmojiId: '5368324170671202286',
    });
    expect(seen).toEqual([
      {
        url: 'https://bot-api.example.test/bot700100:forum-topic-create-test/createForumTopic',
        body: {
          chat_id: -1001234567890,
          name: 'Production Alerts',
          icon_color: 16766590,
          icon_custom_emoji_id: '5368324170671202286',
        },
      },
    ]);
  });

  test('refuses invalid topic name, iconColor, or blank iconCustomEmojiId before any network call', async () => {
    let calls = 0;
    const countingFetch = async () => {
      calls += 1;
      return topicResponse(1, 'ok');
    };

    await expect(
      createTelegramForumTopic({
        token: '700101:invalid-args',
        chatId: -1001,
        name: '   ',
        fetch: countingFetch,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      createTelegramForumTopic({
        token: '700101:invalid-args',
        chatId: -1001,
        name: 'Valid',
        // @ts-expect-error — invalid color must fail runtime validation too
        iconColor: 999999,
        fetch: countingFetch,
      }),
    ).rejects.toThrow();
    await expect(
      createTelegramForumTopic({
        token: '700101:invalid-args',
        chatId: -1001,
        name: 'Valid',
        iconCustomEmojiId: '   ',
        fetch: countingFetch,
      }),
    ).rejects.toThrow(TypeError);
    expect(calls).toBe(0);
  });
});

describe('ensureTelegramForumTopic', () => {
  test('coalesces concurrent calls for the same (chatId, key) into one createForumTopic and preserves existing topic without renaming', async () => {
    const store = memoryStore();
    let apiCalls = 0;
    let releaseCreate: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const fetcher = (_url: string | URL): Promise<Response> => {
      apiCalls += 1;
      return new Promise<Response>((resolve) => {
        releaseCreate = () => resolve(topicResponse(77, 'Alerts', 13338331));
        markStarted?.();
      });
    };

    const budget = telegramOutboundBudget({ token: '700102:single-flight' });
    const callA = ensureTelegramForumTopic({
      token: '700102:single-flight',
      chatId: -100999,
      key: 'alerts',
      name: 'Alerts',
      iconColor: 13338331,
      iconCustomEmojiId: '5368324170671202286',
      apiRoot: 'https://bot-api.example.test',
      budget,
      lane: 'interactive',
      maxWaitMs: 5_000,
      store,
      fetch: fetcher,
    });
    const callB = ensureTelegramForumTopic({
      token: '700102:single-flight',
      chatId: -100999,
      key: 'alerts',
      name: 'Alerts',
      iconColor: 13338331,
      iconCustomEmojiId: '5368324170671202286',
      apiRoot: 'https://bot-api.example.test',
      budget,
      lane: 'interactive',
      maxWaitMs: 5_000,
      store,
      fetch: fetcher,
    });

    await started;
    expect(apiCalls).toBe(1);
    releaseCreate?.();

    const [resA, resB] = await Promise.all([callA, callB]);
    expect(apiCalls).toBe(1);
    expect(resA.messageThreadId).toBe(77);
    expect(resB.messageThreadId).toBe(77);
    expect(resA.created).toBe(true);
    expect(resB.created).toBe(true);
    expect(store.data.get('-100999:alerts')).toBe(77);

    // Subsequent call with a different name/icon keeps the stored thread id untouched (owner may have renamed it).
    const existing = await ensureTelegramForumTopic({
      token: '700102:single-flight',
      chatId: -100999,
      key: 'alerts',
      name: 'Different Desired Name',
      iconColor: 9367192,
      store,
      fetch: async () => {
        apiCalls += 1;
        return topicResponse(999, 'Should Not Run');
      },
    });
    expect(apiCalls).toBe(1);
    expect(existing).toEqual({ messageThreadId: 77, created: false });
  });

  test('recovers cleanly from thread-not-found via replaceThreadId without marking the chat unreachable or creating duplicates', async () => {
    const store = memoryStore({ '-100555:deploy': 42 });
    const sendFailure = classifyTelegramSendFailure(
      new TelegramBotApiError('sendMessage', {
        error_code: 400,
        description: 'Bad Request: message thread not found',
      }),
    );
    expect(sendFailure).toMatchObject({
      reason: 'thread-not-found',
      retryable: false,
      recipientUnreachable: false,
      evidence: 'description',
    });

    let apiCalls = 0;
    let releaseCreate: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const fetcher = (): Promise<Response> => {
      apiCalls += 1;
      return new Promise<Response>((resolve) => {
        releaseCreate = () => resolve(topicResponse(88, 'Deploys', 7322096));
        markStarted?.();
      });
    };

    // Two concurrent recoveries for the same deleted thread 42 trigger exactly one createForumTopic.
    const r1 = ensureTelegramForumTopic({
      token: '700103:recover-lost-topic',
      chatId: -100555,
      key: 'deploy',
      name: 'Deploys',
      replaceThreadId: 42,
      store,
      fetch: fetcher,
    });
    const r2 = ensureTelegramForumTopic({
      token: '700103:recover-lost-topic',
      chatId: -100555,
      key: 'deploy',
      name: 'Deploys',
      replaceThreadId: 42,
      store,
      fetch: fetcher,
    });

    await started;
    releaseCreate?.();
    const [a, b] = await Promise.all([r1, r2]);
    expect(apiCalls).toBe(1);
    expect(a.messageThreadId).toBe(88);
    expect(b.messageThreadId).toBe(88);
    expect(store.deleteCalls).toEqual(['-100555:deploy']);
    expect(store.data.get('-100555:deploy')).toBe(88);

    // A late third recovery carrying stale replaceThreadId: 42 sees 88 in store and does NOT recreate.
    const late = await ensureTelegramForumTopic({
      token: '700103:recover-lost-topic',
      chatId: -100555,
      key: 'deploy',
      name: 'Deploys',
      replaceThreadId: 42,
      store,
      fetch: async () => {
        apiCalls += 1;
        return topicResponse(100, 'Duplicate');
      },
    });
    expect(apiCalls).toBe(1);
    expect(late).toEqual({ messageThreadId: 88, created: false });
  });

  test('isolates caller AbortSignal while another waiter shares the in-flight creation', async () => {
    const store = memoryStore();
    let upstreamAborted = false;
    let releaseCreate: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const fetcher = (_url: string | URL, init?: RequestInit): Promise<Response> =>
      new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            upstreamAborted = true;
            reject(init.signal?.reason);
          },
          { once: true },
        );
        releaseCreate = () => resolve(topicResponse(55, 'Ops'));
        markStarted?.();
      });

    const abortA = new AbortController();
    const pA = ensureTelegramForumTopic({
      token: '700104:abort-isolation',
      chatId: -100777,
      key: 'ops',
      name: 'Ops',
      store,
      signal: abortA.signal,
      fetch: fetcher,
    });
    const pB = ensureTelegramForumTopic({
      token: '700104:abort-isolation',
      chatId: -100777,
      key: 'ops',
      name: 'Ops',
      store,
      fetch: fetcher,
    });

    await started;
    abortA.abort(new Error('caller-a-aborted'));
    await expect(pA).rejects.toThrow('caller-a-aborted');
    expect(upstreamAborted).toBe(false);

    releaseCreate?.();
    const resB = await pB;
    expect(resB.messageThreadId).toBe(55);
    expect(store.data.get('-100777:ops')).toBe(55);
  });
});
