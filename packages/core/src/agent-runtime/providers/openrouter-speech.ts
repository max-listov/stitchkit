import { z } from 'zod';
import { abortError } from '../../internal/abort-error';
import { concatChunks, readBoundedChunks } from '../../internal/bounded-body';
import { withSignalDeadline } from '../../internal/deadline';
import { redactProviderFailureText } from '../../internal/provider-redaction';
import {
  assertNonEmptyOpenRouterField,
  assertOpenRouterDirectAuth,
  DEFAULT_OPENROUTER_REQUEST_TIMEOUT_MS,
  JSON_CONTENT_TYPE,
  type OpenRouterTransportOptions,
  pickOpenRouterTransport,
} from './openrouter-http';
import {
  OpenRouterProviderRoutingSchema,
  serializeOpenRouterProviderRouting,
} from './openrouter-options';
import {
  type OpenRouterSpeechAudioFormat,
  OpenRouterSpeechFormatError,
  type OpenRouterSpeechRequestedFormat,
  readSpeechAudioFormat,
  SpeechFormatSchema,
  speechFormatRefusal,
} from './openrouter-speech-format';
import { openRouterRequestStream } from './openrouter-stream';
import {
  ExtraBodySchema,
  type OpenRouterResponseMeta,
  parseOpenRouterRequest,
  RangedNumber,
} from './openrouter-wire';
import { AgentProviderError } from './provider-failure';
import { assertNoExtraBodyClash } from './provider-http';
import { NonNegativeInt } from './provider-usage';

const TTS_OWNED_KEYS = [
  'model',
  'input',
  'voice',
  'instructions',
  'response_format',
  'speed',
  'output_delivery',
  'provider',
] as const;

/** The signed-URL answer is a few hundred bytes; anything past this is not that answer. */
const MAX_URL_DELIVERY_BYTES = 64 * 1024;

const SpeechTurnSchema = z.strictObject({
  /** Text this turn speaks. */
  text: z
    .string()
    .refine((text) => text.trim().length > 0, 'turn text must be non-empty'),
  /** Voice for this turn; the request's `voice` when omitted. Blank is refused, as for the request's `voice`. */
  voice: z
    .string()
    .refine((voice) => voice.trim().length > 0, 'turn voice must be non-empty')
    .optional(),
  /** Delivery instructions for this turn; override the request's `instructions`. */
  instructions: z.string().optional(),
});

/** One turn of multi-speaker speech input: its own text, and optionally its own voice and delivery instructions. */
export type OpenRouterSpeechTurn = z.infer<typeof SpeechTurnSchema>;

const SpeechTurnsSchema = z.array(SpeechTurnSchema).min(1).readonly();

/** Zod schema validating the signed-URL answer of `POST /audio/speech` with `output_delivery: 'url'`. */
export const OpenRouterSpeechUrlResponseSchema = z
  .object({
    url: z.url(),
    expires_at: NonNegativeInt,
    media_type: z.string().min(1),
  })
  .loose();

/** Parsed signed-URL answer of `POST /audio/speech`, inferred from `OpenRouterSpeechUrlResponseSchema`. */
export type OpenRouterSpeechUrlResponse = z.infer<
  typeof OpenRouterSpeechUrlResponseSchema
>;

const SpeechRequestSchema = z.object({
  /** Text-to-speech model identifier (for example `'mistralai/voxtral-mini-tts-2603'`). */
  model: z.string(),
  /** Text to synthesize, or turns for multi-speaker input (Gemini TTS, Fish Audio, Speechify dialogue models). */
  input: z.union([z.string(), SpeechTurnsSchema]),
  /** Voice identifier; most providers require it, a few have a provider-side default voice. */
  voice: z.string().optional(),
  /** Delivery instructions (tone, pacing, emotion) for the whole request, on models that take them. */
  instructions: z.string().optional(),
  /** Output audio encoding: `'mp3'`, `'pcm'` (OpenRouter's default) or `'wav'`. */
  responseFormat: SpeechFormatSchema.optional(),
  /**
   * Output samples per second (`48000`, `24000`, `16000`, …). Asked of the upstreams whose own field
   * is known (`xai` mp3: 8000–48000), and checked against the returned audio on every route: audio at
   * another rate, or one the response does not show, is refused with `OpenRouterSpeechFormatError`.
   */
  sampleRate: z.int().positive().optional(),
  /** Output mp3 bit rate in bits per second (`192000`, `128000`, …); needs `responseFormat: 'mp3'`, asked and checked like `sampleRate`. */
  bitRate: z.int().positive().optional(),
  /**
   * `'stream'` (default) streams audio bytes; `'url'` asks OpenRouter to store the audio and answer
   * with a signed download URL valid up to 24 hours. OpenRouter still streams bytes when
   * zero-data-retention applies, so a `'url'` request resolves to either result.
   */
  outputDelivery: z.enum(['stream', 'url']).optional(),
  /** Optional playback speed multiplier (positive finite number). */
  speed: RangedNumber.optional(),
  /** Optional OpenRouter upstream provider routing preferences. */
  provider: OpenRouterProviderRoutingSchema.optional(),
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  extraBody: ExtraBodySchema.optional(),
});

/** Input options for {@link openRouterAudioSpeech} (`POST /audio/speech`): the request fields plus the shared transport. */
export type OpenRouterAudioSpeechInput = z.input<typeof SpeechRequestSchema> &
  OpenRouterTransportOptions;

/** Streaming audio bytes and OpenRouter metadata returned by {@link openRouterAudioSpeech}. */
export interface OpenRouterAudioSpeechResult
  extends Omit<OpenRouterResponseMeta, 'costUsd'> {
  readonly delivery: 'stream';
  readonly audio: ReadableStream<Uint8Array>;
  readonly contentType: string;
  /** What the audio is, read from `contentType` and its first bytes (mp3 frame header, WAV `fmt ` chunk). */
  readonly format: OpenRouterSpeechAudioFormat;
}

/** Signed download URL for stored speech, returned by {@link openRouterAudioSpeech} with `outputDelivery: 'url'`. */
export interface OpenRouterAudioSpeechUrlResult
  extends Omit<OpenRouterResponseMeta, 'costUsd'> {
  readonly delivery: 'url';
  /** Bearer link: anyone holding it can download the audio until `expiresAt`. */
  readonly url: string;
  /** Unix time in seconds after which the URL stops working. */
  readonly expiresAt: number;
  readonly mediaType: string;
}

/**
 * The request's output sample rate and bit rate under the field names of each upstream known to
 * take them through `provider.options` (OpenRouter forwards only the entry of the serving upstream).
 * `xai` takes them for mp3; its pcm stays 24 kHz, which the response's `content-type` states.
 */
function upstreamOutputOptions(
  requested: OpenRouterSpeechRequestedFormat,
): Record<string, Record<string, unknown>> {
  return {
    xai: {
      output_format: {
        ...(requested.sampleRate !== undefined && { sample_rate: requested.sampleRate }),
        ...(requested.bitRate !== undefined && { bit_rate: requested.bitRate }),
      },
    },
  };
}

function speechProvider(
  routing: z.output<typeof SpeechRequestSchema>['provider'],
  requested: OpenRouterSpeechRequestedFormat,
): Record<string, unknown> | undefined {
  const wire =
    routing !== undefined ? serializeOpenRouterProviderRouting(routing) : undefined;
  if (requested.sampleRate === undefined && requested.bitRate === undefined) return wire;
  const own = routing?.options ?? {};
  const asked = upstreamOutputOptions(requested);
  const options: Record<string, Record<string, unknown>> = { ...own };
  for (const [slug, fields] of Object.entries(asked)) {
    const clash = Object.keys(fields).find((key) => own[slug]?.[key] !== undefined);
    if (clash !== undefined) {
      throw new TypeError(
        `openRouterAudioSpeech: provider.options.${slug}.${clash} and sampleRate/bitRate both set the output format; keep one`,
      );
    }
    options[slug] = { ...own[slug], ...fields };
  }
  return { ...wire, options };
}

function speechBody(
  input: OpenRouterAudioSpeechInput,
  model: string,
): Record<string, unknown> {
  const request = parseOpenRouterRequest(
    'openRouterAudioSpeech',
    SpeechRequestSchema,
    input,
  );
  if (request.bitRate !== undefined && request.responseFormat !== 'mp3') {
    throw new TypeError("openRouterAudioSpeech: bitRate needs responseFormat: 'mp3'");
  }
  const requested = requestedFormat(request);
  if (requested !== undefined && request.outputDelivery === 'url') {
    throw new TypeError(
      "openRouterAudioSpeech: sampleRate/bitRate are checked against streamed audio and need outputDelivery: 'stream'",
    );
  }
  const speechInput =
    typeof request.input === 'string'
      ? assertNonEmptyOpenRouterField('openRouterAudioSpeech', 'input', request.input)
      : [...request.input];
  const voice =
    request.voice !== undefined
      ? assertNonEmptyOpenRouterField('openRouterAudioSpeech', 'voice', request.voice)
      : undefined;
  if (
    request.speed !== undefined &&
    (!Number.isFinite(request.speed) || request.speed <= 0)
  ) {
    throw new RangeError('openRouterAudioSpeech: speed must be a positive finite number');
  }
  assertNoExtraBodyClash('openRouterAudioSpeech', request.extraBody, TTS_OWNED_KEYS);
  const provider = speechProvider(request.provider, requested ?? {});
  return {
    ...(request.extraBody ?? {}),
    model,
    input: speechInput,
    ...(voice !== undefined && { voice }),
    ...(request.instructions !== undefined && { instructions: request.instructions }),
    ...(request.responseFormat !== undefined && {
      response_format: request.responseFormat,
    }),
    ...(request.outputDelivery !== undefined && {
      output_delivery: request.outputDelivery,
    }),
    ...(request.speed !== undefined && { speed: request.speed }),
    ...(provider !== undefined && { provider }),
  };
}

function requestedFormat(request: {
  readonly sampleRate?: number;
  readonly bitRate?: number;
}): OpenRouterSpeechRequestedFormat | undefined {
  if (request.sampleRate === undefined && request.bitRate === undefined) return undefined;
  return {
    ...(request.sampleRate !== undefined && { sampleRate: request.sampleRate }),
    ...(request.bitRate !== undefined && { bitRate: request.bitRate }),
  };
}

type SpeechStream = Awaited<ReturnType<typeof openRouterRequestStream>>;

async function readStreamDelivery(
  response: SpeechStream,
  requested: OpenRouterSpeechRequestedFormat | undefined,
): Promise<OpenRouterAudioSpeechResult> {
  const { format, audio } = await readSpeechAudioFormat(
    response.contentType,
    response.body,
  );
  const refusal =
    requested !== undefined ? speechFormatRefusal(requested, format) : undefined;
  if (requested !== undefined && refusal !== undefined) {
    await audio.cancel().catch(() => undefined);
    throw new OpenRouterSpeechFormatError({
      reason: refusal,
      requested,
      received: format,
      ...(response.generationId !== undefined && { generationId: response.generationId }),
    });
  }
  return {
    delivery: 'stream',
    audio,
    contentType: response.contentType,
    format,
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    headers: response.headers,
  };
}

async function readUrlDelivery(
  response: SpeechStream,
  signal: AbortSignal,
): Promise<OpenRouterAudioSpeechUrlResult> {
  const failure = (message: string, cause?: unknown): AgentProviderError =>
    new AgentProviderError(message, {
      provider: 'openrouter',
      statusCode: response.status,
      retryable: false,
      ...(response.requestId !== undefined && { requestId: response.requestId }),
      responseHeaders: response.headers,
      ...(cause !== undefined && { cause }),
    });
  const read = await readBoundedChunks(response.body, {
    maxBytes: MAX_URL_DELIVERY_BYTES,
    signal,
  });
  if (read.kind === 'over-limit') {
    throw failure(
      `OpenRouter speech URL response exceeded ${MAX_URL_DELIVERY_BYTES} byte limit`,
    );
  }
  const text = new TextDecoder().decode(concatChunks(read.chunks, read.total));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw failure(
      `OpenRouter returned invalid speech URL JSON: ${redactProviderFailureText(text, 256)}`,
      error,
    );
  }
  const delivery = OpenRouterSpeechUrlResponseSchema.safeParse(parsed);
  if (!delivery.success) {
    throw failure(
      `OpenRouter speech URL response failed schema validation: ${redactProviderFailureText(delivery.error.message, 512)}`,
      delivery.error,
    );
  }
  return {
    delivery: 'url',
    url: delivery.data.url,
    expiresAt: delivery.data.expires_at,
    mediaType: delivery.data.media_type,
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    headers: response.headers,
  };
}

/** Synthesize speech through OpenRouter's `POST /audio/speech` and stream the audio bytes. */
export function openRouterAudioSpeech(
  input: OpenRouterAudioSpeechInput & { readonly outputDelivery?: 'stream' },
): Promise<OpenRouterAudioSpeechResult>;
/** Synthesize speech through OpenRouter's `POST /audio/speech` as a signed URL, or bytes when zero-data-retention applies. */
export function openRouterAudioSpeech(
  input: OpenRouterAudioSpeechInput,
): Promise<OpenRouterAudioSpeechResult | OpenRouterAudioSpeechUrlResult>;
export async function openRouterAudioSpeech(
  input: OpenRouterAudioSpeechInput,
): Promise<OpenRouterAudioSpeechResult | OpenRouterAudioSpeechUrlResult> {
  assertOpenRouterDirectAuth(input);
  const model = assertNonEmptyOpenRouterField(
    'openRouterAudioSpeech',
    'model',
    input.model,
  );
  const body = speechBody(input, model);
  const timeoutMs = input.timeoutMs ?? DEFAULT_OPENROUTER_REQUEST_TIMEOUT_MS;
  const startedAt = Date.now();

  const response = await openRouterRequestStream({
    ...pickOpenRouterTransport(input),
    path: '/audio/speech',
    method: 'POST',
    body,
  });

  if (input.outputDelivery === 'url' && JSON_CONTENT_TYPE.test(response.contentType)) {
    // The signed-URL answer is one JSON body: `timeoutMs` bounds the whole exchange, as for any
    // JSON request, not only the headers the stream transport waits for.
    return withSignalDeadline(
      Math.max(1, timeoutMs - (Date.now() - startedAt)),
      input.signal,
      () =>
        abortError(
          `OpenRouter stream /audio/speech timed out after ${timeoutMs} ms`,
          'TimeoutError',
        ),
      (signal) => readUrlDelivery(response, signal),
    );
  }
  return readStreamDelivery(response, requestedFormat(input));
}
