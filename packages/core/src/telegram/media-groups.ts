/**
 * Album (`sendMediaGroup`) batching and budgeted multipart delivery for Telegram Bot API.
 *
 * Splits attachment lists into Telegram-valid chunks of 2..10 items (`sendMediaGroup`)
 * while routing any single item (or 1-item remainder after a 10-item chunk) to its direct
 * single-item method (`sendPhoto`, `sendVideo`, `sendDocument`, `sendAudio`). Binary
 * attachments are automatically wired into `attach://<key>` + `files` for `callTelegramBotApi`.
 */

import { z } from 'zod';
import { abortReason } from '../internal/abort-race';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { callTelegramBotApi } from './bot-api';
import type { TelegramBotApiFile } from './bot-api-multipart';
import type { TelegramChatId } from './operator-channel';
import {
  type TelegramOutboundBudget,
  type TelegramOutboundLane,
  telegramOutboundBudget,
} from './outbound-budget';
import type { TelegramFetch } from './transport';

/** Minimum number of items Telegram Bot API accepts in a single `sendMediaGroup` call. */
export const TELEGRAM_MEDIA_GROUP_MIN_ITEMS = 2;
/** Maximum number of items Telegram Bot API accepts in a single `sendMediaGroup` call. */
export const TELEGRAM_MEDIA_GROUP_MAX_ITEMS = 10;

/** Media kinds supported by Telegram's `sendMediaGroup` and corresponding single-item methods. */
export type TelegramMediaGroupItemType = 'photo' | 'video' | 'document' | 'audio';

/** Parse mode accepted by Telegram captions. */
export type TelegramCaptionParseMode = 'HTML' | 'Markdown' | 'MarkdownV2';

/** One attachment handed to {@link buildTelegramMediaGroupBatches} or {@link sendTelegramMediaGroups}. */
export interface TelegramMediaGroupItem {
  readonly type: TelegramMediaGroupItemType;
  /** Either an existing Telegram `file_id`/URL or a binary part uploaded via multipart. */
  readonly media: string | TelegramBotApiFile;
  /** Optional item-level caption (overrides batch caption on item 0 if set). */
  readonly caption?: string;
  readonly parseMode?: TelegramCaptionParseMode;
  readonly hasSpoiler?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly duration?: number;
  readonly supportsStreaming?: boolean;
  readonly thumbnail?: TelegramBotApiFile;
  readonly cover?: string | TelegramBotApiFile;
  readonly startTimestamp?: number;
  readonly performer?: string;
  readonly title?: string;
  readonly disableContentTypeDetection?: boolean;
}

/** Shared batching options for {@link buildTelegramMediaGroupBatches}. */
export interface TelegramMediaGroupBatchOptions {
  readonly chatId: TelegramChatId;
  /** Caption applied to the first item of the first batch (unless that item carries its own caption). */
  readonly caption?: string;
  readonly parseMode?: TelegramCaptionParseMode;
  readonly messageThreadId?: number;
  /** Message id to reply to on the first batch (`reply_parameters: { message_id }`). */
  readonly replyToMessageId?: number;
  readonly disableNotification?: boolean;
  readonly protectContent?: boolean;
  /** Maximum items per `sendMediaGroup` batch (`2..10`). Default `10`. */
  readonly maxBatchSize?: number;
}

/** Bot API method chosen for one prepared batch. */
export type TelegramMediaGroupBatchMethod =
  | 'sendMediaGroup'
  | 'sendPhoto'
  | 'sendVideo'
  | 'sendDocument'
  | 'sendAudio';

/** One prepared Bot API call ready for `callTelegramBotApi` and `telegramOutboundBudget`. */
export interface TelegramMediaGroupBatch {
  readonly method: TelegramMediaGroupBatchMethod;
  readonly params: Readonly<Record<string, unknown>>;
  readonly files?: Readonly<Record<string, TelegramBotApiFile>>;
  readonly itemCount: number;
}

/** Input for {@link sendTelegramMediaGroups}. */
export interface SendTelegramMediaGroupsInput extends TelegramMediaGroupBatchOptions {
  readonly token: string;
  readonly items: readonly TelegramMediaGroupItem[];
  readonly apiRoot?: string;
  readonly fetch?: TelegramFetch;
  readonly signal?: AbortSignal;
  /** Outbound budget to run each batch through. Default: the token's shared `telegramOutboundBudget`. */
  readonly budget?: TelegramOutboundBudget;
  /** Outbound budget lane. Default `'interactive'`. */
  readonly lane?: TelegramOutboundLane;
  /** Maximum time to wait in the outbound budget queue before failing closed. */
  readonly maxWaitMs?: number;
}

/** Result for one executed batch inside {@link sendTelegramMediaGroups}. */
export interface TelegramMediaGroupBatchResult {
  readonly method: TelegramMediaGroupBatchMethod;
  readonly messageIds: readonly number[];
  readonly result: unknown;
}

/** Aggregated result returned by {@link sendTelegramMediaGroups}. */
export interface TelegramMediaGroupSendResult {
  readonly batches: readonly TelegramMediaGroupBatchResult[];
  readonly messageIds: readonly number[];
}

const SINGLE_METHOD: Record<
  TelegramMediaGroupItemType,
  Exclude<TelegramMediaGroupBatchMethod, 'sendMediaGroup'>
> = {
  photo: 'sendPhoto',
  video: 'sendVideo',
  document: 'sendDocument',
  audio: 'sendAudio',
};

const SentMessageSchema = z.object({ message_id: z.int().positive() }).loose();
const SentMessageListSchema = z.array(SentMessageSchema);

function assertCompatibleAlbumTypes(chunk: readonly TelegramMediaGroupItem[]): void {
  const allAudio = chunk.every((item) => item.type === 'audio');
  if (allAudio) return;
  const allDocument = chunk.every((item) => item.type === 'document');
  if (allDocument) return;
  const allVisual = chunk.every((item) => item.type === 'photo' || item.type === 'video');
  if (allVisual) return;
  throw new TypeError(
    '[stitchkit] telegram media group: incompatible item types in one album (photo/video may mix; audio and document must each be grouped alone)',
  );
}

function commonEnvelope(
  options: TelegramMediaGroupBatchOptions,
  isFirstBatch: boolean,
): Record<string, unknown> {
  return {
    chat_id: options.chatId,
    ...(options.messageThreadId !== undefined && {
      message_thread_id: options.messageThreadId,
    }),
    ...(isFirstBatch &&
      options.replyToMessageId !== undefined && {
        reply_parameters: { message_id: options.replyToMessageId },
      }),
    ...(options.disableNotification !== undefined && {
      disable_notification: options.disableNotification,
    }),
    ...(options.protectContent !== undefined && {
      protect_content: options.protectContent,
    }),
  };
}

function buildSingleBatch(
  item: TelegramMediaGroupItem,
  options: TelegramMediaGroupBatchOptions,
  isFirstBatch: boolean,
): TelegramMediaGroupBatch {
  const method = SINGLE_METHOD[item.type];
  const params = commonEnvelope(options, isFirstBatch);
  const files: Record<string, TelegramBotApiFile> = {};
  let hasFiles = false;

  if (typeof item.media === 'string') {
    params[item.type] = item.media;
  } else {
    files[item.type] = item.media;
    hasFiles = true;
  }

  const caption = item.caption ?? (isFirstBatch ? options.caption : undefined);
  const parseMode =
    item.parseMode ?? (caption !== undefined ? options.parseMode : undefined);
  if (caption !== undefined) params.caption = caption;
  if (parseMode !== undefined) params.parse_mode = parseMode;

  if (item.hasSpoiler !== undefined) params.has_spoiler = item.hasSpoiler;
  if (item.width !== undefined) params.width = item.width;
  if (item.height !== undefined) params.height = item.height;
  if (item.duration !== undefined) params.duration = item.duration;
  if (item.supportsStreaming !== undefined) {
    params.supports_streaming = item.supportsStreaming;
  }
  if (item.startTimestamp !== undefined) params.start_timestamp = item.startTimestamp;
  if (item.performer !== undefined) params.performer = item.performer;
  if (item.title !== undefined) params.title = item.title;
  if (item.disableContentTypeDetection !== undefined) {
    params.disable_content_type_detection = item.disableContentTypeDetection;
  }
  if (item.thumbnail !== undefined) {
    files.thumbnail = item.thumbnail;
    hasFiles = true;
  }
  if (item.cover !== undefined) {
    if (typeof item.cover === 'string') {
      params.cover = item.cover;
    } else {
      files.cover = item.cover;
      hasFiles = true;
    }
  }

  return {
    method,
    params,
    ...(hasFiles ? { files } : {}),
    itemCount: 1,
  };
}

function buildAlbumBatch(
  chunk: readonly TelegramMediaGroupItem[],
  options: TelegramMediaGroupBatchOptions,
  isFirstBatch: boolean,
): TelegramMediaGroupBatch {
  assertCompatibleAlbumTypes(chunk);
  const params = commonEnvelope(options, isFirstBatch);
  const files: Record<string, TelegramBotApiFile> = {};
  let hasFiles = false;

  const media = chunk.map((item, index): Record<string, unknown> => {
    const entry: Record<string, unknown> = { type: item.type };
    if (typeof item.media === 'string') {
      entry.media = item.media;
    } else {
      const key = `media_${index}`;
      files[key] = item.media;
      hasFiles = true;
      entry.media = `attach://${key}`;
    }

    const useBatchCaption = isFirstBatch && index === 0;
    const caption = item.caption ?? (useBatchCaption ? options.caption : undefined);
    const parseMode =
      item.parseMode ??
      (caption !== undefined && useBatchCaption ? options.parseMode : undefined);
    if (caption !== undefined) entry.caption = caption;
    if (parseMode !== undefined) entry.parse_mode = parseMode;

    if (item.hasSpoiler !== undefined) entry.has_spoiler = item.hasSpoiler;
    if (item.width !== undefined) entry.width = item.width;
    if (item.height !== undefined) entry.height = item.height;
    if (item.duration !== undefined) entry.duration = item.duration;
    if (item.supportsStreaming !== undefined) {
      entry.supports_streaming = item.supportsStreaming;
    }
    if (item.startTimestamp !== undefined) entry.start_timestamp = item.startTimestamp;
    if (item.performer !== undefined) entry.performer = item.performer;
    if (item.title !== undefined) entry.title = item.title;
    if (item.disableContentTypeDetection !== undefined) {
      entry.disable_content_type_detection = item.disableContentTypeDetection;
    }
    if (item.thumbnail !== undefined) {
      const key = `thumb_${index}`;
      files[key] = item.thumbnail;
      hasFiles = true;
      entry.thumbnail = `attach://${key}`;
    }
    if (item.cover !== undefined) {
      if (typeof item.cover === 'string') {
        entry.cover = item.cover;
      } else {
        const key = `cover_${index}`;
        files[key] = item.cover;
        hasFiles = true;
        entry.cover = `attach://${key}`;
      }
    }
    return entry;
  });

  params.media = media;
  return {
    method: 'sendMediaGroup',
    params,
    ...(hasFiles ? { files } : {}),
    itemCount: chunk.length,
  };
}

/**
 * Split media items into Telegram Bot API call batches (`sendMediaGroup` of 2..10 items,
 * or single-item `sendPhoto`/`sendVideo`/`sendDocument`/`sendAudio` when a batch has 1 item).
 */
export function buildTelegramMediaGroupBatches(
  items: readonly TelegramMediaGroupItem[],
  options: TelegramMediaGroupBatchOptions,
): TelegramMediaGroupBatch[] {
  if (items.length === 0) {
    throw new RangeError(
      '[stitchkit] telegram media group: at least one media item is required',
    );
  }
  const maxBatchSize = options.maxBatchSize ?? TELEGRAM_MEDIA_GROUP_MAX_ITEMS;
  assertPositiveSafeInteger('maxBatchSize', maxBatchSize, RangeError);
  if (
    maxBatchSize < TELEGRAM_MEDIA_GROUP_MIN_ITEMS ||
    maxBatchSize > TELEGRAM_MEDIA_GROUP_MAX_ITEMS
  ) {
    throw new RangeError(
      `[stitchkit] telegram media group: maxBatchSize must be between ${TELEGRAM_MEDIA_GROUP_MIN_ITEMS} and ${TELEGRAM_MEDIA_GROUP_MAX_ITEMS}, received ${maxBatchSize}`,
    );
  }
  if (options.messageThreadId !== undefined) {
    assertPositiveSafeInteger('messageThreadId', options.messageThreadId, RangeError);
  }
  if (options.replyToMessageId !== undefined) {
    assertPositiveSafeInteger('replyToMessageId', options.replyToMessageId, RangeError);
  }

  const batches: TelegramMediaGroupBatch[] = [];
  for (let offset = 0; offset < items.length; offset += maxBatchSize) {
    const chunk = items.slice(offset, offset + maxBatchSize);
    const isFirstBatch = offset === 0;
    const single = chunk.length === 1 ? chunk[0] : undefined;
    if (single !== undefined) {
      batches.push(buildSingleBatch(single, options, isFirstBatch));
    } else {
      batches.push(buildAlbumBatch(chunk, options, isFirstBatch));
    }
  }
  return batches;
}

/**
 * Send one or more Telegram media attachments through `callTelegramBotApi` and
 * `telegramOutboundBudget`, automatically chunking into 2..10 item albums plus
 * single-item methods and wiring `attach://` multipart parts.
 */
export async function sendTelegramMediaGroups(
  input: SendTelegramMediaGroupsInput,
): Promise<TelegramMediaGroupSendResult> {
  if (input.signal?.aborted) throw abortReason(input.signal);
  const batches = buildTelegramMediaGroupBatches(input.items, {
    chatId: input.chatId,
    ...(input.caption !== undefined && { caption: input.caption }),
    ...(input.parseMode !== undefined && { parseMode: input.parseMode }),
    ...(input.messageThreadId !== undefined && {
      messageThreadId: input.messageThreadId,
    }),
    ...(input.replyToMessageId !== undefined && {
      replyToMessageId: input.replyToMessageId,
    }),
    ...(input.disableNotification !== undefined && {
      disableNotification: input.disableNotification,
    }),
    ...(input.protectContent !== undefined && {
      protectContent: input.protectContent,
    }),
    ...(input.maxBatchSize !== undefined && { maxBatchSize: input.maxBatchSize }),
  });

  const budget = input.budget ?? telegramOutboundBudget({ token: input.token });
  const results: TelegramMediaGroupBatchResult[] = [];
  const allMessageIds: number[] = [];

  for (const batch of batches) {
    if (input.signal?.aborted) throw abortReason(input.signal);
    const raw = await budget.run(
      batch.method,
      batch.params,
      input.signal,
      () =>
        callTelegramBotApi({
          token: input.token,
          method: batch.method,
          params: batch.params,
          ...(batch.files !== undefined && { files: batch.files }),
          ...(input.apiRoot !== undefined && { apiRoot: input.apiRoot }),
          ...(input.fetch !== undefined && { fetch: input.fetch }),
          ...(input.signal !== undefined && { signal: input.signal }),
        }),
      {
        ...(input.lane !== undefined && { lane: input.lane }),
        ...(input.maxWaitMs !== undefined && { maxWaitMs: input.maxWaitMs }),
      },
    );

    const messageIds =
      batch.method === 'sendMediaGroup'
        ? SentMessageListSchema.parse(raw).map((msg) => msg.message_id)
        : [SentMessageSchema.parse(raw).message_id];

    results.push({ method: batch.method, messageIds, result: raw });
    allMessageIds.push(...messageIds);
  }

  return { batches: results, messageIds: allMessageIds };
}
