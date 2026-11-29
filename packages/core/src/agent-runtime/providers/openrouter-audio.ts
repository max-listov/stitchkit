import { z } from 'zod';
import { isRecord } from '../../internal/typed';
import {
  assertNonEmptyOpenRouterField,
  assertOpenRouterDirectAuth,
  type OpenRouterTransportOptions,
  openRouterRequestJson,
  pickOpenRouterTransport,
} from './openrouter-http';
import {
  type OpenRouterProviderRouting,
  serializeOpenRouterProviderRouting,
} from './openrouter-options';
import { openRouterRequestStream } from './openrouter-stream';
import { assertOpenRouterHttpUrl } from './openrouter-url';
import { assertNoExtraBodyClash } from './provider-http';

const STT_OWNED_KEYS = [
  'model',
  'file',
  'input_audio',
  'source_url',
  'language',
  'prompt',
  'temperature',
  'response_format',
  'timestamp_granularities',
  'timestamp_granularities[]',
  'diarize',
  'provider',
] as const;

const TTS_OWNED_KEYS = [
  'model',
  'input',
  'voice',
  'response_format',
  'speed',
  'output_delivery',
  'provider',
] as const;

const NonNegativeNum = z.number().nonnegative();
const NonNegativeInt = z.int().nonnegative();

const TranscriptionSegmentSchema = z
  .object({
    id: z.int().nonnegative().optional(),
    start: NonNegativeNum,
    end: NonNegativeNum,
    text: z.string(),
    speaker: z.string().optional(),
  })
  .loose();

const TranscriptionWordSchema = z
  .object({
    word: z.string(),
    start: NonNegativeNum,
    end: NonNegativeNum,
    speaker: z.string().optional(),
  })
  .loose();

const TranscriptionUsageSchema = z
  .object({
    seconds: NonNegativeNum.optional(),
    total_tokens: NonNegativeInt.optional(),
    input_tokens: NonNegativeInt.optional(),
    output_tokens: NonNegativeInt.optional(),
    prompt_tokens: NonNegativeInt.optional(),
    completion_tokens: NonNegativeInt.optional(),
    cost: NonNegativeNum.optional(),
  })
  .loose();

/** Zod schema validating OpenRouter's `POST /audio/transcriptions` JSON response envelope. */
export const OpenRouterAudioTranscriptionResponseSchema = z
  .object({
    text: z.string(),
    task: z.string().optional(),
    language: z.string().optional(),
    duration: NonNegativeNum.optional(),
    segments: z.array(TranscriptionSegmentSchema).optional(),
    words: z.array(TranscriptionWordSchema).optional(),
    usage: TranscriptionUsageSchema.optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /audio/transcriptions` wire response inferred from `OpenRouterAudioTranscriptionResponseSchema`. */
export type OpenRouterAudioTranscriptionResponse = z.infer<
  typeof OpenRouterAudioTranscriptionResponseSchema
>;

/** Audio payload source accepted by {@link openRouterAudioTranscription} (`base64`, `url`, or multipart `file`). */
export type OpenRouterAudioSource =
  | { readonly kind: 'base64'; readonly data: string; readonly format: string }
  | { readonly kind: 'url'; readonly url: string }
  | {
      readonly kind: 'file';
      readonly data: Blob | Uint8Array | ArrayBuffer;
      readonly filename?: string;
      readonly mimeType?: string;
    };

/** Input options for {@link openRouterAudioTranscription} (`POST /audio/transcriptions`). */
export interface OpenRouterAudioTranscriptionInput extends OpenRouterTransportOptions {
  /** Speech-to-text model identifier (for example `'openai/whisper-large-v3'`). */
  readonly model: string;
  /** Audio input supplied as base64 JSON, a remote HTTP(S) URL, or a binary multipart upload. */
  readonly audio: OpenRouterAudioSource;
  /** Optional ISO-639-1 input language hint (for example `'en'` or `'ru'`). */
  readonly language?: string;
  /** Optional context prompt guiding domain terms, acronyms, or continuity. */
  readonly prompt?: string;
  /** Optional sampling temperature in `[0, 1]`. */
  readonly temperature?: number;
  /** JSON response verbosity (`'json'` or `'verbose_json'`). */
  readonly responseFormat?: 'json' | 'verbose_json';
  /** Optional timestamp granularities (`'segment'` and/or `'word'`). */
  readonly timestampGranularities?: readonly ('segment' | 'word')[];
  /** Request speaker diarization (requires `responseFormat: 'verbose_json'`). */
  readonly diarize?: boolean;
  /** Optional OpenRouter upstream provider routing preferences. */
  readonly provider?: OpenRouterProviderRouting;
  /** Optional additional provider-specific fields that do not shadow owned request keys. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
  /** Maximum JSON response size in bytes (default 16 MiB). */
  readonly maxResponseBytes?: number;
}

/** Transcript, optional segments/words, and OpenRouter metadata returned by {@link openRouterAudioTranscription}. */
export interface OpenRouterAudioTranscriptionResult {
  readonly text: string;
  readonly task?: string;
  readonly language?: string;
  readonly duration?: number;
  readonly segments?: OpenRouterAudioTranscriptionResponse['segments'];
  readonly words?: OpenRouterAudioTranscriptionResponse['words'];
  readonly usage?: OpenRouterAudioTranscriptionResponse['usage'];
  readonly raw: OpenRouterAudioTranscriptionResponse;
  readonly status: number;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly costUsd?: number;
  readonly headers: Readonly<Record<string, string>>;
}

function toSafeBlob(
  data: Blob | Uint8Array | ArrayBuffer,
  mimeType: string | undefined,
): Blob {
  if (data instanceof Blob) {
    return mimeType !== undefined && data.type !== mimeType
      ? new Blob([data], { type: mimeType })
      : data;
  }
  const source = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  return mimeType !== undefined ? new Blob([copy], { type: mimeType }) : new Blob([copy]);
}

function hasUnsafeFilenameChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const ch = value[i];
    if (code < 0x20 || code === 0x7f || ch === '"' || ch === '\\' || ch === '/') return true;
  }
  return false;
}

function validateFilename(filename: string): string {
  const trimmed = filename.trim();
  if (trimmed.length === 0 || hasUnsafeFilenameChar(trimmed)) {
    throw new TypeError(
      'openRouterAudioTranscription: filename must be non-empty and free of path separators, quotes, or control characters',
    );
  }
  return trimmed;
}

function appendFormExtraBody(
  form: FormData,
  extraBody: Readonly<Record<string, unknown>>,
): void {
  for (const [key, value] of Object.entries(extraBody)) {
    if (value === undefined) continue;
    if (value === null || typeof value === 'function' || typeof value === 'symbol') {
      throw new TypeError(
        `openRouterAudioTranscription: unsupported multipart extraBody value for "${key}"`,
      );
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError(
        `openRouterAudioTranscription: extraBody["${key}"] must be a finite number`,
      );
    }
    if (value instanceof Blob) {
      form.append(key, value);
    } else if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      form.append(key, String(value));
    } else if (Array.isArray(value) || isRecord(value)) {
      form.append(key, JSON.stringify(value));
    } else {
      throw new TypeError(
        `openRouterAudioTranscription: unsupported multipart extraBody value for "${key}"`,
      );
    }
  }
}

function buildTranscriptionBody(
  input: OpenRouterAudioTranscriptionInput,
  model: string,
  provider: Record<string, unknown> | undefined,
): Record<string, unknown> | FormData {
  if (input.audio.kind === 'file') {
    const form = new FormData();
    const defaultName =
      typeof File === 'function' && input.audio.data instanceof File && input.audio.data.name
        ? input.audio.data.name
        : 'audio';
    const filename = validateFilename(input.audio.filename ?? defaultName);
    form.append('file', toSafeBlob(input.audio.data, input.audio.mimeType), filename);
    form.append('model', model);
    if (input.language !== undefined) form.append('language', input.language);
    if (input.prompt !== undefined) form.append('prompt', input.prompt);
    if (input.temperature !== undefined) form.append('temperature', String(input.temperature));
    if (input.responseFormat !== undefined)
      form.append('response_format', input.responseFormat);
    if (input.timestampGranularities !== undefined) {
      for (const granularity of input.timestampGranularities) {
        form.append('timestamp_granularities[]', granularity);
      }
    }
    if (input.diarize !== undefined) form.append('diarize', String(input.diarize));
    if (provider !== undefined) form.append('provider', JSON.stringify(provider));
    if (input.extraBody !== undefined) appendFormExtraBody(form, input.extraBody);
    return form;
  }

  const audioFields: Record<string, unknown> =
    input.audio.kind === 'base64'
      ? {
          input_audio: {
            data: input.audio.data,
            format: input.audio.format,
          },
        }
      : { source_url: assertOpenRouterHttpUrl('audio.url', input.audio.url) };

  return {
    ...(input.extraBody ?? {}),
    model,
    ...audioFields,
    ...(input.language !== undefined && { language: input.language }),
    ...(input.prompt !== undefined && { prompt: input.prompt }),
    ...(input.temperature !== undefined && { temperature: input.temperature }),
    ...(input.responseFormat !== undefined && { response_format: input.responseFormat }),
    ...(input.timestampGranularities !== undefined && {
      timestamp_granularities: [...input.timestampGranularities],
    }),
    ...(input.diarize !== undefined && { diarize: input.diarize }),
    ...(provider !== undefined && { provider }),
  };
}

/** Transcribe audio through OpenRouter's `POST /audio/transcriptions` endpoint using base64 JSON, URL, or multipart upload. */
export async function openRouterAudioTranscription(
  input: OpenRouterAudioTranscriptionInput,
): Promise<OpenRouterAudioTranscriptionResult> {
  assertOpenRouterDirectAuth(input);
  const model = assertNonEmptyOpenRouterField(
    'openRouterAudioTranscription',
    'model',
    input.model,
  );
  if (input.audio.kind === 'base64') {
    if (input.audio.data.trim().length === 0 || input.audio.format.trim().length === 0) {
      throw new TypeError(
        'openRouterAudioTranscription: base64 audio requires non-empty data and format',
      );
    }
  }
  if (
    input.temperature !== undefined &&
    (!Number.isFinite(input.temperature) || input.temperature < 0 || input.temperature > 1)
  ) {
    throw new RangeError('openRouterAudioTranscription: temperature must be between 0 and 1');
  }
  if (input.diarize === true && input.responseFormat !== 'verbose_json') {
    throw new TypeError(
      'openRouterAudioTranscription: diarize requires responseFormat: "verbose_json"',
    );
  }
  assertNoExtraBodyClash('openRouterAudioTranscription', input.extraBody, STT_OWNED_KEYS);
  const provider =
    input.provider !== undefined
      ? serializeOpenRouterProviderRouting(input.provider)
      : undefined;
  const body = buildTranscriptionBody(input, model, provider);

  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: '/audio/transcriptions',
    method: 'POST',
    body,
    schema: OpenRouterAudioTranscriptionResponseSchema,
  });

  return {
    text: response.data.text,
    ...(response.data.task !== undefined && { task: response.data.task }),
    ...(response.data.language !== undefined && { language: response.data.language }),
    ...(response.data.duration !== undefined && { duration: response.data.duration }),
    ...(response.data.segments !== undefined && { segments: response.data.segments }),
    ...(response.data.words !== undefined && { words: response.data.words }),
    ...(response.data.usage !== undefined && { usage: response.data.usage }),
    raw: response.data,
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    ...(response.costUsd !== undefined && { costUsd: response.costUsd }),
    headers: response.headers,
  };
}

/** Audio encoding format supported by OpenRouter's `POST /audio/speech` endpoint. */
export type OpenRouterSpeechFormat = 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';

/** Input options for {@link openRouterAudioSpeech} (`POST /audio/speech`). */
export interface OpenRouterAudioSpeechInput extends OpenRouterTransportOptions {
  /** Text-to-speech model identifier (for example `'openai/tts-1'`). */
  readonly model: string;
  /** Text to synthesize into speech. */
  readonly input: string;
  /** Voice identifier supported by the chosen speech model. */
  readonly voice: string;
  /** Output audio container/encoding format (for example `'pcm'` or `'mp3'`). */
  readonly responseFormat?: OpenRouterSpeechFormat;
  /** Optional playback speed multiplier (positive finite number). */
  readonly speed?: number;
  /** Optional OpenRouter upstream provider routing preferences. */
  readonly provider?: OpenRouterProviderRouting;
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/** Streaming audio bytes and OpenRouter metadata returned by {@link openRouterAudioSpeech}. */
export interface OpenRouterAudioSpeechResult {
  readonly audio: ReadableStream<Uint8Array>;
  readonly contentType: string;
  readonly status: number;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Synthesize streaming audio through OpenRouter's `POST /audio/speech` endpoint. */
export async function openRouterAudioSpeech(
  input: OpenRouterAudioSpeechInput,
): Promise<OpenRouterAudioSpeechResult> {
  assertOpenRouterDirectAuth(input);
  const model = assertNonEmptyOpenRouterField('openRouterAudioSpeech', 'model', input.model);
  assertNonEmptyOpenRouterField('openRouterAudioSpeech', 'input', input.input);
  const voice = assertNonEmptyOpenRouterField('openRouterAudioSpeech', 'voice', input.voice);
  if (input.speed !== undefined && (!Number.isFinite(input.speed) || input.speed <= 0)) {
    throw new RangeError('openRouterAudioSpeech: speed must be a positive finite number');
  }
  assertNoExtraBodyClash('openRouterAudioSpeech', input.extraBody, TTS_OWNED_KEYS);
  const provider =
    input.provider !== undefined
      ? serializeOpenRouterProviderRouting(input.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(input.extraBody ?? {}),
    model,
    input: input.input,
    voice,
    ...(input.responseFormat !== undefined && { response_format: input.responseFormat }),
    ...(input.speed !== undefined && { speed: input.speed }),
    ...(provider !== undefined && { provider }),
  };

  const response = await openRouterRequestStream({
    ...pickOpenRouterTransport(input),
    path: '/audio/speech',
    method: 'POST',
    body,
  });

  return {
    audio: response.body,
    contentType: response.contentType,
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    headers: response.headers,
  };
}
