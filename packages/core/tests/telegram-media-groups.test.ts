import { describe, expect, test } from 'bun:test';
import {
  buildTelegramMediaGroupBatches,
  sendTelegramMediaGroups,
  TELEGRAM_MEDIA_GROUP_MAX_ITEMS,
  TELEGRAM_MEDIA_GROUP_MIN_ITEMS,
  type TelegramMediaGroupBatchMethod,
  type TelegramMediaGroupItem,
  telegramOutboundBudget,
} from '../src/entrypoints/telegram';

function jpegBytes(tag: string): Uint8Array {
  return new TextEncoder().encode(`jpeg:${tag}`);
}

describe('buildTelegramMediaGroupBatches', () => {
  test('routes a single attachment to its direct single-item Bot API method without field collisions', () => {
    const cases: Array<{
      readonly item: TelegramMediaGroupItem;
      readonly expectedMethod: TelegramMediaGroupBatchMethod;
      readonly expectedField: string;
    }> = [
      {
        item: {
          type: 'photo',
          media: {
            bytes: jpegBytes('p1'),
            filename: 'p1.jpg',
            contentType: 'image/jpeg',
          },
          hasSpoiler: true,
        },
        expectedMethod: 'sendPhoto',
        expectedField: 'photo',
      },
      {
        item: {
          type: 'video',
          media: { bytes: jpegBytes('v1'), filename: 'v1.mp4', contentType: 'video/mp4' },
          width: 1280,
          height: 720,
          duration: 12,
          supportsStreaming: true,
          startTimestamp: 3,
          thumbnail: {
            bytes: jpegBytes('t1'),
            filename: 'thumb.jpg',
            contentType: 'image/jpeg',
          },
          cover: {
            bytes: jpegBytes('c1'),
            filename: 'cover.jpg',
            contentType: 'image/jpeg',
          },
        },
        expectedMethod: 'sendVideo',
        expectedField: 'video',
      },
      {
        item: {
          type: 'document',
          media: 'AgACAgIAAxkBAAM',
          disableContentTypeDetection: true,
        },
        expectedMethod: 'sendDocument',
        expectedField: 'document',
      },
      {
        item: {
          type: 'audio',
          media: {
            bytes: jpegBytes('a1'),
            filename: 'track.mp3',
            contentType: 'audio/mpeg',
          },
          performer: 'Artist',
          title: 'Track',
          duration: 45,
        },
        expectedMethod: 'sendAudio',
        expectedField: 'audio',
      },
    ];

    for (const entry of cases) {
      const batches = buildTelegramMediaGroupBatches([entry.item], {
        chatId: -10042,
        caption: '<b>Hello</b>',
        parseMode: 'HTML',
        messageThreadId: 7,
        replyToMessageId: 99,
        disableNotification: true,
        protectContent: true,
      });
      expect(batches).toHaveLength(1);
      const batch = batches[0];
      expect(batch?.method).toBe(entry.expectedMethod);
      expect(batch?.itemCount).toBe(1);
      expect(batch?.params.chat_id).toBe(-10042);
      expect(batch?.params.caption).toBe('<b>Hello</b>');
      expect(batch?.params.parse_mode).toBe('HTML');
      expect(batch?.params.message_thread_id).toBe(7);
      expect(batch?.params.reply_parameters).toEqual({ message_id: 99 });
      expect(batch?.params.disable_notification).toBe(true);
      expect(batch?.params.protect_content).toBe(true);
      if (typeof entry.item.media === 'string') {
        expect(batch?.params[entry.expectedField]).toBe(entry.item.media);
        expect(batch?.files).toBeUndefined();
      } else {
        expect(batch?.params[entry.expectedField]).toBeUndefined();
        expect(batch?.files?.[entry.expectedField]).toBeDefined();
      }
    }
  });

  test('chunks 10, 11, and 25 items into sendMediaGroup batches of 2..10 plus a single-item tail when remainder is 1', () => {
    expect(TELEGRAM_MEDIA_GROUP_MIN_ITEMS).toBe(2);
    expect(TELEGRAM_MEDIA_GROUP_MAX_ITEMS).toBe(10);

    const makePhotos = (count: number): TelegramMediaGroupItem[] =>
      Array.from({ length: count }, (_, index) => ({
        type: 'photo' as const,
        media: {
          bytes: jpegBytes(`p${index}`),
          filename: `p${index}.jpg`,
          contentType: 'image/jpeg',
        },
      }));

    const ten = buildTelegramMediaGroupBatches(makePhotos(10), {
      chatId: 1001,
      caption: 'Album of 10',
      parseMode: 'HTML',
    });
    expect(ten.map((b) => [b.method, b.itemCount])).toEqual([['sendMediaGroup', 10]]);
    const firstMedia = ten[0]?.params.media;
    expect(Array.isArray(firstMedia)).toBe(true);
    if (Array.isArray(firstMedia)) {
      expect(firstMedia[0]).toMatchObject({
        type: 'photo',
        media: 'attach://media_0',
        caption: 'Album of 10',
        parse_mode: 'HTML',
      });
      expect(firstMedia[1]).toMatchObject({ type: 'photo', media: 'attach://media_1' });
      expect('caption' in firstMedia[1]).toBe(false);
    }
    expect(Object.keys(ten[0]?.files ?? {})).toHaveLength(10);

    const eleven = buildTelegramMediaGroupBatches(makePhotos(11), {
      chatId: 1001,
      caption: 'Eleven',
      replyToMessageId: 50,
    });
    expect(eleven.map((b) => [b.method, b.itemCount])).toEqual([
      ['sendMediaGroup', 10],
      ['sendPhoto', 1],
    ]);
    // Caption and reply_parameters land only on the first batch.
    expect(eleven[0]?.params.reply_parameters).toEqual({ message_id: 50 });
    expect(eleven[1]?.params.reply_parameters).toBeUndefined();
    expect(eleven[1]?.params.caption).toBeUndefined();

    const twentyFive = buildTelegramMediaGroupBatches(makePhotos(25), {
      chatId: 1001,
    });
    expect(twentyFive.map((b) => [b.method, b.itemCount])).toEqual([
      ['sendMediaGroup', 10],
      ['sendMediaGroup', 10],
      ['sendMediaGroup', 5],
    ]);

    const customMax = buildTelegramMediaGroupBatches(makePhotos(5), {
      chatId: 1001,
      maxBatchSize: 3,
    });
    expect(customMax.map((b) => [b.method, b.itemCount])).toEqual([
      ['sendMediaGroup', 3],
      ['sendMediaGroup', 2],
    ]);
  });

  test('wires attach:// keys for video thumbnail and cover inside sendMediaGroup batches', () => {
    const batches = buildTelegramMediaGroupBatches(
      [
        {
          type: 'video',
          media: { bytes: jpegBytes('v0'), filename: 'v0.mp4', contentType: 'video/mp4' },
          thumbnail: {
            bytes: jpegBytes('t0'),
            filename: 't0.jpg',
            contentType: 'image/jpeg',
          },
          cover: {
            bytes: jpegBytes('c0'),
            filename: 'c0.jpg',
            contentType: 'image/jpeg',
          },
          width: 1920,
          height: 1080,
          duration: 30,
          supportsStreaming: true,
        },
        {
          type: 'photo',
          media: 'existing_file_id_1',
        },
      ],
      { chatId: 2002, caption: 'Mixed visual album' },
    );
    expect(batches).toHaveLength(1);
    const batch = batches[0];
    expect(batch?.method).toBe('sendMediaGroup');
    expect(batch?.params.media).toEqual([
      {
        type: 'video',
        media: 'attach://media_0',
        thumbnail: 'attach://thumb_0',
        cover: 'attach://cover_0',
        width: 1920,
        height: 1080,
        duration: 30,
        supports_streaming: true,
        caption: 'Mixed visual album',
      },
      {
        type: 'photo',
        media: 'existing_file_id_1',
      },
    ]);
    expect(Object.keys(batch?.files ?? {}).sort()).toEqual([
      'cover_0',
      'media_0',
      'thumb_0',
    ]);
  });

  test('refuses empty items, invalid maxBatchSize, and incompatible album kinds', () => {
    expect(() => buildTelegramMediaGroupBatches([], { chatId: 1 })).toThrow(RangeError);
    expect(() =>
      buildTelegramMediaGroupBatches(
        [
          { type: 'photo', media: 'id1' },
          { type: 'photo', media: 'id2' },
        ],
        { chatId: 1, maxBatchSize: 1 },
      ),
    ).toThrow(RangeError);
    expect(() =>
      buildTelegramMediaGroupBatches(
        [
          { type: 'photo', media: 'id1' },
          { type: 'photo', media: 'id2' },
        ],
        { chatId: 1, maxBatchSize: 11 },
      ),
    ).toThrow(RangeError);
    expect(() =>
      buildTelegramMediaGroupBatches(
        [
          { type: 'photo', media: 'id1' },
          { type: 'document', media: 'id2' },
        ],
        { chatId: 1 },
      ),
    ).toThrow(TypeError);
    expect(() =>
      buildTelegramMediaGroupBatches(
        [
          { type: 'audio', media: 'id1' },
          { type: 'video', media: 'id2' },
        ],
        { chatId: 1 },
      ),
    ).toThrow(TypeError);
  });
});

describe('sendTelegramMediaGroups', () => {
  test('sends multipart albums and trailing single item through callTelegramBotApi + telegramOutboundBudget', async () => {
    const calls: Array<{ url: string; method: string; isFormData: boolean }> = [];
    let nextMessageId = 100;
    const budget = telegramOutboundBudget({
      token: '700200:media-group-send-test',
      messagesPerSecond: 1000,
    });
    const items: TelegramMediaGroupItem[] = Array.from({ length: 11 }, (_, index) => ({
      type: 'photo' as const,
      media: {
        bytes: jpegBytes(`img-${index}`),
        filename: `img-${index}.jpg`,
        contentType: 'image/jpeg',
      },
    }));

    const result = await sendTelegramMediaGroups({
      token: '700200:media-group-send-test',
      chatId: -100500,
      items,
      caption: 'Gallery',
      parseMode: 'HTML',
      messageThreadId: 12,
      replyToMessageId: 34,
      disableNotification: true,
      protectContent: false,
      maxBatchSize: 10,
      apiRoot: 'https://bot-api.example.test',
      budget,
      lane: 'bulk',
      maxWaitMs: 5_000,
      signal: new AbortController().signal,
      fetch: async (url, init) => {
        const urlStr = String(url);
        const method = urlStr.split('/').at(-1) ?? '';
        calls.push({
          url: urlStr,
          method,
          isFormData: init?.body instanceof FormData,
        });
        if (method === 'sendMediaGroup') {
          const messages = Array.from({ length: 10 }, () => ({
            message_id: nextMessageId++,
          }));
          return Response.json({ ok: true, result: messages });
        }
        return Response.json({ ok: true, result: { message_id: nextMessageId++ } });
      },
    });

    expect(calls).toEqual([
      {
        url: 'https://bot-api.example.test/bot700200:media-group-send-test/sendMediaGroup',
        method: 'sendMediaGroup',
        isFormData: true,
      },
      {
        url: 'https://bot-api.example.test/bot700200:media-group-send-test/sendPhoto',
        method: 'sendPhoto',
        isFormData: true,
      },
    ]);
    expect(result.batches).toHaveLength(2);
    expect(result.messageIds).toEqual([
      100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110,
    ]);
  });
});
