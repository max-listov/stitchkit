/**
 * One growing Telegram answer over a shared outbound budget: either one message edited at
 * Telegram's pace (`view: { kind: 'message' }`), or a native ephemeral rich draft refreshed on
 * a heartbeat (`view: { kind: 'draft', draftId, canStop }`), followed by ordered final delivery.
 *
 * Previews are best-effort: an unchanged edit is success, a 429 pauses the chat through the
 * budget, a deleted message is sent anew, malformed markup on a preview frame is skipped, and
 * a draft failure never cancels delivery. `finish(parts)` is the delivery: it waits for any
 * in-flight preview, edits already-sent parts (re-sending deleted ones), falls back to plain
 * text via `telegramHtmlText` if Telegram refuses markup, and remembers each accepted message
 * so a restart continues in the same messages. A narrow window remains between Telegram
 * accepting a send and `remember` completing.
 */

import { createHash } from 'node:crypto';
import { assertTimerMs } from '../internal/deadline';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import {
  type AnswerTransport,
  editHtmlOrPlain,
  renderDraftMarkdown,
  sendHtmlOrPlain,
  settleFinalPart,
  type TelegramAnswerCall,
  type TelegramAnswerMessage,
  UnreadableSendResultError,
} from './answer-delivery';
import { TELEGRAM_TEXT_LIMIT } from './html/nodes';
import { splitTelegramHtml, telegramHtmlText } from './html/render';
import type { TelegramOutboundBudget } from './outbound-budget';
import { classifyTelegramEditRefusal, classifyTelegramSendFailure } from './send-failure';

const DEFAULT_EVERY_MS = 1_000;
const DEFAULT_DRAFT_HEARTBEAT_MS = 10_000;
const MORE_ELLIPSIS = '…';

/** How a growing answer is previewed while text streams. */
export type TelegramAnswerView =
  | { readonly kind: 'message' }
  | {
      readonly kind: 'draft';
      /** Positive 31-bit Telegram `draft_id` (see {@link telegramDraftId}). */
      readonly draftId: number;
      /** Ask Telegram to show the native Stop button (`can_stop` + `keep_on_stop`). */
      readonly canStop?: boolean;
      /** Interval (ms) to refresh an unchanged ephemeral draft. Default 10 000. */
      readonly heartbeatMs?: number;
    };

/** Optional metadata passed to {@link TelegramAnswer.show}. */
export interface TelegramAnswerShowOptions {
  /** Single-line status shown in Telegram's native `<tg-thinking>` pill in draft mode. */
  readonly thinking?: string | null;
}

/**
 * Configuration for {@link openTelegramAnswer}. `render` turns the latest text into ordered
 * Telegram HTML parts, once per frame shown; a draft shows its Markdown as it is and takes none.
 */
export type TelegramAnswerConfig = {
  readonly call: TelegramAnswerCall;
  readonly budget: TelegramOutboundBudget;
  readonly chatId: number | string;
  readonly replyTo?: number;
  /** Minimum interval (ms) between displayed frames. Default 1 000. */
  readonly everyMs?: number;
  /** Already-delivered messages loaded after a restart so `finish` reuses them. */
  readonly sent?: readonly TelegramAnswerMessage[];
  /** Persists each delivered or edited message part as soon as Telegram accepts it. */
  readonly remember?: (
    part: number,
    message: TelegramAnswerMessage,
  ) => void | Promise<void>;
  /** Optional observer for non-fatal preview/draft failures. */
  readonly onFrameError?: (error: unknown) => void;
  /** Optional monotonic clock for tests (defaults to `performance.now`). */
  readonly now?: () => number;
} & (
  | {
      readonly view?: Extract<TelegramAnswerView, { kind: 'message' }>;
      readonly render: (text: string) => readonly string[];
    }
  | {
      readonly view: Extract<TelegramAnswerView, { kind: 'draft' }>;
      readonly render?: never;
    }
);

/** Live handle for a growing Telegram answer. */
export interface TelegramAnswer {
  /** Queue the latest streamed text to be shown at the configured pace. */
  show(text: string, options?: TelegramAnswerShowOptions): void;
  /** Deliver the final HTML parts in order; returns message IDs (`[]` if recipient is unreachable). */
  finish(parts: readonly string[]): Promise<number[]>;
  /** Stop future preview frames and heartbeats; what is shown stays as it is. */
  stop(): void;
  /**
   * What the person currently sees, without the `…` of a preview; in draft mode, the last draft.
   * A preview shows what fits in one message: keep the full text yourself.
   */
  readonly shown: readonly string[];
}

/** Deterministic non-zero 31-bit Telegram `draft_id` derived from a stable key. */
export function telegramDraftId(key: string): number {
  if (key.length === 0) {
    throw new TypeError('telegramDraftId requires a non-empty key');
  }
  const digest = createHash('sha256').update(key).digest();
  return (digest.readUInt32BE(0) % 2_000_000_000) + 1;
}

function validateAnswerConfig(config: TelegramAnswerConfig): {
  readonly everyMs: number;
  readonly view: TelegramAnswerView;
  readonly heartbeatMs: number;
} {
  assertTimerMs('openTelegramAnswer.everyMs', config.everyMs, { min: 0 });
  const everyMs = config.everyMs ?? DEFAULT_EVERY_MS;
  const view: TelegramAnswerView = config.view ?? { kind: 'message' };
  let heartbeatMs = DEFAULT_DRAFT_HEARTBEAT_MS;
  if (view.kind === 'draft') {
    assertPositiveSafeInteger(
      'openTelegramAnswer.view.draftId',
      view.draftId,
      RangeError,
    );
    assertTimerMs('openTelegramAnswer.view.heartbeatMs', view.heartbeatMs);
    heartbeatMs = view.heartbeatMs ?? DEFAULT_DRAFT_HEARTBEAT_MS;
  }
  return { everyMs, view, heartbeatMs };
}

interface AnswerPreviewState {
  readonly transport: AnswerTransport;
  readonly messages: TelegramAnswerMessage[];
  readonly render: ((text: string) => readonly string[]) | undefined;
  readonly savePart: (part: number, id: number, html: string) => Promise<number>;
  readonly onFrameError: ((error: unknown) => void) | undefined;
  readonly signal: AbortSignal;
  readonly now: () => number;
  written: string;
  thinking: string | null;
  dirty: boolean;
  forceHeartbeat: boolean;
  stopped: boolean;
  truncatedPreview: boolean;
  lastDraftPayload: string | null;
  lastFrameAt: number;
}

/** A message remembered in the middle of a preview: more of the answer was still to come. */
function endsWithMore(message: TelegramAnswerMessage | undefined): boolean {
  return message?.html.endsWith(MORE_ELLIPSIS) ?? false;
}

/** What the growing message shows: the first part, and `…` within the same limit when more follows. */
function messageFrame(
  parts: readonly string[],
): { readonly html: string; readonly isMulti: boolean } | null {
  const [first] = parts;
  if (!first) return null;
  if (parts.length === 1) return { html: first, isMulti: false };
  const room = TELEGRAM_TEXT_LIMIT - MORE_ELLIPSIS.length;
  const fitting =
    telegramHtmlText(first).length <= room
      ? first
      : (splitTelegramHtml(first, { limit: room })[0] ?? '');
  return { html: `${fitting}${MORE_ELLIPSIS}`, isMulti: true };
}

async function runMessagePreview(state: AnswerPreviewState): Promise<void> {
  let frame: ReturnType<typeof messageFrame>;
  try {
    frame = messageFrame(state.render?.(state.written) ?? []);
  } catch (error) {
    state.lastFrameAt = state.now();
    state.onFrameError?.(error);
    return;
  }
  if (!frame) return;
  const { html, isMulti } = frame;
  if (html === state.messages[0]?.html) return;
  const grown = state.messages[0];
  try {
    if (grown) {
      await editHtmlOrPlain(state.transport, grown.id, html, false, state.signal);
      state.truncatedPreview = isMulti;
      await state.savePart(0, grown.id, html);
    } else {
      const sent = await sendHtmlOrPlain(
        state.transport,
        html,
        true,
        false,
        state.signal,
      );
      state.truncatedPreview = isMulti;
      await state.savePart(0, sent.id, sent.text);
    }
  } catch (error) {
    if (state.signal.aborted) return;
    if (error instanceof UnreadableSendResultError) state.stopped = true;
    const sendFailure = classifyTelegramSendFailure(error);
    const editRefusal = classifyTelegramEditRefusal(error);
    if (sendFailure.reason === 'rate-limited') {
      state.dirty = true;
    } else if (
      grown &&
      (editRefusal === 'message-gone' || editRefusal === 'message-locked')
    ) {
      state.messages.length = 0;
      state.truncatedPreview = false;
      state.dirty = true;
    } else if (sendFailure.recipientUnreachable) {
      state.stopped = true;
    } else if (sendFailure.reason === 'message-invalid') {
      // Broken intermediate markup: skip this preview frame; final delivery falls back to plain text.
    } else {
      state.onFrameError?.(error);
    }
  } finally {
    state.lastFrameAt = state.now();
  }
}

async function runDraftPreview(
  state: AnswerPreviewState,
  draftView: Extract<TelegramAnswerView, { kind: 'draft' }>,
): Promise<void> {
  const payloadText = renderDraftMarkdown(state.written, state.thinking);
  const isHeartbeat = state.forceHeartbeat;
  state.forceHeartbeat = false;
  if (!payloadText) return;
  if (!isHeartbeat && payloadText === state.lastDraftPayload) return;
  const payload: Record<string, unknown> = {
    chat_id: state.transport.chatId,
    draft_id: draftView.draftId,
    rich_message: { markdown: payloadText },
    ...(draftView.canStop && { can_stop: true, keep_on_stop: true }),
  };
  try {
    await state.transport.budget.run('sendRichMessageDraft', payload, state.signal, () =>
      state.transport.call('sendRichMessageDraft', payload),
    );
    state.lastDraftPayload = payloadText;
  } catch (error) {
    if (state.signal.aborted) return;
    const sendFailure = classifyTelegramSendFailure(error);
    if (sendFailure.recipientUnreachable) state.stopped = true;
    else if (sendFailure.reason === 'rate-limited') state.dirty = true;
    else state.onFrameError?.(error);
  } finally {
    state.lastFrameAt = state.now();
  }
}

/** Open one growing Telegram answer (message-edit or rich-draft preview plus final delivery). */
export function openTelegramAnswer(config: TelegramAnswerConfig): TelegramAnswer {
  const { everyMs, view, heartbeatMs } = validateAnswerConfig(config);
  const { call, budget, chatId, replyTo, render, remember, onFrameError } = config;
  const transport: AnswerTransport = { call, budget, chatId, replyTo };
  const now = config.now ?? (() => performance.now());
  const frames = new AbortController();
  const messages: TelegramAnswerMessage[] = (config.sent ?? []).map((item) => ({
    ...item,
  }));

  async function savePart(part: number, id: number, html: string): Promise<number> {
    messages[part] = { id, html };
    await remember?.(part, { id, html });
    return id;
  }

  const state: AnswerPreviewState = {
    transport,
    messages,
    render,
    savePart,
    onFrameError,
    signal: frames.signal,
    now,
    written: '',
    thinking: null,
    dirty: false,
    forceHeartbeat: false,
    stopped: false,
    truncatedPreview: messages.length === 1 && endsWithMore(messages[0]),
    lastDraftPayload: null,
    lastFrameAt: Number.NEGATIVE_INFINITY,
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;

  async function runFrame(): Promise<void> {
    state.dirty = false;
    try {
      await budget.waitUntilResumed(frames.signal, { chatId });
    } catch (error) {
      if (!frames.signal.aborted) onFrameError?.(error);
      return;
    }
    if (state.stopped || frames.signal.aborted) return;
    if (view.kind === 'draft') await runDraftPreview(state, view);
    else await runMessagePreview(state);
  }

  function clearHeartbeat(): void {
    if (heartbeatTimer !== null) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function scheduleHeartbeat(): void {
    if (
      state.stopped ||
      view.kind !== 'draft' ||
      state.lastDraftPayload === null ||
      heartbeatTimer !== null ||
      state.dirty ||
      inFlight !== null
    ) {
      return;
    }
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      if (state.stopped || state.lastDraftPayload === null) return;
      state.dirty = true;
      state.forceHeartbeat = true;
      schedule();
    }, heartbeatMs);
  }

  function schedule(): void {
    if (state.stopped || !state.dirty || timer !== null || inFlight !== null) return;
    clearHeartbeat();
    const wait = Math.max(0, state.lastFrameAt + everyMs - now());
    timer = setTimeout(() => {
      timer = null;
      inFlight = runFrame().finally(() => {
        inFlight = null;
        if (!state.stopped) {
          schedule();
          scheduleHeartbeat();
        }
      });
    }, wait);
  }

  function stop(): void {
    state.stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    clearHeartbeat();
    frames.abort();
  }

  return {
    show(text, options) {
      if (state.stopped) return;
      state.written = text;
      state.thinking = options?.thinking ?? null;
      state.dirty = true;
      schedule();
    },
    async finish(parts) {
      stop();
      await inFlight;
      const delivered: number[] = [];
      try {
        for (const [index, html] of parts.entries()) {
          delivered.push(
            await settleFinalPart(
              transport,
              messages[index],
              index,
              html,
              state.truncatedPreview,
              async (part, id, savedText) => {
                if (part === 0) state.truncatedPreview = false;
                return savePart(part, id, savedText);
              },
            ),
          );
        }
      } catch (error) {
        if (!classifyTelegramSendFailure(error).recipientUnreachable) throw error;
      }
      return delivered;
    },
    stop,
    get shown(): readonly string[] {
      if (messages.length > 0) {
        return messages.map((message, index) =>
          index === 0 && state.truncatedPreview && endsWithMore(message)
            ? message.html.slice(0, -MORE_ELLIPSIS.length)
            : message.html,
        );
      }
      return state.lastDraftPayload !== null ? [state.lastDraftPayload] : [];
    },
  };
}
