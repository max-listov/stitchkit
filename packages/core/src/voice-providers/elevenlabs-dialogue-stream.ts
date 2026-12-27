import { z } from 'zod';
import type { SpendGateway, SpendStreamHandle } from '../spend/gateway';
import type { VoiceDialogVoice } from '../voice/dialog-contract';
import type {
  LiveSpeechTtsEvent,
  LiveSpeechTtsStream,
  LiveStreamWebSocket,
} from '../voice/live-stream-contract';
import {
  closeWebSocketGracefully,
  decodeBase64Bytes,
  ElevenLabsProviderError,
  readHeaderCaseInsensitive,
  scrubProviderSecrets,
  secretValuesOf,
} from './stream-helpers';

/**
 * Accounted ElevenLabs Text-to-Dialogue live TTS WebSocket built over `SpendGateway.beginStream`.
 * Sends credentials in the opening message (never in query params), keeps idle sockets alive,
 * refunds unsynthesized pending characters on provider refusal, and plugs directly into
 * `stitchkit/voice`'s `VoiceDialogVoice` contract.
 */

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_KEEPALIVE_IDLE_MS = 8_000;
const DEFAULT_KEEPALIVE_CHECK_MS = 2_000;
const DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS = 2_500;
const IDLE_TIMEOUT_ERROR = 'input_timeout_exceeded';
const STREAM_PATH = '/v1/text-to-dialogue/stream-input';

/** Supported raw PCM output formats for ElevenLabs Text-to-Dialogue streaming. */
export const ElevenLabsDialogueFormatSchema = z.enum([
  'pcm_16000',
  'pcm_24000',
  'pcm_48000',
]);
/** PCM output format accepted by ElevenLabs Text-to-Dialogue. */
export type ElevenLabsDialogueFormat = z.output<typeof ElevenLabsDialogueFormatSchema>;

/** One decoded PCM16 audio chunk emitted by ElevenLabs Text-to-Dialogue. */
export interface ElevenLabsDialogueAudio {
  readonly utterance: number;
  readonly bytes: Uint8Array;
}

/** Close summary reported when an ElevenLabs Text-to-Dialogue stream settles. */
export interface ElevenLabsDialogueCloseInfo {
  readonly characters: number;
  readonly reason: string | null;
}

/** Parameters for opening one accounted ElevenLabs Text-to-Dialogue live TTS stream. */
export interface OpenElevenLabsDialogueInput {
  readonly model: string;
  readonly voiceId: string;
  readonly outputFormat: ElevenLabsDialogueFormat;
  /** Optional ISO 639-1 language code (`en`, `fr`, `de`, ...). */
  readonly languageCode?: string | undefined;
  readonly onAudio?: ((audio: ElevenLabsDialogueAudio) => void) | undefined;
  readonly onUtteranceEnd?: ((utterance: number) => void) | undefined;
  readonly onEvent?: ((event: LiveSpeechTtsEvent) => void) | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
  readonly onClose?: ((info: ElevenLabsDialogueCloseInfo) => void) | undefined;
}

/** Active accounted ElevenLabs Text-to-Dialogue live TTS socket. */
export interface ElevenLabsDialogueSocket extends LiveSpeechTtsStream {}

/** Injectable WebSocket opener used by {@link createElevenLabsDialogueOpener}. */
export type ElevenLabsWebSocketOpener = (url: string) => LiveStreamWebSocket;

/** Dependencies for {@link createElevenLabsDialogueOpener}. */
export interface ElevenLabsDialogueDeps {
  /** Spend gateway configured with an ElevenLabs provider (default provider name `'elevenlabs'`). */
  readonly gateway: SpendGateway;
  /** Provider name registered on `gateway` (default `'elevenlabs'`). */
  readonly provider?: string | undefined;
  readonly openWebSocket?: ElevenLabsWebSocketOpener | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly keepAliveIdleMs?: number | undefined;
  readonly keepAliveCheckMs?: number | undefined;
  readonly gracefulCloseTimeoutMs?: number | undefined;
}

const AudioChunkSchema = z.looseObject({ audio: z.string() });
const UtteranceEndSchema = z.looseObject({ is_final_audio_for_turn: z.literal(true) });
const FinalSchema = z.looseObject({ is_final: z.literal(true) });
const ErrorFrameSchema = z.looseObject({
  message: z.string(),
  error: z.string(),
  code: z.number().optional(),
});

function defaultOpenWebSocket(url: string): WebSocket {
  return new WebSocket(url);
}

interface DialogueRuntimeState {
  characters: number;
  nextUtterance: number;
  readonly pending: number[];
  readonly charactersOf: Map<number, number>;
  isClosed: boolean;
  settled: boolean;
  streamError: Error | null;
  disconnectReason: string | null;
  idleDropped: boolean;
  lastSentMs: number;
  keepAlive: ReturnType<typeof setInterval> | null;
}

function handleDialogueFrame(
  raw: string,
  state: DialogueRuntimeState,
  providerName: string,
  secrets: readonly string[],
  input: OpenElevenLabsDialogueInput,
  fail: (error: Error, reason: string) => void,
): void {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (cause) {
    const reason = 'ElevenLabs dialogue sent a frame that is not JSON';
    fail(new Error(reason, { cause }), reason);
    return;
  }
  const audio = AudioChunkSchema.safeParse(json);
  if (audio.success) {
    const utterance = state.pending[0];
    if (audio.data.audio.length > 0 && utterance !== undefined) {
      const bytes = decodeBase64Bytes(audio.data.audio);
      input.onAudio?.({ utterance, bytes });
      input.onEvent?.({ kind: 'audio', provider: providerName, utterance, bytes });
    }
    return;
  }
  if (UtteranceEndSchema.safeParse(json).success) {
    const utterance = state.pending.shift();
    if (utterance === undefined) return;
    state.charactersOf.delete(utterance);
    input.onUtteranceEnd?.(utterance);
    input.onEvent?.({ kind: 'utterance-end', provider: providerName, utterance });
    return;
  }
  if (FinalSchema.safeParse(json).success) return;
  const refusal = ErrorFrameSchema.safeParse(json);
  if (
    refusal.success &&
    refusal.data.error === IDLE_TIMEOUT_ERROR &&
    state.pending.length === 0
  ) {
    state.idleDropped = true;
    return;
  }
  if (refusal.success) {
    for (const utterance of state.pending) {
      state.characters -= state.charactersOf.get(utterance) ?? 0;
    }
    const reason = scrubProviderSecrets(
      `ElevenLabs dialogue refused (${refusal.data.error}): ${refusal.data.message}`,
      secrets,
      500,
    );
    fail(
      new ElevenLabsProviderError('ELEVENLABS_STREAM_REFUSED', {
        status: 502,
        details: { refusal: refusal.data.error },
        message: reason,
      }),
      reason,
    );
  }
}

async function settleDialogueHandle(
  handle: SpendStreamHandle,
  providerName: string,
  state: DialogueRuntimeState,
  secrets: readonly string[],
): Promise<void> {
  await handle.settle({
    outcome: state.streamError ? 'failed' : 'succeeded',
    rank: 2,
    facts: {
      provider: providerName,
      costStatus: 'unknown',
      ...(state.characters > 0 && {
        workUnit: 'characters',
        workAmount: state.characters,
      }),
      ...(state.streamError !== null && {
        failureCode:
          state.streamError instanceof ElevenLabsProviderError
            ? state.streamError.code
            : 'ELEVENLABS_STREAM_ERROR',
        failureMessage: scrubProviderSecrets(state.streamError.message, secrets, 500),
      }),
    },
  });
}

/** Create an accounted ElevenLabs Text-to-Dialogue TTS opener backed by `SpendGateway.beginStream`. */
export function createElevenLabsDialogueOpener(deps: ElevenLabsDialogueDeps) {
  const providerName = deps.provider ?? 'elevenlabs';
  const openWs = deps.openWebSocket ?? defaultOpenWebSocket;
  const connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const keepAliveIdleMs = deps.keepAliveIdleMs ?? DEFAULT_KEEPALIVE_IDLE_MS;
  const keepAliveCheckMs = deps.keepAliveCheckMs ?? DEFAULT_KEEPALIVE_CHECK_MS;
  const gracefulCloseTimeoutMs =
    deps.gracefulCloseTimeoutMs ?? DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS;

  return async function openElevenLabsDialogue(
    input: OpenElevenLabsDialogueInput,
  ): Promise<ElevenLabsDialogueSocket> {
    const outputFormat = ElevenLabsDialogueFormatSchema.parse(input.outputFormat);
    const handle = await deps.gateway.beginStream(providerName, { path: STREAM_PATH });
    const headers = await handle.headers();
    const secrets = secretValuesOf(headers);
    const apiKey = readHeaderCaseInsensitive(headers, 'xi-api-key') ?? '';

    const query = new URLSearchParams({
      model_id: input.model,
      output_format: outputFormat,
      ...(input.languageCode !== undefined && { language_code: input.languageCode }),
    });
    const url = `${handle.webSocketOrigin}${STREAM_PATH}?${query.toString()}`;

    const state: DialogueRuntimeState = {
      characters: 0,
      nextUtterance: 1,
      pending: [],
      charactersOf: new Map(),
      isClosed: false,
      settled: false,
      streamError: null,
      disconnectReason: null,
      idleDropped: false,
      lastSentMs: Date.now(),
      keepAlive: null,
    };
    const { promise: closedDone, resolve: resolveClosed } = Promise.withResolvers<void>();

    let ws: LiveStreamWebSocket;
    try {
      ws = openWs(url);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      state.streamError = error;
      state.disconnectReason = scrubProviderSecrets(error.message, secrets);
      await settleDialogueHandle(handle, providerName, state, secrets);
      throw error;
    }

    const send = (message: Record<string, unknown>): void => {
      state.lastSentMs = Date.now();
      ws.send(JSON.stringify(message));
    };

    const fail = (error: Error, reason: string): void => {
      state.streamError ??= error;
      state.disconnectReason ??= reason;
      input.onError?.(error);
      input.onEvent?.({ kind: 'error', provider: providerName, error, reason });
    };

    const settleOnce = async (): Promise<void> => {
      if (state.settled) return;
      state.settled = true;
      if (state.keepAlive !== null) clearInterval(state.keepAlive);
      state.keepAlive = null;
      await settleDialogueHandle(handle, providerName, state, secrets);
      input.onClose?.({ characters: state.characters, reason: state.disconnectReason });
      input.onEvent?.({
        kind: 'close',
        provider: providerName,
        characters: state.characters,
        reason: state.disconnectReason,
      });
      resolveClosed();
    };

    await new Promise<void>((resolve, reject) => {
      let opened = false;
      const timer = setTimeout(() => {
        if (opened) return;
        const reason = `ElevenLabs dialogue connect timed out after ${connectTimeoutMs} ms`;
        const error = new Error(reason);
        state.streamError = error;
        state.disconnectReason = reason;
        state.isClosed = true;
        try {
          ws.close();
        } catch {
          // Socket never opened.
        }
        void settleOnce().finally(() => reject(error));
      }, connectTimeoutMs);

      ws.addEventListener('open', () => {
        opened = true;
        clearTimeout(timer);
        send({
          voices: [input.voiceId],
          ...(apiKey.length > 0 && { xi_api_key: apiKey }),
        });
        state.keepAlive = setInterval(() => {
          if (state.isClosed || ws.readyState !== WebSocket.OPEN) return;
          if (Date.now() - state.lastSentMs < keepAliveIdleMs) return;
          try {
            send({ keep_alive: true });
          } catch {
            // Close handler settles.
          }
        }, keepAliveCheckMs);
        resolve();
      });
      ws.addEventListener('message', (event) => {
        if (typeof event.data === 'string') {
          handleDialogueFrame(event.data, state, providerName, secrets, input, fail);
        }
      });
      ws.addEventListener('error', () => {
        const reason = 'ElevenLabs dialogue WebSocket error';
        const error = new Error(reason);
        if (!opened) {
          clearTimeout(timer);
          state.streamError = error;
          state.disconnectReason = reason;
          state.isClosed = true;
          void settleOnce().finally(() => reject(error));
          return;
        }
        fail(error, reason);
      });
      ws.addEventListener('close', (event) => {
        state.isClosed = true;
        if (!opened) {
          clearTimeout(timer);
          const reason = `ElevenLabs dialogue closed before open (code ${event.code})`;
          const error = new Error(reason);
          state.streamError = error;
          state.disconnectReason = reason;
          void settleOnce().finally(() => reject(error));
          return;
        }
        if (
          event.code !== 1000 &&
          event.code !== 1005 &&
          !state.idleDropped &&
          state.streamError === null
        ) {
          const detail = scrubProviderSecrets(event.reason || '', secrets, 200);
          const reason = `ElevenLabs dialogue closed unexpectedly (code ${event.code})${detail ? `: ${detail}` : ''}`;
          fail(new Error(reason), reason);
        }
        void settleOnce();
      });
    });

    return {
      attemptId: handle.attemptId,
      get closed() {
        return state.isClosed;
      },
      say(text, options = {}): number {
        if (state.isClosed || ws.readyState !== WebSocket.OPEN) {
          throw new ElevenLabsProviderError('ELEVENLABS_STREAM_CLOSED', {
            status: 503,
            message: 'The ElevenLabs dialogue socket is closed',
          });
        }
        const utterance = state.nextUtterance++;
        const length = [...text].length;
        state.characters += length;
        state.charactersOf.set(utterance, length);
        state.pending.push(utterance);
        send({
          inputs: [
            {
              text,
              voice_id: input.voiceId,
              ...(options.newTurn === true && { new_turn: true }),
            },
          ],
        });
        send({ flush: true });
        return utterance;
      },
      async close(): Promise<void> {
        if (state.isClosed) {
          await closedDone;
          return;
        }
        state.isClosed = true;
        await closeWebSocketGracefully(ws, closedDone, gracefulCloseTimeoutMs, () => {
          send({ close_socket: true });
        });
        await settleOnce();
      },
    };
  };
}

/** Options for adapting an ElevenLabs dialogue opener to `stitchkit/voice`'s `VoiceDialogVoice`. */
export interface CreateElevenLabsDialogVoiceOptions {
  readonly openDialogue: (
    input: OpenElevenLabsDialogueInput,
  ) => Promise<ElevenLabsDialogueSocket>;
  readonly model: string;
  readonly voiceId: string;
  readonly outputFormat: ElevenLabsDialogueFormat;
  readonly language?: string | null | undefined;
}

/** Adapt an ElevenLabs Text-to-Dialogue opener into a `VoiceDialogVoice` for `createVoiceDialogSpeech`. */
export function createElevenLabsDialogVoice(
  options: CreateElevenLabsDialogVoiceOptions,
): VoiceDialogVoice {
  return {
    async open(handlers, openOptions) {
      const language =
        openOptions?.language !== undefined
          ? openOptions.language
          : (options.language ?? null);
      const socket = await options.openDialogue({
        model: options.model,
        voiceId: options.voiceId,
        outputFormat: options.outputFormat,
        ...(language !== null && { languageCode: language }),
        onAudio: ({ utterance, bytes }) => handlers.onAudio(utterance, bytes),
        onUtteranceEnd: handlers.onUtteranceEnd,
        onError: handlers.onError,
      });
      return {
        get closed() {
          return socket.closed;
        },
        language,
        say: (text, sayOptions) => socket.say(text, sayOptions),
        close: () => socket.close(),
      };
    },
  };
}
