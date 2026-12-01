/**
 * The Bot API 10.4 widget methods over a grammY client the bot already has.
 *
 * The parameter types are written here, not taken from grammY: the supported
 * peer range starts at grammY 1.46, whose `@grammyjs/types` 5.0.0 has no widget
 * method at all (1.48 types them), and a bot that reaches for an untyped method
 * builds a second client or a second token reader, and with it a second
 * limiter. `api.raw` needs none: grammY's proxy sends any method name through
 * the client's own transformers — the outbound budget, a sandbox, error
 * capture — so a widget send waits for the same slot as every other message of
 * the token, and an answer or a shared widget's data edit, which cost no
 * message, do not. A type test keeps each parameter type assignable to the
 * installed grammY's own, so the two cannot drift apart.
 *
 * The methods keep the Bot API's names and parameters, so the call reads as the
 * grammY call, and a new Telegram parameter needs no second name here. Each call:
 *
 * 1. checks its input against Telegram's limits and throws `ZodError` — nothing
 *    was sent, and the same input will be refused again;
 * 2. throws `TelegramNotDispatchedError` when the signal is already aborted —
 *    nothing was sent, and it is safe to send again;
 * 3. hands the request to the client once. It never repeats it: a failure after
 *    this point may have been delivered, and a send whose outcome is unknown is
 *    the caller's to settle;
 * 4. parses Telegram's answer. An unexpected successful answer is an ordinary
 *    error with the parse failure as its `cause` — the request was sent.
 *
 * grammY is named in the declarations and never imported at run time.
 */

import type { Api, RawApi } from 'grammy';
import type {
  ForceReply,
  InlineKeyboardMarkup,
  MessageEntity,
  ParseMode,
  ReplyKeyboardMarkup,
  ReplyKeyboardRemove,
  ReplyParameters,
} from 'grammy/types';
import { z } from 'zod';
import { TelegramNotDispatchedError } from './not-dispatched';
import { classifyTelegramEditRefusal } from './send-failure';
import {
  TelegramWidgetDataSchema,
  TelegramWidgetHtmlSchema,
  type TelegramWidgetMessage,
  TelegramWidgetMessageSchema,
} from './widget';

/** `sendWidget` parameters, as the Bot API names them. */
export interface TelegramSendWidgetParams {
  readonly chat_id: number | string;
  /** The forum topic, for forum supergroups and private chats with topics. */
  readonly message_thread_id?: number;
  /** 0–1024 UTF-8 bytes, specific to this message. */
  readonly chat_data?: string;
  /** Shown by an app that cannot draw the widget too; 0–1024 characters. */
  readonly caption?: string;
  readonly parse_mode?: ParseMode;
  readonly caption_entities?: readonly MessageEntity[];
  readonly show_caption_above_media?: boolean;
  readonly disable_notification?: boolean;
  readonly protect_content?: boolean;
  readonly allow_paid_broadcast?: boolean;
  readonly message_effect_id?: string;
  readonly reply_parameters?: ReplyParameters;
  readonly reply_markup?:
    | InlineKeyboardMarkup
    | ReplyKeyboardMarkup
    | ReplyKeyboardRemove
    | ForceReply;
  /** 1–32768 UTF-8 bytes, at most 4096 once compressed by zlib level 9. */
  readonly html: string;
  /** Logical pixels; omitted, the widget takes the bubble's width. */
  readonly width?: number;
  /** Logical pixels; omitted, the height is not fixed. */
  readonly height?: number;
  /** 0–1024 UTF-8 bytes, visible wherever the widget is shown; one value for every message of a shared widget. */
  readonly public_data?: string;
  /** Let the widget send queries to the bot. */
  readonly allow_queries?: boolean;
  /**
   * Create a shared widget: the answer's `widget.id` sends it again with
   * `sendSharedWidget`, and `editSharedWidgetData` changes its public data in
   * every message at once.
   */
  readonly is_shared?: boolean;
}

/**
 * `sendSharedWidget` parameters, as the Bot API names them: an existing shared
 * widget, sent again. The message fields are `sendWidget`'s, without the
 * widget's own HTML, size, public data and query permission.
 */
export interface TelegramSendSharedWidgetParams {
  readonly chat_id: number | string;
  /** The forum topic, for forum supergroups and private chats with topics. */
  readonly message_thread_id?: number;
  /** 0–1024 UTF-8 bytes, specific to this message. */
  readonly chat_data?: string;
  /** Shown by an app that cannot draw the widget too; 0–1024 characters. */
  readonly caption?: string;
  readonly parse_mode?: ParseMode;
  readonly caption_entities?: readonly MessageEntity[];
  readonly show_caption_above_media?: boolean;
  readonly disable_notification?: boolean;
  readonly protect_content?: boolean;
  readonly allow_paid_broadcast?: boolean;
  readonly message_effect_id?: string;
  readonly reply_parameters?: ReplyParameters;
  readonly reply_markup?:
    | InlineKeyboardMarkup
    | ReplyKeyboardMarkup
    | ReplyKeyboardRemove
    | ForceReply;
  /** The `widget.id` of the message that created the shared widget. */
  readonly widget_id: string;
}

/**
 * `editMessageWidgetData` parameters, as the Bot API names them: a chat message
 * (`chat_id` with `message_id`) or an inline one, and the data that changes —
 * an empty string removes it, an omitted field keeps it.
 */
export type TelegramEditMessageWidgetDataParams = (
  | {
      readonly chat_id: number | string;
      readonly message_id: number;
      readonly inline_message_id?: never;
    }
  | {
      readonly inline_message_id: string;
      readonly chat_id?: never;
      readonly message_id?: never;
    }
) &
  (
    | { readonly chat_data: string; readonly public_data?: string }
    | { readonly public_data: string; readonly chat_data?: string }
  );

/**
 * `editSharedWidgetData` parameters, as the Bot API names them: the public data
 * of every message with the shared widget. Telegram allows one edit per second
 * per shared widget.
 */
export interface TelegramEditSharedWidgetDataParams {
  readonly widget_id: string;
  /** 0–1024 UTF-8 bytes; an empty string removes the public data. */
  readonly public_data: string;
  /** Seconds the app may cache the public data, 5–3600; omitted, the current value (30 by default) is kept. */
  readonly cache_time?: number;
}

/** `answerWidgetQuery` parameters, as the Bot API names them. */
export interface TelegramAnswerWidgetQueryParams {
  readonly widget_query_id: string;
  /** 0–1024 UTF-8 bytes; the widget that asked receives it, its data does not change. */
  readonly data?: string;
}

/** Per-call options of {@link TelegramWidgetApi}. */
export interface TelegramWidgetCallOptions {
  /** Cancels the call; before the request leaves, it fails as not dispatched. */
  readonly signal?: AbortSignal;
}

/** The widget methods of one grammY client. */
export interface TelegramWidgetApi {
  /**
   * Create a shared widget. Resolves to the sent message, whose `widget.id` —
   * always present: an answer without it is refused — sends it again with
   * `sendSharedWidget` and edits it with `editSharedWidgetData`.
   */
  sendWidget(
    params: TelegramSendWidgetParams & { readonly is_shared: true },
    options?: TelegramWidgetCallOptions,
  ): Promise<TelegramWidgetMessage & { readonly widget: { readonly id: string } }>;
  /** Send a widget message. Resolves to the sent message with its widget. */
  sendWidget(
    params: TelegramSendWidgetParams,
    options?: TelegramWidgetCallOptions,
  ): Promise<TelegramWidgetMessage>;
  /**
   * Send an existing shared widget again. Resolves to the sent message, whose
   * `widget.id` is the one asked for.
   */
  sendSharedWidget(
    params: TelegramSendSharedWidgetParams,
    options?: TelegramWidgetCallOptions,
  ): Promise<TelegramWidgetMessage & { readonly widget: { readonly id: string } }>;
  /** Change a widget's data. Data already as asked (`message is not modified`) is success. */
  editMessageWidgetData(
    params: TelegramEditMessageWidgetDataParams,
    options?: TelegramWidgetCallOptions,
  ): Promise<void>;
  /**
   * Change a shared widget's public data in every message with it. Costs no
   * message: Telegram's own limit of one edit per second per widget is the
   * caller's to keep.
   */
  editSharedWidgetData(
    params: TelegramEditSharedWidgetDataParams,
    options?: TelegramWidgetCallOptions,
  ): Promise<void>;
  /** Answer a widget query; costs no message and waits for no outbound budget. */
  answerWidgetQuery(
    params: TelegramAnswerWidgetQueryParams,
    options?: TelegramWidgetCallOptions,
  ): Promise<void>;
}

const ChatIdSchema = z.union([z.int(), z.string().min(1)]);

const WidgetIdSchema = z.string().min(1);

const SendInputSchema = z.object({
  chat_id: ChatIdSchema,
  html: TelegramWidgetHtmlSchema,
  public_data: TelegramWidgetDataSchema.optional(),
  chat_data: TelegramWidgetDataSchema.optional(),
  is_shared: z.boolean().optional(),
});

const SendSharedInputSchema = z.object({
  chat_id: ChatIdSchema,
  widget_id: WidgetIdSchema,
  chat_data: TelegramWidgetDataSchema.optional(),
});

const EditSharedInputSchema = z.object({
  widget_id: WidgetIdSchema,
  public_data: TelegramWidgetDataSchema,
  cache_time: z.int().min(5).max(3_600).optional(),
});

/**
 * A shared widget's message: the answer to `sendWidget` with `is_shared` and to
 * `sendSharedWidget` carries the widget's id, the one handle to send or edit it
 * again, so an answer without it is not the answer the request was due.
 */
const SharedWidgetMessageSchema = TelegramWidgetMessageSchema.extend({
  widget: TelegramWidgetMessageSchema.shape.widget.extend({ id: WidgetIdSchema }),
});

/** The answer to `sendSharedWidget`: the shared widget's message, carrying the id it was sent. */
function sentSharedWidgetMessageSchema(widgetId: string) {
  return SharedWidgetMessageSchema.refine((message) => message.widget.id === widgetId, {
    message: 'A shared widget message carries the shared widget id',
    path: ['widget', 'id'],
  });
}

const EditInputSchema = z
  .object({
    chat_id: ChatIdSchema.optional(),
    message_id: z.int().optional(),
    inline_message_id: z.string().min(1).optional(),
    public_data: TelegramWidgetDataSchema.optional(),
    chat_data: TelegramWidgetDataSchema.optional(),
  })
  .refine(
    (edit) =>
      edit.inline_message_id === undefined
        ? edit.chat_id !== undefined && edit.message_id !== undefined
        : edit.chat_id === undefined && edit.message_id === undefined,
    { message: 'Pass chat_id with message_id, or inline_message_id alone' },
  )
  .refine((edit) => edit.chat_data !== undefined || edit.public_data !== undefined, {
    message: 'Pass chat_data or public_data to change',
  });

const AnswerInputSchema = z.object({
  widget_query_id: z.string().min(1),
  data: TelegramWidgetDataSchema.optional(),
});

const TrueSchema = z.literal(true);

/**
 * The payload, read once: it is what is checked and what is sent. A field is
 * omitted only when it is `undefined`, so `''` reaches Telegram.
 */
function payloadOf(params: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
}

/** Hand one request to the client's transformer chain, unless it is cancelled already. */
async function dispatch(
  api: Pick<Api<RawApi>, 'raw'>,
  method: string,
  payload: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  if (signal?.aborted) {
    throw new TelegramNotDispatchedError(
      'request',
      `the Telegram ${method} request was cancelled before it was sent`,
      { cause: signal.reason },
    );
  }
  const call: unknown = Reflect.get(api.raw, method);
  if (typeof call !== 'function') {
    throw new TypeError(`This grammY client has no ${method} method`);
  }
  return await Reflect.apply(call, api.raw, [payload, signal]);
}

/** Telegram's answer to a request that was sent, or an error that says the outcome is unknown. */
function answered<T>(method: string, schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(
    `Telegram answered ${method} with an unexpected result; the request was sent and its outcome is unknown`,
    { cause: parsed.error },
  );
}

/**
 * The widget methods of `api`, run through its transformers: install
 * `telegramBudgetTransformer` on the client and widget sends share the token's
 * budget.
 */
export function telegramWidgetApi(api: Pick<Api<RawApi>, 'raw'>): TelegramWidgetApi {
  function sendWidget(
    params: TelegramSendWidgetParams & { readonly is_shared: true },
    options?: TelegramWidgetCallOptions,
  ): Promise<TelegramWidgetMessage & { readonly widget: { readonly id: string } }>;
  function sendWidget(
    params: TelegramSendWidgetParams,
    options?: TelegramWidgetCallOptions,
  ): Promise<TelegramWidgetMessage>;
  async function sendWidget(
    params: TelegramSendWidgetParams,
    options?: TelegramWidgetCallOptions,
  ): Promise<TelegramWidgetMessage> {
    const payload = payloadOf(params);
    const input = SendInputSchema.parse(payload);
    const value = await dispatch(api, 'sendWidget', payload, options?.signal);
    return input.is_shared === true
      ? answered('sendWidget', SharedWidgetMessageSchema, value)
      : answered('sendWidget', TelegramWidgetMessageSchema, value);
  }
  return {
    sendWidget,
    async sendSharedWidget(params, options) {
      const payload = payloadOf(params);
      const input = SendSharedInputSchema.parse(payload);
      const value = await dispatch(api, 'sendSharedWidget', payload, options?.signal);
      return answered(
        'sendSharedWidget',
        sentSharedWidgetMessageSchema(input.widget_id),
        value,
      );
    },
    async editMessageWidgetData(params, options) {
      const payload = payloadOf(params);
      EditInputSchema.parse(payload);
      let value: unknown;
      try {
        value = await dispatch(api, 'editMessageWidgetData', payload, options?.signal);
      } catch (error) {
        if (classifyTelegramEditRefusal(error) === 'not-modified') return;
        throw error;
      }
      answered('editMessageWidgetData', TrueSchema, value);
    },
    async editSharedWidgetData(params, options) {
      const payload = payloadOf(params);
      EditSharedInputSchema.parse(payload);
      const value = await dispatch(api, 'editSharedWidgetData', payload, options?.signal);
      answered('editSharedWidgetData', TrueSchema, value);
    },
    async answerWidgetQuery(params, options) {
      const payload = payloadOf(params);
      AnswerInputSchema.parse(payload);
      const value = await dispatch(api, 'answerWidgetQuery', payload, options?.signal);
      answered('answerWidgetQuery', TrueSchema, value);
    },
  };
}
