import { describe, expect, test } from 'bun:test';
import {
  openTelegramAnswer,
  type TelegramAnswerCall,
  type TelegramAnswerMessage,
  TelegramBotApiError,
  telegramDraftId,
  telegramOutboundBudget,
} from '../src/entrypoints/telegram';
import { splitTelegramHtml, telegramHtmlText } from '../src/entrypoints/telegram/html';

interface RecordedCall {
  readonly method: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly at: number;
}

function createFakeTelegram(options?: {
  readonly onCall?: (
    method: string,
    payload: Readonly<Record<string, unknown>>,
    index: number,
  ) => unknown | Promise<unknown>;
}) {
  const calls: RecordedCall[] = [];
  let nextId = 100;
  const call: TelegramAnswerCall = async (method, payload) => {
    const index = calls.length;
    calls.push({ method, payload, at: performance.now() });
    if (options?.onCall) {
      const custom = await options.onCall(method, payload, index);
      if (custom !== undefined) return custom;
    }
    if (method === 'sendMessage') {
      nextId += 1;
      return { message_id: nextId };
    }
    return true;
  };
  return { calls, call };
}

function testBudget(name: string) {
  return telegramOutboundBudget({
    token: `answer-test-token-${name}-${crypto.randomUUID()}`,
    messagesPerSecond: 100,
    retryAfterFallbackMs: 20,
  });
}

describe('telegramDraftId', () => {
  test('derives a deterministic positive 31-bit integer from a key', () => {
    const a = telegramDraftId('delivery-1');
    const b = telegramDraftId('delivery-1');
    const c = telegramDraftId('delivery-2');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(Number.isInteger(a)).toBe(true);
    expect(a).toBeGreaterThanOrEqual(1);
    expect(a).toBeLessThanOrEqual(2_000_000_000);
    expect(() => telegramDraftId('')).toThrow(TypeError);
  });
});

describe('openTelegramAnswer', () => {
  test('grows one message at everyMs pace, renders only on display, marks multi-part preview with ellipsis, and delivers all parts on finish', async () => {
    const fake = createFakeTelegram();
    const remembered: Array<{ part: number; message: TelegramAnswerMessage }> = [];
    let renderCalls = 0;

    const answer = openTelegramAnswer({
      call: fake.call,
      budget: testBudget('message-grow'),
      chatId: 42,
      replyTo: 7,
      everyMs: 40,
      now: () => performance.now(),
      view: { kind: 'message' },
      render: (text) => {
        renderCalls += 1;
        return splitTelegramHtml(text, { limit: 20 });
      },
      remember: (part, message) => {
        remembered.push({ part, message });
      },
    });

    answer.show('First');
    await Bun.sleep(15);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.method).toBe('sendMessage');
    expect(fake.calls[0]?.payload).toMatchObject({
      chat_id: 42,
      text: 'First',
      parse_mode: 'HTML',
      reply_parameters: { message_id: 7, allow_sending_without_reply: true },
    });
    expect(answer.shown).toEqual(['First']);

    // Rapid updates inside one interval coalesce into a single render and edit.
    const rendersAfterFirst = renderCalls;
    answer.show('First second');
    answer.show('First second third');
    answer.show('First second third fourth fifth');
    await Bun.sleep(65);
    expect(renderCalls).toBe(rendersAfterFirst + 1);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]?.method).toBe('editMessageText');
    expect(String(fake.calls[1]?.payload.text).endsWith('…')).toBe(true);
    expect(answer.shown[0]?.endsWith('…')).toBe(false);

    const finalParts = splitTelegramHtml('First second third fourth fifth', {
      limit: 20,
    });
    expect(finalParts.length).toBeGreaterThan(1);
    const ids = await answer.finish(finalParts);
    expect(ids).toHaveLength(finalParts.length);
    // First message was edited (not re-sent); subsequent parts sent without reply_parameters.
    const sends = fake.calls.filter((c) => c.method === 'sendMessage');
    expect(sends).toHaveLength(finalParts.length);
    expect(sends[0]?.payload.reply_parameters).toBeDefined();
    for (const extra of sends.slice(1)) {
      expect(extra.payload.reply_parameters).toBeUndefined();
    }
    expect(remembered.some((entry) => entry.part === 0)).toBe(true);
    expect(remembered.some((entry) => entry.part === finalParts.length - 1)).toBe(true);
    expect(answer.shown).toEqual(finalParts);
  });

  test('pauses chat on 429 during edit, treats not-modified as success, and resends a deleted message', async () => {
    let editAttempt = 0;
    const fake = createFakeTelegram({
      onCall: (method) => {
        if (method === 'editMessageText') {
          editAttempt += 1;
          if (editAttempt === 1) {
            throw new TelegramBotApiError(method, {
              error_code: 429,
              description: 'Too Many Requests: retry after 0',
              parameters: { retry_after: 0.05 },
            });
          }
          if (editAttempt === 2) {
            throw new TelegramBotApiError(method, {
              error_code: 400,
              description: 'Bad Request: message is not modified',
            });
          }
          if (editAttempt === 3) {
            throw new TelegramBotApiError(method, {
              error_code: 400,
              description: 'Bad Request: message to edit not found',
            });
          }
        }
        return undefined;
      },
    });
    const budget = testBudget('rate-limit-and-deleted');

    const answer = openTelegramAnswer({
      call: fake.call,
      budget,
      chatId: 99,
      everyMs: 10,
      render: (text) => [text],
    });

    answer.show('Start');
    await Bun.sleep(20);
    answer.show('Second');
    await Bun.sleep(25);
    // First edit hit 429 -> budget paused chat -> second edit after pause got not-modified (success).
    await Bun.sleep(80);
    expect(editAttempt).toBe(2);

    // Finish edits the message; Telegram reports it deleted -> resends a fresh message.
    const ids = await answer.finish(['Final answer']);
    expect(editAttempt).toBe(3);
    expect(ids).toEqual([102]);
    expect(fake.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(2);
  });

  test('reuses sent messages after a restart without creating duplicate messages', async () => {
    const fake = createFakeTelegram();
    const remembered: Array<{ part: number; message: TelegramAnswerMessage }> = [];

    const answer = openTelegramAnswer({
      call: fake.call,
      budget: testBudget('restart-recovery'),
      chatId: 77,
      sent: [
        { id: 501, html: 'Part 1' },
        { id: 502, html: 'Old part 2' },
      ],
      remember: (part, message) => {
        remembered.push({ part, message });
      },
      render: (text) => [text],
    });

    expect(answer.shown).toEqual(['Part 1', 'Old part 2']);
    const ids = await answer.finish(['Part 1', 'New part 2', 'Part 3']);
    expect(ids).toEqual([501, 502, 101]);
    // Part 0 was identical (skipped), part 1 was edited, part 2 was sent once.
    expect(fake.calls.map((c) => c.method)).toEqual(['editMessageText', 'sendMessage']);
    expect(fake.calls[0]?.payload.message_id).toBe(502);
    expect(fake.calls[1]?.payload.text).toBe('Part 3');
    expect(remembered).toEqual([
      { part: 1, message: { id: 502, html: 'New part 2' } },
      { part: 2, message: { id: 101, html: 'Part 3' } },
    ]);
  });

  test('skips broken markup preview frames and falls back to plain text via telegramHtmlText on finish', async () => {
    const frameErrors: unknown[] = [];
    const fake = createFakeTelegram({
      onCall: (method, payload) => {
        if (
          (method === 'sendMessage' || method === 'editMessageText') &&
          payload.parse_mode === 'HTML'
        ) {
          throw new TelegramBotApiError(method, {
            error_code: 400,
            description: "Bad Request: can't parse entities: Unclosed tag",
          });
        }
        return undefined;
      },
    });

    const answer = openTelegramAnswer({
      call: fake.call,
      budget: testBudget('broken-markup'),
      chatId: 88,
      everyMs: 10,
      render: (text) => [text],
      onFrameError: (error) => {
        frameErrors.push(error);
      },
    });

    answer.show('<b>broken');
    await Bun.sleep(25);
    // Preview frame refusal does not break the answer.
    const rawHtml = '<b>Hello &amp; world';
    const ids = await answer.finish([rawHtml]);
    expect(ids).toEqual([101]);
    const finalSend = fake.calls.at(-1);
    expect(finalSend?.method).toBe('sendMessage');
    expect(finalSend?.payload.parse_mode).toBeUndefined();
    expect(finalSend?.payload.text).toBe(telegramHtmlText(rawHtml));
    expect(frameErrors).toHaveLength(0);
  });

  test('draft view uses sendRichMessageDraft with thinking pill, heartbeat, ignores draft failures, and waits before final send', async () => {
    let releaseInFlight: (() => void) | undefined;
    let failDraft = false;
    const frameErrors: unknown[] = [];
    const fake = createFakeTelegram({
      onCall: (method, _payload, index) => {
        if (method === 'sendRichMessageDraft') {
          if (failDraft) throw new Error('ephemeral draft unavailable');
          if (index === 2) {
            return new Promise<true>((resolve) => {
              releaseInFlight = () => resolve(true);
            });
          }
        }
        return undefined;
      },
    });

    const draftId = telegramDraftId('run-42');
    const answer = openTelegramAnswer({
      call: fake.call,
      budget: testBudget('draft-view'),
      chatId: 12345,
      replyTo: 5,
      everyMs: 10,
      view: { kind: 'draft', draftId, canStop: true, heartbeatMs: 35 },
      onFrameError: (error) => {
        frameErrors.push(error);
      },
    });

    answer.show('Working', { thinking: 'Searching <docs> & notes' });
    await Bun.sleep(20);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.method).toBe('sendRichMessageDraft');
    expect(fake.calls[0]?.payload).toEqual({
      chat_id: 12345,
      draft_id: draftId,
      rich_message: {
        markdown:
          'Working\n\n<tg-thinking>Searching &lt;docs&gt; &amp; notes</tg-thinking>',
      },
      can_stop: true,
      keep_on_stop: true,
    });
    expect(answer.shown).toEqual([
      'Working\n\n<tg-thinking>Searching &lt;docs&gt; &amp; notes</tg-thinking>',
    ]);

    // Unchanged draft refreshes on heartbeat.
    await Bun.sleep(45);
    expect(
      fake.calls.filter((c) => c.method === 'sendRichMessageDraft').length,
    ).toBeGreaterThanOrEqual(2);

    // Start an in-flight draft, then call finish() — finish must wait for it before sendMessage.
    answer.show('Almost done', { thinking: null });
    await Bun.sleep(20);
    const finishPromise = answer.finish(['Done!']);
    await Bun.sleep(15);
    expect(fake.calls.some((c) => c.method === 'sendMessage')).toBe(false);
    releaseInFlight?.();
    const ids = await finishPromise;
    expect(ids).toEqual([101]);
    expect(fake.calls.at(-1)?.method).toBe('sendMessage');

    // A draft failure never cancels finish.
    failDraft = true;
    const answer2 = openTelegramAnswer({
      call: fake.call,
      budget: testBudget('draft-fail'),
      chatId: 12345,
      everyMs: 5,
      view: { kind: 'draft', draftId: telegramDraftId('run-43') },
      onFrameError: (error) => {
        frameErrors.push(error);
      },
    });
    answer2.show('', { thinking: 'Thinking' });
    await Bun.sleep(20);
    expect(frameErrors).toHaveLength(1);
    expect(await answer2.finish(['Final despite draft error'])).toEqual([102]);
  });

  test('returns empty list when recipient is unreachable and validates timer and draftId options', async () => {
    const fake = createFakeTelegram({
      onCall: () => {
        throw new TelegramBotApiError('sendMessage', {
          error_code: 403,
          description: 'Forbidden: bot was blocked by the user',
        });
      },
    });

    const answer = openTelegramAnswer({
      call: fake.call,
      budget: testBudget('blocked-user'),
      chatId: 55,
      render: (text) => [text],
    });
    expect(await answer.finish(['Hello'])).toEqual([]);

    expect(() =>
      openTelegramAnswer({
        call: fake.call,
        budget: testBudget('invalid-every'),
        chatId: 55,
        everyMs: -1,
        render: (text) => [text],
      }),
    ).toThrow(RangeError);
    expect(() =>
      openTelegramAnswer({
        call: fake.call,
        budget: testBudget('invalid-draft-id'),
        chatId: 55,
        view: { kind: 'draft', draftId: 0 },
      }),
    ).toThrow(RangeError);
  });

  test('finish waits for a message on its way instead of sending the answer twice', async () => {
    const sentTo: string[] = [];
    const answer = openTelegramAnswer({
      // As a real transport does: whatever it is given as a signal ends the request at once.
      call: async (method, _payload, ...rest: unknown[]) => {
        sentTo.push(method);
        await Bun.sleep(40);
        for (const extra of rest) {
          if (extra instanceof AbortSignal) extra.throwIfAborted();
        }
        return { message_id: sentTo.length };
      },
      budget: testBudget('in-flight'),
      chatId: 1,
      render: (text) => [text],
    });
    answer.show('Start');
    await Bun.sleep(15);
    expect(await answer.finish(['Done'])).toEqual([1]);
    expect(sentTo).toEqual(['sendMessage', 'editMessageText']);
  });

  test('a preview of a long answer keeps within the limit together with its ellipsis', async () => {
    const fake = createFakeTelegram();
    const answer = openTelegramAnswer({
      call: fake.call,
      budget: testBudget('long-preview'),
      chatId: 1,
      render: (text) => splitTelegramHtml(text),
    });
    answer.show(`<b>${'a'.repeat(9_000)}</b>`);
    await Bun.sleep(20);
    answer.stop();
    const shown = telegramHtmlText(String(fake.calls[0]?.payload.text));
    expect(shown).toHaveLength(4_096);
    expect(shown.endsWith('…')).toBe(true);
  });

  test('a render that throws loses the frame, not the answer', async () => {
    const fake = createFakeTelegram();
    const errors: unknown[] = [];
    const broken = new Error('render failed');
    const answer = openTelegramAnswer({
      call: fake.call,
      budget: testBudget('render-throws'),
      chatId: 1,
      render: () => {
        throw broken;
      },
      onFrameError: (error) => errors.push(error),
    });
    answer.show('text');
    await Bun.sleep(20);
    expect(errors).toEqual([broken]);
    expect(await answer.finish(['Done'])).toEqual([101]);
  });

  test('an answer to sendMessage without an id ends the preview instead of repeating it', async () => {
    const errors: unknown[] = [];
    const fake = createFakeTelegram({
      onCall: () => ({ ok: true, result: { message_id: 1 } }),
    });
    const answer = openTelegramAnswer({
      call: fake.call,
      budget: testBudget('envelope'),
      chatId: 1,
      everyMs: 1,
      render: (text) => [text],
      onFrameError: (error) => errors.push(error),
    });
    for (const text of ['a', 'b', 'c']) {
      answer.show(text);
      await Bun.sleep(15);
    }
    expect(fake.calls).toHaveLength(1);
    expect(errors).toHaveLength(1);
    await expect(answer.finish(['Done'])).rejects.toThrow(/message_id/);
  });

  test('after a restart shown leaves out the ellipsis of the preview', () => {
    const answer = openTelegramAnswer({
      call: createFakeTelegram().call,
      budget: testBudget('restart-shown'),
      chatId: 1,
      sent: [{ id: 5, html: 'Start…' }],
      render: (text) => [text],
    });
    expect(answer.shown).toEqual(['Start']);
  });

  test('a draft cut at its limit keeps whole characters', async () => {
    const fake = createFakeTelegram();
    const answer = openTelegramAnswer({
      call: fake.call,
      budget: testBudget('draft-cut'),
      chatId: 1,
      view: { kind: 'draft', draftId: 3 },
    });
    answer.show(`a${'😀'.repeat(20_000)}`);
    await Bun.sleep(20);
    answer.stop();
    expect(JSON.stringify(fake.calls[0]?.payload)).not.toContain('\\ud83d"');
    expect(answer.shown[0]?.isWellFormed()).toBe(true);
  });
});
