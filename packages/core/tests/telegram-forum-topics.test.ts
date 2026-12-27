import { describe, expect, test } from 'bun:test';
import {
  classifyTelegramSendFailure,
  createTelegramForumTopic,
  editTelegramForumTopic,
  ensureTelegramForumTopic,
  getTelegramForumTopicIconStickers,
  resolveTelegramForumTopicIconId,
  TELEGRAM_FORUM_TOPIC_ICON_COLORS,
  TELEGRAM_FORUM_TOPIC_ICON_KEYS,
  TELEGRAM_FORUM_TOPIC_ICONS,
  TelegramBotApiError,
  type TelegramForumTopicIconColor,
  TelegramForumTopicIconColorSchema,
  TelegramForumTopicIconKeySchema,
  TelegramForumTopicIconStickerSchema,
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

describe('Telegram free forum topic icon catalog and resolver', () => {
  test('catalogs all 112 official free forum topic icons with unique keys, emojis and 19-digit customEmojiIds', () => {
    const entries = Object.entries(TELEGRAM_FORUM_TOPIC_ICONS);
    expect(entries).toHaveLength(112);
    expect(TELEGRAM_FORUM_TOPIC_ICON_KEYS).toHaveLength(112);

    const seenIds = new Set<string>();
    const seenNormalizedEmojis = new Set<string>();
    for (const [key, entry] of entries) {
      expect<string>(TelegramForumTopicIconKeySchema.parse(key)).toBe(key);
      expect(/^\d{19}$/u.test(entry.customEmojiId)).toBe(true);
      expect(seenIds.has(entry.customEmojiId)).toBe(false);
      seenIds.add(entry.customEmojiId);

      const normalizedEmoji = entry.emoji.replace(/\uFE0F/gu, '');
      expect(normalizedEmoji.length).toBeGreaterThan(0);
      expect(seenNormalizedEmojis.has(normalizedEmoji)).toBe(false);
      seenNormalizedEmojis.add(normalizedEmoji);

      // Round-trip resolution by key, raw emoji, variation-selector-stripped emoji, and numeric ID.
      expect(resolveTelegramForumTopicIconId(key)).toBe(entry.customEmojiId);
      expect(resolveTelegramForumTopicIconId(entry.emoji)).toBe(entry.customEmojiId);
      expect(resolveTelegramForumTopicIconId(normalizedEmoji)).toBe(entry.customEmojiId);
      expect(resolveTelegramForumTopicIconId(entry.customEmojiId)).toBe(
        entry.customEmojiId,
      );
    }

    expect(TelegramForumTopicIconKeySchema.safeParse('nonexistent-icon').success).toBe(
      false,
    );
  });

  test('resolves keys, emojis with and without U+FE0F, and raw numeric IDs while failing closed on invalid input', () => {
    expect(resolveTelegramForumTopicIconId('folder')).toBe('5357315181649076022');
    expect(resolveTelegramForumTopicIconId('megaphone')).toBe('5309984423003823246');
    expect(resolveTelegramForumTopicIconId('fire')).toBe('5312241539987020022');
    expect(resolveTelegramForumTopicIconId('double-alert')).toBe('5377498341074542641');
    expect(resolveTelegramForumTopicIconId('robot')).toBe('5309832892262654231');
    expect(resolveTelegramForumTopicIconId('check')).toBe('5237699328843200968');
    expect(resolveTelegramForumTopicIconId('star')).toBe('5235579393115438657');

    // Variation selector U+FE0F normalization works both directions.
    expect(resolveTelegramForumTopicIconId('⚡️')).toBe('5312016608254762256');
    expect(resolveTelegramForumTopicIconId('⚡')).toBe('5312016608254762256');
    expect(resolveTelegramForumTopicIconId('❗️')).toBe('5379748062124056162');
    expect(resolveTelegramForumTopicIconId('❗')).toBe('5379748062124056162');
    expect(resolveTelegramForumTopicIconId('🎙')).toBe('5377544228505134960');
    expect(resolveTelegramForumTopicIconId('🎙️')).toBe('5377544228505134960');
    expect(resolveTelegramForumTopicIconId('🏴‍☠️')).toBe('5386395194029515402');
    expect(resolveTelegramForumTopicIconId('🏴‍☠')).toBe('5386395194029515402');

    // Raw numeric custom_emoji_id passes through cleanly.
    expect(resolveTelegramForumTopicIconId('5368324170671202286')).toBe(
      '5368324170671202286',
    );

    // Fail-closed refusals.
    expect(() => resolveTelegramForumTopicIconId('')).toThrow(TypeError);
    expect(() => resolveTelegramForumTopicIconId('   ')).toThrow(TypeError);
    expect(() => resolveTelegramForumTopicIconId('not-a-valid-icon')).toThrow(RangeError);
    expect(() => resolveTelegramForumTopicIconId('🚀')).toThrow(RangeError);
    expect(() => resolveTelegramForumTopicIconId('__proto__')).toThrow(RangeError);
    expect(() => resolveTelegramForumTopicIconId('12345abc')).toThrow(RangeError);
  });

  test('getTelegramForumTopicIconStickers calls getForumTopicIconStickers through callTelegramBotApi and validates stickers', async () => {
    const seen: string[] = [];
    const budget = telegramOutboundBudget({ token: '700105:stickers' });
    const stickers = await getTelegramForumTopicIconStickers({
      token: '700105:stickers',
      apiRoot: 'https://bot-api.example.test',
      budget,
      lane: 'bulk',
      maxWaitMs: 5_000,
      signal: new AbortController().signal,
      fetch: async (url) => {
        seen.push(String(url));
        return Response.json({
          ok: true,
          result: [
            {
              file_id: 'CAACAgIAAxUAAW_folder',
              width: 512,
              height: 512,
              emoji: '📁',
              custom_emoji_id: '5357315181649076022',
            },
            {
              file_id: 'CAACAgIAAxUAAW_fire',
              width: 512,
              height: 512,
              emoji: '🔥',
              custom_emoji_id: '5312241539987020022',
            },
          ],
        });
      },
    });

    expect(seen).toEqual([
      'https://bot-api.example.test/bot700105:stickers/getForumTopicIconStickers',
    ]);
    expect(stickers.map((s) => TelegramForumTopicIconStickerSchema.parse(s))).toEqual([
      {
        emoji: '📁',
        customEmojiId: '5357315181649076022',
        fileId: 'CAACAgIAAxUAAW_folder',
        width: 512,
        height: 512,
      },
      {
        emoji: '🔥',
        customEmojiId: '5312241539987020022',
        fileId: 'CAACAgIAAxUAAW_fire',
        width: 512,
        height: 512,
      },
    ]);
  });

  test('createTelegramForumTopic and ensureTelegramForumTopic accept typed icon keys/emojis and refuse icon conflicts', async () => {
    const bodies: unknown[] = [];
    const created = await createTelegramForumTopic({
      token: '700106:icon-create',
      chatId: -100123,
      name: 'Incidents',
      icon: 'fire',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')));
        return topicResponse(101, 'Incidents', 7322096, '5312241539987020022');
      },
    });
    expect(created.iconCustomEmojiId).toBe('5312241539987020022');

    const store = memoryStore();
    const ensured = await ensureTelegramForumTopic({
      token: '700106:icon-create',
      chatId: -100123,
      key: 'releases',
      name: 'Releases',
      icon: '📣',
      store,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')));
        return topicResponse(102, 'Releases', 7322096, '5309984423003823246');
      },
    });
    expect(ensured.messageThreadId).toBe(102);
    expect(bodies).toEqual([
      {
        chat_id: -100123,
        name: 'Incidents',
        icon_custom_emoji_id: '5312241539987020022',
      },
      {
        chat_id: -100123,
        name: 'Releases',
        icon_custom_emoji_id: '5309984423003823246',
      },
    ]);

    // Passing both icon and iconCustomEmojiId fails closed before network.
    let called = false;
    await expect(
      createTelegramForumTopic({
        token: '700106:icon-create',
        chatId: -100123,
        name: 'Conflict',
        icon: 'folder',
        iconCustomEmojiId: '5357315181649076022',
        fetch: async () => {
          called = true;
          return topicResponse(1, 'Conflict');
        },
      }),
    ).rejects.toThrow(TypeError);
    expect(called).toBe(false);
  });

  test('editTelegramForumTopic updates name, icon, iconCustomEmojiId, or clearIcon and fails closed on invalid calls', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const budget = telegramOutboundBudget({ token: '700107:edit-topic' });
    const fetcher = async (url: string | URL, init?: RequestInit): Promise<Response> => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return Response.json({ ok: true, result: true });
    };

    const editedWithKey = await editTelegramForumTopic({
      token: '700107:edit-topic',
      chatId: -100456,
      messageThreadId: 55,
      name: '  Updated Alerts  ',
      icon: 'alert',
      apiRoot: 'https://bot-api.example.test',
      budget,
      lane: 'interactive',
      maxWaitMs: 5_000,
      signal: new AbortController().signal,
      fetch: fetcher,
    });
    expect(editedWithKey).toBe(true);

    const editedWithRawId = await editTelegramForumTopic({
      token: '700107:edit-topic',
      chatId: -100456,
      messageThreadId: 55,
      iconCustomEmojiId: '5357315181649076022',
      fetch: fetcher,
    });
    expect(editedWithRawId).toBe(true);

    const cleared = await editTelegramForumTopic({
      token: '700107:edit-topic',
      chatId: -100456,
      messageThreadId: 55,
      clearIcon: true,
      fetch: fetcher,
    });
    expect(cleared).toBe(true);

    expect(calls).toEqual([
      {
        url: 'https://bot-api.example.test/bot700107:edit-topic/editForumTopic',
        body: {
          chat_id: -100456,
          message_thread_id: 55,
          name: 'Updated Alerts',
          icon_custom_emoji_id: '5379748062124056162',
        },
      },
      {
        url: 'https://api.telegram.org/bot700107:edit-topic/editForumTopic',
        body: {
          chat_id: -100456,
          message_thread_id: 55,
          icon_custom_emoji_id: '5357315181649076022',
        },
      },
      {
        url: 'https://api.telegram.org/bot700107:edit-topic/editForumTopic',
        body: {
          chat_id: -100456,
          message_thread_id: 55,
          icon_custom_emoji_id: '',
        },
      },
    ]);

    // Fail-closed refusals before network.
    const beforeCount = calls.length;
    await expect(
      editTelegramForumTopic({
        token: '700107:edit-topic',
        chatId: -100456,
        messageThreadId: 55,
        fetch: fetcher,
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      editTelegramForumTopic({
        token: '700107:edit-topic',
        chatId: -100456,
        messageThreadId: 55,
        icon: 'fire',
        clearIcon: true,
        fetch: fetcher,
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      editTelegramForumTopic({
        token: '700107:edit-topic',
        chatId: -100456,
        messageThreadId: 0,
        name: 'Bad Thread',
        fetch: fetcher,
      }),
    ).rejects.toThrow(RangeError);
    expect(calls.length).toBe(beforeCount);
  });
});
