/**
 * Forum topic primitives for Telegram supergroups: closed icon color allowlist,
 * name validation, budgeted `createForumTopic`, and single-flight `ensure` with
 * optional lost-topic replacement.
 */

import { z } from 'zod';
import { abortReason, raceAbort } from '../internal/abort-race';
import {
  assertPositiveSafeInteger,
  isPositiveSafeInteger,
} from '../internal/positive-integer';
import { callTelegramBotApi } from './bot-api';
import {
  resolveTelegramForumTopicIconId,
  type TelegramForumTopicIconInput,
} from './forum-topic-icons';
import type { TelegramChatId } from './operator-channel';
import {
  type TelegramOutboundBudget,
  type TelegramOutboundLane,
  telegramOutboundBudget,
} from './outbound-budget';
import type { TelegramFetch } from './transport';

/** Minimum character length Telegram Bot API accepts for a forum topic name. */
export const TELEGRAM_FORUM_TOPIC_NAME_MIN = 1;
/** Maximum character length Telegram Bot API accepts for a forum topic name. */
export const TELEGRAM_FORUM_TOPIC_NAME_MAX = 128;

/**
 * The six RGB icon colors accepted by Telegram's `createForumTopic`.
 * Verified against https://core.telegram.org/bots/api#createforumtopic.
 */
export const TELEGRAM_FORUM_TOPIC_ICON_COLORS = [
  7322096, 16766590, 13338331, 9367192, 16749490, 16478047,
] as const;

/** Allowed RGB integer color for a Telegram forum topic icon. */
export type TelegramForumTopicIconColor =
  (typeof TELEGRAM_FORUM_TOPIC_ICON_COLORS)[number];

/** Zod schema validating Telegram's six allowed forum topic `icon_color` values. */
export const TelegramForumTopicIconColorSchema = z.union([
  z.literal(7322096),
  z.literal(16766590),
  z.literal(13338331),
  z.literal(9367192),
  z.literal(16749490),
  z.literal(16478047),
]);

/** Parsed forum topic returned by Telegram's `createForumTopic`. */
export const TelegramForumTopicSchema = z.strictObject({
  messageThreadId: z.int().positive(),
  name: z.string().min(TELEGRAM_FORUM_TOPIC_NAME_MIN).max(TELEGRAM_FORUM_TOPIC_NAME_MAX),
  iconColor: TelegramForumTopicIconColorSchema,
  iconCustomEmojiId: z.string().min(1).optional(),
});
/** Forum topic record inferred from `TelegramForumTopicSchema`. */
export type TelegramForumTopic = z.infer<typeof TelegramForumTopicSchema>;

const WireForumTopicSchema = z
  .object({
    message_thread_id: z.int().positive(),
    name: z.string().min(1),
    icon_color: TelegramForumTopicIconColorSchema,
    icon_custom_emoji_id: z.string().min(1).optional(),
  })
  .loose();

/** Input for {@link createTelegramForumTopic}. */
export interface CreateTelegramForumTopicInput {
  readonly token: string;
  readonly chatId: TelegramChatId;
  readonly name: string;
  readonly iconColor?: TelegramForumTopicIconColor;
  /** Typed forum topic icon key, catalog emoji, or numeric `custom_emoji_id`. Mutually exclusive with `iconCustomEmojiId`. */
  readonly icon?: TelegramForumTopicIconInput;
  readonly iconCustomEmojiId?: string;
  readonly apiRoot?: string;
  readonly fetch?: TelegramFetch;
  readonly signal?: AbortSignal;
  /** Outbound budget to run `createForumTopic` through. Default: the token's shared `telegramOutboundBudget`. */
  readonly budget?: TelegramOutboundBudget;
  /** Outbound budget lane. Default `'interactive'`. */
  readonly lane?: TelegramOutboundLane;
  /** Maximum time to wait in the outbound budget queue before failing closed. */
  readonly maxWaitMs?: number;
}

/** Input for {@link editTelegramForumTopic}. */
export interface EditTelegramForumTopicInput {
  readonly token: string;
  readonly chatId: TelegramChatId;
  readonly messageThreadId: number;
  readonly name?: string;
  /** Typed forum topic icon key, catalog emoji, or numeric `custom_emoji_id`. Mutually exclusive with `iconCustomEmojiId` and `clearIcon`. */
  readonly icon?: TelegramForumTopicIconInput;
  readonly iconCustomEmojiId?: string;
  /** When `true`, sends `icon_custom_emoji_id: ""` to remove the custom icon and revert to the topic's color icon. */
  readonly clearIcon?: boolean;
  readonly apiRoot?: string;
  readonly fetch?: TelegramFetch;
  readonly signal?: AbortSignal;
  /** Outbound budget to run `editForumTopic` through. Default: the token's shared `telegramOutboundBudget`. */
  readonly budget?: TelegramOutboundBudget;
  /** Outbound budget lane. Default `'interactive'`. */
  readonly lane?: TelegramOutboundLane;
  /** Maximum time to wait in the outbound budget queue before failing closed. */
  readonly maxWaitMs?: number;
}

/** Persistence port mapping `(chatId, key)` to Telegram `message_thread_id`. */
export interface TelegramForumTopicStore {
  get(
    chatId: TelegramChatId,
    key: string,
  ): Promise<number | null | undefined> | number | null | undefined;
  set(chatId: TelegramChatId, key: string, messageThreadId: number): Promise<void> | void;
  delete?(chatId: TelegramChatId, key: string): Promise<void> | void;
}

/** Input for {@link ensureTelegramForumTopic}. */
export interface EnsureTelegramForumTopicInput extends CreateTelegramForumTopicInput {
  /** Application key for this topic inside `chatId` (single-flight deduplicated per `(store, chatId, key)`). */
  readonly key: string;
  /** Persistence store keeping `messageThreadId` for `(chatId, key)`. */
  readonly store: TelegramForumTopicStore;
  /**
   * When set to a deleted thread id (for example after a `thread-not-found` refusal),
   * replaces the stored binding only if it still points to `replaceThreadId`; if another
   * concurrent caller already recreated the topic, returns the new id without duplicating it.
   */
  readonly replaceThreadId?: number;
}

/** Result of {@link ensureTelegramForumTopic}. */
export type EnsureTelegramForumTopicResult =
  | {
      readonly messageThreadId: number;
      readonly created: false;
    }
  | {
      readonly messageThreadId: number;
      readonly created: true;
      readonly topic: TelegramForumTopic;
    };

/** Validate and trim a Telegram forum topic name (`1..128` characters). */
export function validateTelegramForumTopicName(name: string): string {
  if (typeof name !== 'string') {
    throw new TypeError('Forum topic name must be a string');
  }
  const trimmed = name.trim();
  if (
    trimmed.length < TELEGRAM_FORUM_TOPIC_NAME_MIN ||
    trimmed.length > TELEGRAM_FORUM_TOPIC_NAME_MAX
  ) {
    throw new RangeError(
      `Forum topic name must be between ${TELEGRAM_FORUM_TOPIC_NAME_MIN} and ${TELEGRAM_FORUM_TOPIC_NAME_MAX} characters`,
    );
  }
  return trimmed;
}

function validateCustomEmojiId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError('iconCustomEmojiId must be a non-empty string when provided');
  }
  return value.trim();
}

function validateTopicKey(key: string): string {
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw new TypeError('Forum topic key must be a non-empty string');
  }
  return key.trim();
}

function isStoredThreadId(value: number | null | undefined): value is number {
  return isPositiveSafeInteger(value);
}

function resolveTopicIconCustomEmojiId(input: {
  readonly icon?: TelegramForumTopicIconInput;
  readonly iconCustomEmojiId?: string;
}): string | undefined {
  if (input.icon !== undefined && input.iconCustomEmojiId !== undefined) {
    throw new TypeError('Pass either icon or iconCustomEmojiId, not both');
  }
  if (input.icon !== undefined) {
    return resolveTelegramForumTopicIconId(input.icon);
  }
  return validateCustomEmojiId(input.iconCustomEmojiId);
}

/** Create one Telegram forum topic through `callTelegramBotApi` and `telegramOutboundBudget`. */
export async function createTelegramForumTopic(
  input: CreateTelegramForumTopicInput,
): Promise<TelegramForumTopic> {
  const name = validateTelegramForumTopicName(input.name);
  const iconColor =
    input.iconColor !== undefined
      ? TelegramForumTopicIconColorSchema.parse(input.iconColor)
      : undefined;
  const iconCustomEmojiId = resolveTopicIconCustomEmojiId(input);
  if (input.signal?.aborted) throw abortReason(input.signal);

  const params: Record<string, unknown> = {
    chat_id: input.chatId,
    name,
    ...(iconColor !== undefined && { icon_color: iconColor }),
    ...(iconCustomEmojiId !== undefined && {
      icon_custom_emoji_id: iconCustomEmojiId,
    }),
  };
  const budget = input.budget ?? telegramOutboundBudget({ token: input.token });
  const raw = await budget.run(
    'createForumTopic',
    params,
    input.signal,
    () =>
      callTelegramBotApi({
        token: input.token,
        method: 'createForumTopic',
        params,
        ...(input.signal !== undefined && { signal: input.signal }),
        ...(input.apiRoot !== undefined && { apiRoot: input.apiRoot }),
        ...(input.fetch !== undefined && { fetch: input.fetch }),
      }),
    {
      ...(input.lane !== undefined && { lane: input.lane }),
      ...(input.maxWaitMs !== undefined && { maxWaitMs: input.maxWaitMs }),
    },
  );
  const parsed = WireForumTopicSchema.parse(raw);
  return TelegramForumTopicSchema.parse({
    messageThreadId: parsed.message_thread_id,
    name: parsed.name,
    iconColor: parsed.icon_color,
    ...(parsed.icon_custom_emoji_id !== undefined && {
      iconCustomEmojiId: parsed.icon_custom_emoji_id,
    }),
  });
}

/** Edit an existing Telegram forum topic's name and/or icon through `callTelegramBotApi` and `telegramOutboundBudget`. */
export async function editTelegramForumTopic(
  input: EditTelegramForumTopicInput,
): Promise<true> {
  assertPositiveSafeInteger('messageThreadId', input.messageThreadId, RangeError);
  const name =
    input.name !== undefined ? validateTelegramForumTopicName(input.name) : undefined;
  if (
    input.clearIcon === true &&
    (input.icon !== undefined || input.iconCustomEmojiId !== undefined)
  ) {
    throw new TypeError('clearIcon cannot be combined with icon or iconCustomEmojiId');
  }
  const iconCustomEmojiId =
    input.clearIcon === true ? '' : resolveTopicIconCustomEmojiId(input);
  if (name === undefined && iconCustomEmojiId === undefined) {
    throw new TypeError(
      'editTelegramForumTopic requires at least one of name, icon, iconCustomEmojiId, or clearIcon',
    );
  }
  if (input.signal?.aborted) throw abortReason(input.signal);

  const params: Record<string, unknown> = {
    chat_id: input.chatId,
    message_thread_id: input.messageThreadId,
    ...(name !== undefined && { name }),
    ...(iconCustomEmojiId !== undefined && {
      icon_custom_emoji_id: iconCustomEmojiId,
    }),
  };
  const budget = input.budget ?? telegramOutboundBudget({ token: input.token });
  const raw = await budget.run(
    'editForumTopic',
    params,
    input.signal,
    () =>
      callTelegramBotApi({
        token: input.token,
        method: 'editForumTopic',
        params,
        ...(input.signal !== undefined && { signal: input.signal }),
        ...(input.apiRoot !== undefined && { apiRoot: input.apiRoot }),
        ...(input.fetch !== undefined && { fetch: input.fetch }),
      }),
    {
      ...(input.lane !== undefined && { lane: input.lane }),
      ...(input.maxWaitMs !== undefined && { maxWaitMs: input.maxWaitMs }),
    },
  );
  return z.literal(true).parse(raw);
}

interface InFlightEnsure {
  readonly controller: AbortController;
  readonly promise: Promise<EnsureTelegramForumTopicResult>;
  waiters: number;
}

const flightsByStore = new WeakMap<
  TelegramForumTopicStore,
  Map<string, InFlightEnsure>
>();

function storeFlightMap(store: TelegramForumTopicStore): Map<string, InFlightEnsure> {
  let map = flightsByStore.get(store);
  if (!map) {
    map = new Map<string, InFlightEnsure>();
    flightsByStore.set(store, map);
  }
  return map;
}

async function waitForFlight(
  flight: InFlightEnsure,
  signal: AbortSignal | undefined,
  onOrphanCancel: (reason: unknown) => void,
): Promise<EnsureTelegramForumTopicResult> {
  flight.waiters += 1;
  let released = false;
  const detach = (cancelReason?: unknown): void => {
    if (released) return;
    released = true;
    flight.waiters -= 1;
    if (flight.waiters === 0 && cancelReason !== undefined) {
      onOrphanCancel(cancelReason);
    }
  };
  if (!signal) {
    try {
      return await flight.promise;
    } finally {
      detach();
    }
  }
  const onAbort = (): void => {
    detach(abortReason(signal));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await raceAbort(flight.promise, signal);
  } finally {
    signal.removeEventListener('abort', onAbort);
    detach();
  }
}

/**
 * Ensure a forum topic exists for `(chatId, key)` with in-flight deduplication per store.
 *
 * Existing stored bindings are returned untouched so manual renames or icon changes by
 * the chat owner are never overwritten. Pass `replaceThreadId` after a `thread-not-found`
 * refusal to unlink and recreate only if the store still holds that deleted thread id.
 */
export async function ensureTelegramForumTopic(
  input: EnsureTelegramForumTopicInput,
): Promise<EnsureTelegramForumTopicResult> {
  const key = validateTopicKey(input.key);
  const name = validateTelegramForumTopicName(input.name);
  const iconColor =
    input.iconColor !== undefined
      ? TelegramForumTopicIconColorSchema.parse(input.iconColor)
      : undefined;
  const iconCustomEmojiId = resolveTopicIconCustomEmojiId(input);
  if (input.replaceThreadId !== undefined) {
    assertPositiveSafeInteger('replaceThreadId', input.replaceThreadId, RangeError);
  }
  if (input.signal?.aborted) throw abortReason(input.signal);

  const flights = storeFlightMap(input.store);
  const flightKey = `${String(input.chatId)}\0${key}`;
  const existingFlight = flights.get(flightKey);
  if (existingFlight !== undefined) {
    return waitForFlight(existingFlight, input.signal, (reason) => {
      if (flights.get(flightKey) === existingFlight) flights.delete(flightKey);
      existingFlight.controller.abort(reason);
    });
  }

  const stored = await input.store.get(input.chatId, key);
  if (input.signal?.aborted) throw abortReason(input.signal);
  if (isStoredThreadId(stored) && stored !== input.replaceThreadId) {
    return { messageThreadId: stored, created: false };
  }

  // Re-check flights after the async store read so two concurrent misses coalesce cleanly.
  const racedFlight = flights.get(flightKey);
  if (racedFlight !== undefined) {
    return waitForFlight(racedFlight, input.signal, (reason) => {
      if (flights.get(flightKey) === racedFlight) flights.delete(flightKey);
      racedFlight.controller.abort(reason);
    });
  }

  const controller = new AbortController();
  const flight: InFlightEnsure = {
    controller,
    waiters: 0,
    promise: Promise.resolve().then(async (): Promise<EnsureTelegramForumTopicResult> => {
      try {
        const latest = await input.store.get(input.chatId, key);
        if (isStoredThreadId(latest) && latest !== input.replaceThreadId) {
          return { messageThreadId: latest, created: false };
        }
        if (isStoredThreadId(latest) && latest === input.replaceThreadId) {
          await input.store.delete?.(input.chatId, key);
        }
        const topic = await createTelegramForumTopic({
          token: input.token,
          chatId: input.chatId,
          name,
          ...(iconColor !== undefined && { iconColor }),
          ...(iconCustomEmojiId !== undefined && { iconCustomEmojiId }),
          ...(input.apiRoot !== undefined && { apiRoot: input.apiRoot }),
          ...(input.fetch !== undefined && { fetch: input.fetch }),
          ...(input.budget !== undefined && { budget: input.budget }),
          ...(input.lane !== undefined && { lane: input.lane }),
          ...(input.maxWaitMs !== undefined && { maxWaitMs: input.maxWaitMs }),
          signal: controller.signal,
        });
        await input.store.set(input.chatId, key, topic.messageThreadId);
        return { messageThreadId: topic.messageThreadId, created: true, topic };
      } finally {
        if (flights.get(flightKey) === flight) flights.delete(flightKey);
      }
    }),
  };
  flights.set(flightKey, flight);
  return waitForFlight(flight, input.signal, (reason) => {
    if (flights.get(flightKey) === flight) flights.delete(flightKey);
    flight.controller.abort(reason);
  });
}
