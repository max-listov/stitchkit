import type {
  AiCapability,
  AiCost,
  AiModelId,
  AiModelInfo,
  AiProviderId,
  AiSpeechFormat,
  AiSpeechTurn,
  AiTextMessage,
  AiTextResponseFormat,
  AiUsage,
} from './schemas';

/** Cancellation and timeout bounds shared across every capability invocation. */
export interface AiCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Common provider, model, usage and honest cost metadata returned by every capability call. */
export interface AiCallResultMeta {
  readonly provider: AiProviderId;
  readonly model: AiModelId;
  readonly resolvedModel?: string;
  readonly cost: AiCost;
  readonly usage?: AiUsage;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly durationMs?: number;
}

/** Observed audio format properties of a synthesized speech stream. */
export interface AiSpeechAudioFormat {
  readonly codec?: string;
  readonly sampleRate?: number;
  readonly channels?: number;
  readonly bitRate?: number;
}

/** Provider-agnostic text-to-speech request handed to a {@link SpeechSynthesizer}. */
export interface AiSpeechRequest extends AiCallOptions {
  readonly model: AiModelId;
  readonly input: string | readonly AiSpeechTurn[];
  readonly voice?: string;
  readonly instructions?: string;
  readonly responseFormat?: AiSpeechFormat;
  readonly sampleRate?: number;
  readonly bitRate?: number;
  readonly speed?: number;
  readonly language?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** Provider-agnostic text-to-speech result returned by a {@link SpeechSynthesizer}. */
export interface AiSpeechResult extends AiCallResultMeta {
  readonly audio: ReadableStream<Uint8Array>;
  readonly contentType: string;
  readonly format?: AiSpeechAudioFormat;
}

/** Narrow provider-agnostic text-to-speech capability contract. */
export interface SpeechSynthesizer {
  synthesize(request: AiSpeechRequest): Promise<AiSpeechResult>;
}

/** Audio input source accepted by a {@link AudioTranscriber}. */
export type AiAudioSource =
  | { readonly kind: 'base64'; readonly data: string; readonly format: string }
  | { readonly kind: 'url'; readonly url: string; readonly format?: string }
  | {
      readonly kind: 'file';
      readonly data: Blob | Uint8Array | ArrayBuffer;
      readonly filename?: string;
      readonly mimeType?: string;
    };

/** One timestamped segment returned by a verbose transcription. */
export interface AiTranscriptionSegment {
  readonly id?: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly speaker?: number;
  readonly speakerLabel?: string;
  readonly channel?: number;
}

/** One timestamped word returned by a verbose transcription. */
export interface AiTranscriptionWord {
  readonly word: string;
  readonly start: number;
  readonly end: number;
  readonly speaker?: number;
  readonly speakerLabel?: string;
  readonly channel?: number;
  readonly confidence?: number;
  readonly type?: 'word' | 'audio_event';
}

/** Provider-agnostic speech-to-text request handed to an {@link AudioTranscriber}. */
export interface AiTranscriptionRequest extends AiCallOptions {
  readonly model: AiModelId;
  readonly audio: AiAudioSource;
  readonly language?: string;
  readonly prompt?: string;
  readonly temperature?: number;
  readonly responseFormat?: 'json' | 'verbose_json';
  readonly timestampGranularities?: readonly ('segment' | 'word')[];
  readonly diarize?: boolean;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** Provider-agnostic speech-to-text result returned by an {@link AudioTranscriber}. */
export interface AiTranscriptionResult extends AiCallResultMeta {
  readonly text: string;
  readonly language?: string;
  readonly durationSeconds?: number;
  readonly segments?: readonly AiTranscriptionSegment[];
  readonly words?: readonly AiTranscriptionWord[];
}

/** Narrow provider-agnostic speech-to-text capability contract. */
export interface AudioTranscriber {
  transcribe(request: AiTranscriptionRequest): Promise<AiTranscriptionResult>;
}

/** Provider-agnostic text generation request handed to a {@link TextGenerator}. */
export interface AiTextRequest extends AiCallOptions {
  readonly model: AiModelId;
  readonly prompt?: string;
  readonly messages?: readonly AiTextMessage[];
  readonly system?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly topP?: number;
  readonly stopSequences?: readonly string[];
  readonly responseFormat?: AiTextResponseFormat;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** Provider-agnostic text generation result returned by a {@link TextGenerator}. */
export interface AiTextResult extends AiCallResultMeta {
  readonly text: string;
  readonly finishReason?: string;
}

/** Narrow provider-agnostic text generation capability contract. */
export interface TextGenerator {
  generate(request: AiTextRequest): Promise<AiTextResult>;
}

/** Capabilities implemented by one {@link AiProvider}. */
export interface AiProviderCapabilities {
  readonly tts?: SpeechSynthesizer;
  readonly stt?: AudioTranscriber;
  readonly text?: TextGenerator;
}

/**
 * Layer 1 (Provider): a named transport/adapter declaring the capabilities it implements and an
 * optional live model catalog.
 */
export interface AiProvider {
  readonly id: AiProviderId;
  readonly label?: string;
  readonly capabilities: AiProviderCapabilities;
  listModels?(
    capability?: AiCapability,
    options?: AiCallOptions,
  ): Promise<readonly AiModelInfo[]>;
}
