import type { SpendStreamHandle } from '../spend/gateway';
import type { LiveSpeechSttEvent, LiveSpeechWord } from '../voice/live-stream-contract';
import {
  type ElevenLabsScribeAudioFormat,
  type ElevenLabsScribeCommitStrategy,
  type ElevenLabsScribeMessage,
  normalizeScribeQueryLanguage,
  parseScribeFrame,
} from './elevenlabs-scribe-protocol';
import {
  ElevenLabsProviderError,
  scrubProviderSecrets,
  type TranscriptPreserver,
} from './stream-helpers';

const SCRIBE_SAMPLE_RATE = 16_000;
const PCM16_BYTES_PER_SECOND = SCRIBE_SAMPLE_RATE * 2;

/** Close summary reported when an ElevenLabs Scribe Realtime stream settles. */
export interface ElevenLabsScribeCloseInfo {
  readonly durationSec: number;
  readonly sessionId: string | null;
  readonly reason: string | null;
  readonly preservedText: string;
}

export interface ScribeRuntimeState {
  sessionId: string | null;
  audioBytesSent: number;
  isClosed: boolean;
  settlePromise: Promise<void> | null;
  settledInfo: ElevenLabsScribeCloseInfo | null;
  streamError: Error | null;
  disconnectReason: string | null;
  lastNotice: string | null;
}

export function buildScribeQuery(input: {
  readonly model: string;
  readonly audioFormat: ElevenLabsScribeAudioFormat;
  readonly commitStrategy: ElevenLabsScribeCommitStrategy;
  readonly includeTimestamps: boolean;
  readonly queryLanguage: string | undefined;
  readonly secondaryLanguages: readonly string[] | undefined;
  readonly keyterms: readonly string[];
}): URLSearchParams {
  const query = new URLSearchParams({
    model_id: input.model,
    audio_format: input.audioFormat,
    commit_strategy: input.commitStrategy,
    include_timestamps: String(input.includeTimestamps),
    include_language_detection: 'true',
    ...(input.queryLanguage !== undefined && { language_code: input.queryLanguage }),
  });
  for (const code of input.secondaryLanguages ?? []) {
    const language = normalizeScribeQueryLanguage(code);
    if (language && input.queryLanguage && language !== input.queryLanguage) {
      query.append('secondary_languages', language);
    }
  }
  for (const term of input.keyterms) query.append('keyterms', term);
  return query;
}

function emitScribeUnifiedMessage(
  message: ElevenLabsScribeMessage,
  providerName: string,
  preserver: TranscriptPreserver,
  onEvent: ((event: LiveSpeechSttEvent) => void) | undefined,
): void {
  if (message.messageType === 'partial_transcript') {
    preserver.notePartial(message.text);
    if (message.text.trim().length > 0) {
      onEvent?.({
        kind: 'transcript',
        provider: providerName,
        text: message.text.trim(),
        isFinal: false,
        speechFinal: false,
        fromFinalize: false,
        startSec: null,
        durationSec: null,
        words: [],
        confidence: null,
        language: null,
      });
    }
    return;
  }
  if (message.messageType === 'committed_transcript') {
    preserver.noteFinal(message.text);
    onEvent?.({
      kind: 'transcript',
      provider: providerName,
      text: message.text.trim(),
      isFinal: true,
      speechFinal: true,
      fromFinalize: false,
      startSec: null,
      durationSec: null,
      words: [],
      confidence: null,
      language: null,
    });
    return;
  }
  if (message.messageType === 'committed_transcript_with_timestamps') {
    preserver.noteFinal(message.text);
    const words: LiveSpeechWord[] = message.words.map((word) => ({
      text: word.text,
      startSec: word.start,
      endSec: word.end,
      ...(word.type !== undefined && { type: word.type }),
      ...(word.logprob !== undefined && { logprob: word.logprob }),
    }));
    const startSec = words[0]?.startSec ?? null;
    const lastEnd = words.at(-1)?.endSec ?? null;
    const durationSec =
      startSec !== null && lastEnd !== null ? Math.max(0, lastEnd - startSec) : null;
    onEvent?.({
      kind: 'transcript',
      provider: providerName,
      text: message.text.trim(),
      isFinal: true,
      speechFinal: true,
      fromFinalize: false,
      startSec,
      durationSec,
      words,
      confidence: null,
      language: message.languageCode,
    });
    return;
  }
  if (
    message.messageType === 'commit_throttled' ||
    message.messageType === 'insufficient_audio_activity'
  ) {
    onEvent?.({
      kind: 'notice',
      provider: providerName,
      code: message.messageType,
      detail: message.detail,
    });
  }
}

export function handleScribeRawFrame(
  raw: string,
  ctx: {
    readonly state: ScribeRuntimeState;
    readonly providerName: string;
    readonly secrets: readonly string[];
    readonly preserver: TranscriptPreserver;
    readonly messageHandlers: ReadonlySet<(message: ElevenLabsScribeMessage) => void>;
    readonly onEvent?: ((event: LiveSpeechSttEvent) => void) | undefined;
    readonly emitError: (error: Error, reason: string) => void;
  },
): void {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (cause) {
    const reason = 'ElevenLabs Scribe sent a frame that is not JSON';
    ctx.emitError(new Error(reason, { cause }), reason);
    return;
  }
  const parsed = parseScribeFrame(json);
  if (parsed.kind === 'ignore') return;
  if (parsed.kind === 'error') {
    const message = scrubProviderSecrets(
      `ElevenLabs Scribe refused (${parsed.refusal}): ${parsed.detail}`,
      ctx.secrets,
      500,
    );
    ctx.emitError(
      new ElevenLabsProviderError('ELEVENLABS_SCRIBE_REFUSED', {
        status: 502,
        details: { refusal: parsed.refusal },
        message,
      }),
      message,
    );
    return;
  }
  if (parsed.message.messageType === 'session_started' && parsed.message.sessionId) {
    ctx.state.sessionId = parsed.message.sessionId;
  }
  if (
    parsed.message.messageType === 'commit_throttled' ||
    parsed.message.messageType === 'insufficient_audio_activity'
  ) {
    ctx.state.lastNotice = `${parsed.message.messageType}: ${parsed.message.detail}`;
  }
  for (const handler of ctx.messageHandlers) handler(parsed.message);
  emitScribeUnifiedMessage(parsed.message, ctx.providerName, ctx.preserver, ctx.onEvent);
}

export async function settleScribeHandle(
  handle: SpendStreamHandle,
  providerName: string,
  state: ScribeRuntimeState,
  secrets: readonly string[],
): Promise<number> {
  const durationSec =
    state.audioBytesSent > 0
      ? Math.max(
          0.001,
          Math.round((state.audioBytesSent / PCM16_BYTES_PER_SECOND) * 1000) / 1000,
        )
      : 0;
  await handle.settle({
    outcome: state.streamError ? 'failed' : 'succeeded',
    rank: 2,
    facts: {
      provider: providerName,
      costStatus: 'unknown',
      ...(state.sessionId !== null && { providerRequestId: state.sessionId }),
      ...(durationSec > 0 && { workUnit: 'seconds', workAmount: durationSec }),
      ...(state.streamError !== null && {
        failureCode:
          state.streamError instanceof ElevenLabsProviderError
            ? state.streamError.code
            : 'ELEVENLABS_SCRIBE_ERROR',
        failureMessage: scrubProviderSecrets(state.streamError.message, secrets, 500),
      }),
    },
  });
  return durationSec;
}
