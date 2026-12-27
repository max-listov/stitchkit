import { z } from 'zod';
import type { SpendStreamHandle } from '../spend/gateway';
import type { LiveSpeechSttEvent, LiveSpeechWord } from '../voice/live-stream-contract';
import { scrubProviderSecrets, type TranscriptPreserver } from './stream-helpers';

/** Start and end offsets (seconds) spanning the words of one Deepgram result. */
export interface DeepgramWordsSpan {
  readonly startSec: number;
  readonly endSec: number;
}

/** Provider-specific transcript frame parsed from Deepgram `Results`. */
export interface DeepgramStreamTranscriptEvent {
  readonly text: string;
  readonly startSec: number;
  readonly durationSec: number;
  readonly isFinal: boolean;
  readonly speechFinal: boolean;
  readonly fromFinalize: boolean;
  readonly wordsSec: DeepgramWordsSpan | null;
  readonly words: readonly LiveSpeechWord[];
  readonly confidence: number | null;
  readonly language: string | null;
}

/** Close summary reported when a Deepgram live stream settles. */
export interface DeepgramStreamCloseInfo {
  readonly durationSec: number;
  readonly requestId: string | null;
  readonly reason: string | null;
  readonly preservedText: string;
}

export interface DeepgramFrameCallbacks {
  readonly onTranscript?: ((event: DeepgramStreamTranscriptEvent) => void) | undefined;
  readonly onUtteranceEnd?: (() => void) | undefined;
  readonly onEvent?: ((event: LiveSpeechSttEvent) => void) | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
}

export interface DeepgramState {
  requestId: string | null;
  maxAudioSec: number;
  metadataDurationSec: number | null;
  isClosed: boolean;
  settled: boolean;
  streamError: Error | null;
  disconnectReason: string | null;
  lastAudioSentMs: number;
  keepAliveTimer: ReturnType<typeof setInterval> | null;
}

const DeepgramResultsMsgSchema = z.looseObject({
  type: z.literal('Results'),
  start: z.number().nonnegative().optional(),
  duration: z.number().nonnegative().optional(),
  is_final: z.boolean().optional(),
  speech_final: z.boolean().optional(),
  from_finalize: z.boolean().optional(),
  channel: z
    .looseObject({
      detected_language: z.string().optional(),
      alternatives: z
        .array(
          z.looseObject({
            transcript: z.string().optional(),
            confidence: z.number().min(0).max(1).optional(),
            languages: z.array(z.string()).optional(),
            words: z
              .array(
                z.looseObject({
                  word: z.string().optional(),
                  punctuated_word: z.string().optional(),
                  start: z.number().nonnegative(),
                  end: z.number().nonnegative(),
                }),
              )
              .optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  metadata: z.looseObject({ request_id: z.string().min(1).optional() }).optional(),
});

const DeepgramMetadataMsgSchema = z.looseObject({
  type: z.literal('Metadata'),
  request_id: z.string().min(1).optional(),
  duration: z.number().nonnegative().optional(),
});

const DeepgramErrorMsgSchema = z.looseObject({
  type: z.literal('Error'),
  description: z.string().optional(),
  message: z.string().optional(),
  err_msg: z.string().optional(),
});

function wordsSpanOf(
  words: readonly { readonly start: number; readonly end: number }[],
): DeepgramWordsSpan | null {
  const first = words[0];
  const last = words.at(-1);
  return first && last
    ? { startSec: first.start, endSec: Math.max(first.start, last.end) }
    : null;
}

function mapDeepgramWords(
  words: readonly {
    readonly word?: string | undefined;
    readonly punctuated_word?: string | undefined;
    readonly start: number;
    readonly end: number;
  }[],
): LiveSpeechWord[] {
  return words.map((entry) => ({
    text: entry.punctuated_word ?? entry.word ?? '',
    startSec: entry.start,
    endSec: Math.max(entry.start, entry.end),
  }));
}

export function handleDeepgramFrame(
  raw: string,
  state: DeepgramState,
  providerName: string,
  secrets: readonly string[],
  preserver: TranscriptPreserver,
  callbacks: DeepgramFrameCallbacks,
): void {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return;
  }
  const meta = DeepgramMetadataMsgSchema.safeParse(json);
  if (meta.success) {
    if (meta.data.request_id) state.requestId = meta.data.request_id;
    if (meta.data.duration !== undefined) state.metadataDurationSec = meta.data.duration;
    return;
  }
  const res = DeepgramResultsMsgSchema.safeParse(json);
  if (res.success) {
    const msg = res.data;
    if (msg.metadata?.request_id) state.requestId = msg.metadata.request_id;
    const startSec = msg.start ?? 0;
    const durationSec = msg.duration ?? 0;
    if (startSec + durationSec > state.maxAudioSec) {
      state.maxAudioSec = startSec + durationSec;
    }
    const alt = msg.channel?.alternatives?.[0];
    const text = alt?.transcript?.trim() ?? '';
    const language = msg.channel?.detected_language ?? alt?.languages?.[0] ?? null;
    const isFinal = msg.is_final === true;
    const speechFinal = msg.speech_final === true;
    const fromFinalize = msg.from_finalize === true;
    if (text.length > 0) {
      if (isFinal) preserver.noteFinal(text);
      else preserver.notePartial(text);
    }
    if (text.length > 0 || speechFinal) {
      const rawWords = alt?.words ?? [];
      const words = mapDeepgramWords(rawWords);
      callbacks.onTranscript?.({
        text,
        startSec,
        durationSec,
        isFinal,
        speechFinal,
        fromFinalize,
        wordsSec: wordsSpanOf(rawWords),
        words,
        confidence: alt?.confidence ?? null,
        language,
      });
      callbacks.onEvent?.({
        kind: 'transcript',
        provider: providerName,
        text,
        isFinal,
        speechFinal,
        fromFinalize,
        startSec,
        durationSec,
        words,
        confidence: alt?.confidence ?? null,
        language,
      });
    }
    return;
  }
  if (
    typeof json === 'object' &&
    json !== null &&
    Reflect.get(json, 'type') === 'UtteranceEnd'
  ) {
    callbacks.onUtteranceEnd?.();
    callbacks.onEvent?.({ kind: 'utterance-end', provider: providerName });
    return;
  }
  const errParsed = DeepgramErrorMsgSchema.safeParse(json);
  if (errParsed.success) {
    const detail = scrubProviderSecrets(
      errParsed.data.description ??
        errParsed.data.message ??
        errParsed.data.err_msg ??
        'Deepgram streaming error',
      secrets,
    );
    const error = new Error(detail);
    state.streamError ??= error;
    state.disconnectReason ??= detail;
    callbacks.onError?.(error);
    callbacks.onEvent?.({
      kind: 'error',
      provider: providerName,
      error,
      reason: detail,
      preservedText: preserver.text(),
    });
  }
}

export async function settleDeepgramStream(
  handle: SpendStreamHandle,
  providerName: string,
  state: DeepgramState,
  secrets: readonly string[],
): Promise<number> {
  const durationSec = state.metadataDurationSec ?? state.maxAudioSec;
  await handle.settle({
    outcome: state.streamError ? 'failed' : 'succeeded',
    rank: 2,
    facts: {
      provider: providerName,
      costStatus: 'unknown',
      ...(state.requestId !== null && { providerRequestId: state.requestId }),
      ...(durationSec > 0 && {
        workUnit: 'seconds',
        workAmount: Math.round(durationSec * 1000) / 1000,
      }),
      ...(state.streamError !== null && {
        failureCode: 'DEEPGRAM_STREAM_ERROR',
        failureMessage: scrubProviderSecrets(state.streamError.message, secrets, 500),
      }),
    },
  });
  return durationSec;
}
