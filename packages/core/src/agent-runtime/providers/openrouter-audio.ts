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
  OpenRouterProviderRoutingSchema,
  serializeOpenRouterProviderRouting,
} from './openrouter-options';
import { assertOpenRouterHttpUrl } from './openrouter-url';
import {
  ExtraBodySchema,
  type OpenRouterResponseMeta,
  OpenRouterUsageSchema,
  parseOpenRouterRequest,
  RangedNumber,
  responseMetaOf,
} from './openrouter-wire';
import { assertNoExtraBodyClash } from './provider-http';
import { NonNegativeInt, NonNegativeNum, Probability } from './provider-usage';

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

/** Diarization fields OpenRouter puts on a segment or a word: a zero-based speaker index and its optional label. */
const SpeakerFields = {
  speaker: NonNegativeInt.optional(),
  speaker_label: z.string().optional(),
  channel: NonNegativeInt.optional(),
};

const TranscriptionSegmentSchema = z
  .object({
    id: NonNegativeInt.optional(),
    start: NonNegativeNum,
    end: NonNegativeNum,
    text: z.string(),
    ...SpeakerFields,
  })
  .loose();

const TranscriptionWordSchema = z
  .object({
    word: z.string(),
    start: NonNegativeNum,
    end: NonNegativeNum,
    confidence: Probability.optional(),
    type: z.enum(['word', 'audio_event']).optional(),
    ...SpeakerFields,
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
    usage: OpenRouterUsageSchema.optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /audio/transcriptions` wire response inferred from `OpenRouterAudioTranscriptionResponseSchema`. */
export type OpenRouterAudioTranscriptionResponse = z.infer<
  typeof OpenRouterAudioTranscriptionResponseSchema
>;

const AudioSourceSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('base64'), data: z.string(), format: z.string() })
    .readonly(),
  z
    .object({ kind: z.literal('url'), url: z.string(), format: z.string().optional() })
    .readonly(),
  z
    .object({
      kind: z.literal('file'),
      data: z.union([
        z.instanceof(Blob),
        z.instanceof(Uint8Array),
        z.instanceof(ArrayBuffer),
      ]),
      filename: z.string().optional(),
      mimeType: z.string().optional(),
    })
    .readonly(),
]);

/**
 * Audio payload source accepted by {@link openRouterAudioTranscription}: inline `base64` and a
 * provider-downloaded `url` travel as JSON `input_audio`, a binary `file` as multipart upload.
 * A `url` source's `format` overrides the one OpenRouter derives from the URL path extension.
 */
export type OpenRouterAudioSource = z.input<typeof AudioSourceSchema>;

const TranscriptionRequestSchema = z.object({
  /** Speech-to-text model identifier (for example `'openai/whisper-large-v3'`). */
  model: z.string(),
  /** Audio input supplied as base64 JSON, a remote HTTP(S) URL, or a binary multipart upload. */
  audio: AudioSourceSchema,
  /** Optional ISO-639-1 input language hint (for example `'en'` or `'ru'`). */
  language: z.string().optional(),
  /** Optional context prompt guiding domain terms, acronyms, or continuity. */
  prompt: z.string().optional(),
  /** Optional sampling temperature in `[0, 1]`. */
  temperature: RangedNumber.optional(),
  /** JSON response verbosity (`'json'` or `'verbose_json'`). */
  responseFormat: z.enum(['json', 'verbose_json']).optional(),
  /** Optional timestamp granularities (`'segment'` and/or `'word'`). */
  timestampGranularities: z
    .array(z.enum(['segment', 'word']))
    .readonly()
    .optional(),
  /** Request speaker diarization (requires `responseFormat: 'verbose_json'`). */
  diarize: z.boolean().optional(),
  /** Optional OpenRouter upstream provider routing preferences. */
  provider: OpenRouterProviderRoutingSchema.optional(),
  /** Optional additional provider-specific fields that do not shadow owned request keys. */
  extraBody: ExtraBodySchema.optional(),
});

type TranscriptionRequest = z.output<typeof TranscriptionRequestSchema>;

/** Input options for {@link openRouterAudioTranscription} (`POST /audio/transcriptions`): the request fields plus the shared transport. */
export type OpenRouterAudioTranscriptionInput = z.input<
  typeof TranscriptionRequestSchema
> &
  OpenRouterTransportOptions & {
    /** Maximum JSON response size in bytes (default 16 MiB). */
    readonly maxResponseBytes?: number;
  };

/**
 * One timestamped segment of a `verbose_json` transcript; the full wire object stays on `raw`.
 * A diarized segment carries OpenRouter's zero-based `speaker` index and, when the provider
 * returns one, its `speakerLabel`.
 */
export interface OpenRouterTranscriptionSegment {
  readonly id?: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly speaker?: number;
  readonly speakerLabel?: string;
  /** Zero-based audio channel, when the provider transcribes channels separately. */
  readonly channel?: number;
}

/**
 * One timestamped word of a `verbose_json` transcript; the full wire object stays on `raw`.
 * `diarize: true` labels every word with `speaker` (and `speakerLabel` when the provider has one).
 */
export interface OpenRouterTranscriptionWord {
  readonly word: string;
  readonly start: number;
  readonly end: number;
  readonly speaker?: number;
  readonly speakerLabel?: string;
  /** Zero-based audio channel, when the provider transcribes channels separately. */
  readonly channel?: number;
  /** Provider confidence for this word, from 0 to 1. */
  readonly confidence?: number;
  readonly type?: 'word' | 'audio_event';
}

/** Transcript, optional segments/words, and OpenRouter metadata returned by {@link openRouterAudioTranscription}. */
export interface OpenRouterAudioTranscriptionResult extends OpenRouterResponseMeta {
  readonly text: string;
  readonly task?: string;
  readonly language?: string;
  readonly duration?: number;
  readonly segments?: readonly OpenRouterTranscriptionSegment[];
  readonly words?: readonly OpenRouterTranscriptionWord[];
  readonly usage?: OpenRouterAudioTranscriptionResponse['usage'];
  readonly raw: OpenRouterAudioTranscriptionResponse;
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
    if (code < 0x20 || code === 0x7f || ch === '"' || ch === '\\' || ch === '/')
      return true;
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
  input: TranscriptionRequest,
  model: string,
  provider: Record<string, unknown> | undefined,
): Record<string, unknown> | FormData {
  if (input.audio.kind === 'file') {
    const form = new FormData();
    const defaultName =
      typeof File === 'function' &&
      input.audio.data instanceof File &&
      input.audio.data.name
        ? input.audio.data.name
        : 'audio';
    const filename = validateFilename(input.audio.filename ?? defaultName);
    form.append('file', toSafeBlob(input.audio.data, input.audio.mimeType), filename);
    form.append('model', model);
    if (input.language !== undefined) form.append('language', input.language);
    if (input.prompt !== undefined) form.append('prompt', input.prompt);
    if (input.temperature !== undefined)
      form.append('temperature', String(input.temperature));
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

  const inputAudio: Record<string, unknown> =
    input.audio.kind === 'base64'
      ? { data: input.audio.data, format: input.audio.format }
      : {
          url: assertOpenRouterHttpUrl('audio.url', input.audio.url),
          ...(input.audio.format !== undefined && { format: input.audio.format }),
        };

  return {
    ...(input.extraBody ?? {}),
    model,
    input_audio: inputAudio,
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

type WireSegment = NonNullable<OpenRouterAudioTranscriptionResponse['segments']>[number];
type WireWord = NonNullable<OpenRouterAudioTranscriptionResponse['words']>[number];

function speakerOf(
  wire: WireSegment | WireWord,
): Pick<OpenRouterTranscriptionWord, 'speaker' | 'speakerLabel' | 'channel'> {
  return {
    ...(wire.speaker !== undefined && { speaker: wire.speaker }),
    ...(wire.speaker_label !== undefined && { speakerLabel: wire.speaker_label }),
    ...(wire.channel !== undefined && { channel: wire.channel }),
  };
}

function toSegment(wire: WireSegment): OpenRouterTranscriptionSegment {
  return {
    ...(wire.id !== undefined && { id: wire.id }),
    start: wire.start,
    end: wire.end,
    text: wire.text,
    ...speakerOf(wire),
  };
}

function toWord(wire: WireWord): OpenRouterTranscriptionWord {
  return {
    word: wire.word,
    start: wire.start,
    end: wire.end,
    ...(wire.confidence !== undefined && { confidence: wire.confidence }),
    ...(wire.type !== undefined && { type: wire.type }),
    ...speakerOf(wire),
  };
}

/** Transcribe audio through OpenRouter's `POST /audio/transcriptions` endpoint using base64 JSON, URL, or multipart upload. */
export async function openRouterAudioTranscription(
  input: OpenRouterAudioTranscriptionInput,
): Promise<OpenRouterAudioTranscriptionResult> {
  assertOpenRouterDirectAuth(input);
  const request = parseOpenRouterRequest(
    'openRouterAudioTranscription',
    TranscriptionRequestSchema,
    input,
  );
  const model = assertNonEmptyOpenRouterField(
    'openRouterAudioTranscription',
    'model',
    request.model,
  );
  if (request.audio.kind === 'base64') {
    if (
      request.audio.data.trim().length === 0 ||
      request.audio.format.trim().length === 0
    ) {
      throw new TypeError(
        'openRouterAudioTranscription: base64 audio requires non-empty data and format',
      );
    }
  }
  if (request.audio.kind === 'url' && request.audio.format?.trim().length === 0) {
    throw new TypeError(
      'openRouterAudioTranscription: url audio format must be non-empty',
    );
  }
  if (
    request.temperature !== undefined &&
    (!Number.isFinite(request.temperature) ||
      request.temperature < 0 ||
      request.temperature > 1)
  ) {
    throw new RangeError(
      'openRouterAudioTranscription: temperature must be between 0 and 1',
    );
  }
  if (request.diarize === true && request.responseFormat !== 'verbose_json') {
    throw new TypeError(
      'openRouterAudioTranscription: diarize requires responseFormat: "verbose_json"',
    );
  }
  assertNoExtraBodyClash(
    'openRouterAudioTranscription',
    request.extraBody,
    STT_OWNED_KEYS,
  );
  const provider =
    request.provider !== undefined
      ? serializeOpenRouterProviderRouting(request.provider)
      : undefined;
  const body = buildTranscriptionBody(request, model, provider);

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
    ...(response.data.segments !== undefined && {
      segments: response.data.segments.map(toSegment),
    }),
    ...(response.data.words !== undefined && { words: response.data.words.map(toWord) }),
    ...(response.data.usage !== undefined && { usage: response.data.usage }),
    raw: response.data,
    ...responseMetaOf(response),
  };
}
