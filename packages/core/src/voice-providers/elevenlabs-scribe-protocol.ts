import { z } from 'zod';

/**
 * ElevenLabs Scribe Realtime wire protocol schemas, frame classifier, query language normalizer,
 * and keyterm budget filter.
 */

/** Default ElevenLabs Scribe realtime streaming model identifier. */
export const DEFAULT_ELEVENLABS_SCRIBE_MODEL = 'scribe_v3_live';

/** Supported PCM audio format query values for ElevenLabs Scribe Realtime. */
export const ElevenLabsScribeAudioFormatSchema = z.enum(['pcm_16000']);
/** Audio format accepted by ElevenLabs Scribe Realtime. */
export type ElevenLabsScribeAudioFormat = z.output<
  typeof ElevenLabsScribeAudioFormatSchema
>;

/** Supported commit strategies for ElevenLabs Scribe Realtime. */
export const ElevenLabsScribeCommitStrategySchema = z.enum(['manual', 'vad']);
/** Commit strategy accepted by ElevenLabs Scribe Realtime. */
export type ElevenLabsScribeCommitStrategy = z.output<
  typeof ElevenLabsScribeCommitStrategySchema
>;

/** Word timestamp entry returned by ElevenLabs Scribe Realtime. */
export interface ElevenLabsScribeWord {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly type?: string | undefined;
  readonly logprob?: number | undefined;
}

/** Parsed non-error message emitted by ElevenLabs Scribe Realtime. */
export type ElevenLabsScribeMessage =
  | {
      readonly messageType: 'session_started';
      readonly sessionId: string | null;
    }
  | {
      readonly messageType: 'partial_transcript';
      readonly text: string;
    }
  | {
      readonly messageType: 'committed_transcript';
      readonly text: string;
    }
  | {
      readonly messageType: 'committed_transcript_with_timestamps';
      readonly text: string;
      readonly languageCode: string | null;
      readonly words: readonly ElevenLabsScribeWord[];
    }
  | {
      readonly messageType: 'commit_throttled' | 'insufficient_audio_activity';
      readonly detail: string;
    };

/** Result of classifying one decoded JSON frame from ElevenLabs Scribe Realtime. */
export type ParsedScribeFrame =
  | { readonly kind: 'message'; readonly message: ElevenLabsScribeMessage }
  | { readonly kind: 'error'; readonly refusal: string; readonly detail: string }
  | { readonly kind: 'ignore' };

const SessionStartedSchema = z.looseObject({
  message_type: z.literal('session_started'),
  session_id: z.string().min(1).optional(),
});

const PartialTranscriptSchema = z.looseObject({
  message_type: z.literal('partial_transcript'),
  text: z.string().default(''),
});

const CommittedTranscriptSchema = z.looseObject({
  message_type: z.literal('committed_transcript'),
  text: z.string().default(''),
});

const ScribeWordSchema = z.looseObject({
  text: z.string().default(''),
  start: z.number().nonnegative().optional(),
  end: z.number().nonnegative().optional(),
  type: z.string().optional(),
  logprob: z.number().optional(),
});

const CommittedTranscriptWithTimestampsSchema = z.looseObject({
  message_type: z.literal('committed_transcript_with_timestamps'),
  text: z.string().default(''),
  language_code: z.string().nullable().optional(),
  words: z.array(ScribeWordSchema).optional(),
});

const NoticeFrameSchema = z.looseObject({
  message_type: z.enum(['commit_throttled', 'insufficient_audio_activity']),
  error: z.string().optional(),
  message: z.string().optional(),
});

const ErrorMessageTypeSchema = z.looseObject({
  message_type: z.string().min(1),
  error: z.string().optional(),
  message: z.string().optional(),
});

const BareErrorFrameSchema = z.looseObject({
  error: z.string().min(1),
  message: z.string().optional(),
});

const FATAL_ERROR_MESSAGE_TYPES = new Set([
  'error',
  'auth_error',
  'quota_exceeded',
  'rate_limited',
  'transcriber_error',
  'input_error',
  'unaccepted_terms',
  'queue_overflow',
  'resource_exhausted',
  'session_time_limit_exceeded',
  'chunk_size_exceeded',
]);

const LIVE_KEYTERMS_MAX = 100;
const LIVE_KEYTERMS_CHARS_MAX = 1_000;

/** Normalize a language hint for Scribe's `language_code` query parameter, omitting `'multi'` and blanks. */
export function normalizeScribeQueryLanguage(
  languageCode: string | undefined,
): string | undefined {
  if (!languageCode) return undefined;
  const trimmed = languageCode.trim();
  if (!trimmed) return undefined;
  const base = (trimmed.split(/[-_]/)[0] ?? '').toLowerCase();
  if (!base || base === 'multi') return undefined;
  return base;
}

/** Deduplicate and cap realtime Scribe keyterms to the provider's 100-term / 1000-char limits. */
export function liveScribeKeyterms(terms: readonly string[] | undefined): string[] {
  const kept = new Map<string, string>();
  let characters = 0;
  for (const raw of terms ?? []) {
    const term = raw.replace(/[\p{Cc}\s]+/gu, ' ').trim();
    const key = term.toLowerCase();
    if (term.length < 2 || kept.has(key)) continue;
    if (kept.size >= LIVE_KEYTERMS_MAX) break;
    if (characters + term.length > LIVE_KEYTERMS_CHARS_MAX) continue;
    characters += term.length;
    kept.set(key, term);
  }
  return [...kept.values()];
}

/** Classify one decoded JSON frame from ElevenLabs Scribe Realtime into a typed message, error, or ignore. */
export function parseScribeFrame(json: unknown): ParsedScribeFrame {
  const started = SessionStartedSchema.safeParse(json);
  if (started.success) {
    return {
      kind: 'message',
      message: {
        messageType: 'session_started',
        sessionId: started.data.session_id ?? null,
      },
    };
  }
  const partial = PartialTranscriptSchema.safeParse(json);
  if (partial.success) {
    return {
      kind: 'message',
      message: { messageType: 'partial_transcript', text: partial.data.text },
    };
  }
  const withTs = CommittedTranscriptWithTimestampsSchema.safeParse(json);
  if (withTs.success) {
    const words: ElevenLabsScribeWord[] = [];
    for (const rawWord of withTs.data.words ?? []) {
      if (rawWord.start === undefined || rawWord.end === undefined) continue;
      words.push({
        text: rawWord.text,
        start: rawWord.start,
        end: Math.max(rawWord.start, rawWord.end),
        ...(rawWord.type !== undefined && { type: rawWord.type }),
        ...(rawWord.logprob !== undefined && { logprob: rawWord.logprob }),
      });
    }
    return {
      kind: 'message',
      message: {
        messageType: 'committed_transcript_with_timestamps',
        text: withTs.data.text,
        languageCode: withTs.data.language_code ?? null,
        words,
      },
    };
  }
  const committed = CommittedTranscriptSchema.safeParse(json);
  if (committed.success) {
    return {
      kind: 'message',
      message: { messageType: 'committed_transcript', text: committed.data.text },
    };
  }
  const notice = NoticeFrameSchema.safeParse(json);
  if (notice.success) {
    return {
      kind: 'message',
      message: {
        messageType: notice.data.message_type,
        detail: notice.data.error ?? notice.data.message ?? notice.data.message_type,
      },
    };
  }
  const typedErr = ErrorMessageTypeSchema.safeParse(json);
  if (
    typedErr.success &&
    (FATAL_ERROR_MESSAGE_TYPES.has(typedErr.data.message_type) ||
      typedErr.data.message_type.endsWith('_error') ||
      typedErr.data.message_type.endsWith('_exceeded'))
  ) {
    return {
      kind: 'error',
      refusal: typedErr.data.message_type,
      detail: typedErr.data.error ?? typedErr.data.message ?? typedErr.data.message_type,
    };
  }
  const bareErr = BareErrorFrameSchema.safeParse(json);
  if (bareErr.success) {
    return {
      kind: 'error',
      refusal: bareErr.data.error,
      detail: bareErr.data.message ?? bareErr.data.error,
    };
  }
  return { kind: 'ignore' };
}
