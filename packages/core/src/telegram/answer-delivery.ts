/**
 * Transport and final-part delivery helpers for {@link openTelegramAnswer}: sends or edits
 * one part over `TelegramOutboundBudget`, handles 429 chat pauses and deleted messages, and
 * falls back to plain text via `telegramHtmlText` when Telegram rejects markup.
 */

import { z } from 'zod';
import { telegramHtmlText } from './html/render';
import type { TelegramOutboundBudget } from './outbound-budget';
import { classifyTelegramEditRefusal, classifyTelegramSendFailure } from './send-failure';

const FINAL_RATE_LIMIT_TRIES = 3;
const DRAFT_MARKDOWN_LIMIT = 32_000;
/** The first half of a character the limit cut in two. */
const HALF_CHARACTER_AT_END = /[\uD800-\uDBFF]$/;
const SentMessageSchema = z.object({ message_id: z.number().int() });

/** One Telegram message belonging to a growing answer, stored for restart recovery. */
export interface TelegramAnswerMessage {
  readonly id: number;
  readonly html: string;
}

/**
 * One Bot API call that resolves with Telegram's `result`. It gets no signal: a request that has
 * left is never cut off, because Telegram may have accepted it and the answer would arrive twice.
 * Give it a time limit of its own; `finish` waits for the call in flight.
 */
export type TelegramAnswerCall = (
  method: string,
  payload: Readonly<Record<string, unknown>>,
) => Promise<unknown>;

/** Telegram accepted a message, but `call` returned no `message_id`: every retry would add one more. */
export class UnreadableSendResultError extends Error {
  override readonly name = 'UnreadableSendResultError';
}

export interface AnswerTransport {
  readonly call: TelegramAnswerCall;
  readonly budget: TelegramOutboundBudget;
  readonly chatId: number | string;
  readonly replyTo: number | undefined;
}

function escapeThinking(text: string): string {
  return text
    .replace(/\s+/gu, ' ')
    .trim()
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** Build the markdown body for `sendRichMessageDraft`, attaching `<tg-thinking>` when given. */
export function renderDraftMarkdown(
  text: string,
  thinking: string | null,
): string | null {
  const body = text
    .slice(0, DRAFT_MARKDOWN_LIMIT)
    .replace(HALF_CHARACTER_AT_END, '')
    .trimEnd();
  const escaped = thinking ? escapeThinking(thinking) : '';
  const tail = escaped ? `<tg-thinking>${escaped}</tg-thinking>` : '';
  return [body, tail].filter(Boolean).join('\n\n') || null;
}

export async function sendHtmlOrPlain(
  transport: AnswerTransport,
  html: string,
  reply: boolean,
  plain: boolean,
  signal?: AbortSignal,
): Promise<{ readonly id: number; readonly text: string }> {
  const text = plain ? telegramHtmlText(html) : html;
  const payload: Record<string, unknown> = {
    chat_id: transport.chatId,
    text,
    ...(!plain && { parse_mode: 'HTML' }),
    link_preview_options: { is_disabled: true },
    ...(reply &&
      transport.replyTo !== undefined && {
        reply_parameters: {
          message_id: transport.replyTo,
          allow_sending_without_reply: true,
        },
      }),
  };
  const sent = await transport.budget.run('sendMessage', payload, signal, () =>
    transport.call('sendMessage', payload),
  );
  const message = SentMessageSchema.safeParse(sent);
  if (!message.success) {
    throw new UnreadableSendResultError(
      'openTelegramAnswer: `call` must resolve with the result of sendMessage, and it holds no message_id',
      { cause: message.error },
    );
  }
  return { id: message.data.message_id, text };
}

export async function editHtmlOrPlain(
  transport: AnswerTransport,
  id: number,
  html: string,
  plain: boolean,
  signal?: AbortSignal,
): Promise<string> {
  const text = plain ? telegramHtmlText(html) : html;
  await transport.budget.waitUntilResumed(signal, { chatId: transport.chatId });
  const payload: Record<string, unknown> = {
    chat_id: transport.chatId,
    message_id: id,
    text,
    ...(!plain && { parse_mode: 'HTML' }),
    link_preview_options: { is_disabled: true },
  };
  try {
    await transport.call('editMessageText', payload);
    return text;
  } catch (error) {
    if (classifyTelegramEditRefusal(error) === 'not-modified') return text;
    if (classifyTelegramSendFailure(error).reason === 'rate-limited') {
      transport.budget.pauseAfter(error, { chatId: transport.chatId });
    }
    throw error;
  }
}

async function sendFinalPart(
  transport: AnswerTransport,
  index: number,
  html: string,
  save: (part: number, id: number, text: string) => Promise<number>,
): Promise<number> {
  let plain = false;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const sent = await sendHtmlOrPlain(transport, html, index === 0, plain);
      return await save(index, sent.id, sent.text);
    } catch (error) {
      const failure = classifyTelegramSendFailure(error);
      if (failure.reason === 'message-invalid' && !plain) {
        plain = true;
        continue;
      }
      if (failure.reason !== 'rate-limited' || attempt >= FINAL_RATE_LIMIT_TRIES) {
        throw error;
      }
    }
  }
}

export async function settleFinalPart(
  transport: AnswerTransport,
  existing: TelegramAnswerMessage | undefined,
  index: number,
  html: string,
  truncatedPreview: boolean,
  save: (part: number, id: number, text: string) => Promise<number>,
): Promise<number> {
  if (existing?.html === html && !(index === 0 && truncatedPreview)) {
    return existing.id;
  }
  if (existing) {
    let plain = false;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const text = await editHtmlOrPlain(transport, existing.id, html, plain);
        return await save(index, existing.id, text);
      } catch (error) {
        const editRefusal = classifyTelegramEditRefusal(error);
        if (editRefusal === 'message-gone' || editRefusal === 'message-locked') {
          break;
        }
        const failure = classifyTelegramSendFailure(error);
        if (failure.reason === 'message-invalid' && !plain) {
          plain = true;
          continue;
        }
        if (failure.reason !== 'rate-limited' || attempt >= FINAL_RATE_LIMIT_TRIES) {
          throw error;
        }
      }
    }
  }
  return sendFinalPart(transport, index, html, save);
}
