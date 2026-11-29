import { z } from 'zod';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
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
import { type OpenRouterStreamResponse, openRouterRequestStream } from './openrouter-stream';
import { assertOpenRouterHttpUrl, assertOpenRouterPathSegment } from './openrouter-url';
import { assertNoExtraBodyClash } from './provider-http';

const NonNegativeInt = z.int().nonnegative();
const NonNegativeNum = z.number().nonnegative();

const IMAGE_OWNED_KEYS = [
  'model',
  'prompt',
  'n',
  'aspect_ratio',
  'resolution',
  'response_format',
  'input_references',
  'provider',
] as const;

const VIDEO_OWNED_KEYS = [
  'model',
  'prompt',
  'duration',
  'aspect_ratio',
  'resolution',
  'generate_audio',
  'frame_images',
  'input_references',
  'callback_url',
  'provider',
] as const;

const ImageItemSchema = z
  .object({
    b64_json: z.string().optional(),
    url: z.string().optional(),
    media_type: z.string().optional(),
  })
  .loose();

const MediaUsageSchema = z
  .object({
    prompt_tokens: NonNegativeInt.optional(),
    completion_tokens: NonNegativeInt.optional(),
    input_tokens: NonNegativeInt.optional(),
    output_tokens: NonNegativeInt.optional(),
    total_tokens: NonNegativeInt.optional(),
    cost: NonNegativeNum.optional(),
    is_byok: z.boolean().optional(),
  })
  .loose();

/** Zod schema validating OpenRouter's `POST /images` Unified Image API response envelope. */
export const OpenRouterImageGenerationResponseSchema = z
  .object({
    created: z.int().nonnegative().optional(),
    data: z.array(ImageItemSchema),
    expires_at: z.int().nonnegative().optional(),
    usage: MediaUsageSchema.optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /images` wire response inferred from `OpenRouterImageGenerationResponseSchema`. */
export type OpenRouterImageGenerationResponse = z.infer<
  typeof OpenRouterImageGenerationResponseSchema
>;

/** Input options for {@link openRouterGenerateImages} (`POST /images`). */
export interface OpenRouterImageGenerationInput extends OpenRouterTransportOptions {
  /** Image generation model identifier. */
  readonly model: string;
  /** Prompt describing the image to generate or edit. */
  readonly prompt: string;
  /** Optional number of images to generate (positive safe integer). */
  readonly n?: number;
  /** Optional aspect ratio (for example `'16:9'` or `'1:1'`). */
  readonly aspectRatio?: string;
  /** Optional target resolution (for example `'1K'` or `'1024x1024'`). */
  readonly resolution?: string;
  /** Preferred output format (`'b64_json'` or `'url'`). */
  readonly responseFormat?: 'b64_json' | 'url';
  /** Optional reference images for editing or style/character guidance. */
  readonly inputReferences?: readonly unknown[];
  /** Optional OpenRouter upstream provider routing preferences. */
  readonly provider?: OpenRouterProviderRouting;
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
  /** Maximum JSON response size in bytes (default 16 MiB). */
  readonly maxResponseBytes?: number;
}

/** Generated image entries and OpenRouter metadata returned by {@link openRouterGenerateImages}. */
export interface OpenRouterImageGenerationResult {
  readonly created?: number;
  readonly images: OpenRouterImageGenerationResponse['data'];
  readonly expiresAt?: number;
  readonly usage?: OpenRouterImageGenerationResponse['usage'];
  readonly raw: OpenRouterImageGenerationResponse;
  readonly status: number;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly costUsd?: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** Generate images through OpenRouter's Unified Image API (`POST /images`). */
export async function openRouterGenerateImages(
  input: OpenRouterImageGenerationInput,
): Promise<OpenRouterImageGenerationResult> {
  assertOpenRouterDirectAuth(input);
  const model = assertNonEmptyOpenRouterField(
    'openRouterGenerateImages',
    'model',
    input.model,
  );
  assertNonEmptyOpenRouterField('openRouterGenerateImages', 'prompt', input.prompt);
  if (input.n !== undefined) assertPositiveSafeInteger('n', input.n);
  assertNoExtraBodyClash('openRouterGenerateImages', input.extraBody, IMAGE_OWNED_KEYS);
  const provider =
    input.provider !== undefined
      ? serializeOpenRouterProviderRouting(input.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(input.extraBody ?? {}),
    model,
    prompt: input.prompt,
    ...(input.n !== undefined && { n: input.n }),
    ...(input.aspectRatio !== undefined && { aspect_ratio: input.aspectRatio }),
    ...(input.resolution !== undefined && { resolution: input.resolution }),
    ...(input.responseFormat !== undefined && { response_format: input.responseFormat }),
    ...(input.inputReferences !== undefined && {
      input_references: [...input.inputReferences],
    }),
    ...(provider !== undefined && { provider }),
  };

  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: '/images',
    method: 'POST',
    body,
    schema: OpenRouterImageGenerationResponseSchema,
  });

  return {
    ...(response.data.created !== undefined && { created: response.data.created }),
    images: response.data.data,
    ...(response.data.expires_at !== undefined && { expiresAt: response.data.expires_at }),
    ...(response.data.usage !== undefined && { usage: response.data.usage }),
    raw: response.data,
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    ...(response.costUsd !== undefined && { costUsd: response.costUsd }),
    headers: response.headers,
  };
}

const VideoSubmitResponseSchema = z
  .object({
    id: z.string().min(1),
    status: z.string().min(1),
    polling_url: z.string().min(1).optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /videos` submit wire response. */
export type OpenRouterVideoSubmitResponse = z.infer<typeof VideoSubmitResponseSchema>;

const VideoStatusResponseSchema = z
  .object({
    id: z.string().min(1),
    status: z.string().min(1),
    generation_id: z.string().min(1).optional(),
    urls: z.array(z.string()).optional(),
    unsigned_urls: z.array(z.string()).optional(),
    expires_at: z.int().nonnegative().optional(),
    usage: MediaUsageSchema.optional(),
    error: z.unknown().optional(),
  })
  .loose();

/** Parsed OpenRouter `GET /videos/{jobId}` status wire response. */
export type OpenRouterVideoStatusResponse = z.infer<typeof VideoStatusResponseSchema>;

/** Input options for {@link openRouterSubmitVideo} (`POST /videos`). */
export interface OpenRouterVideoSubmitInput extends OpenRouterTransportOptions {
  /** Video generation model identifier (for example `'google/veo-3.1'`). */
  readonly model: string;
  /** Prompt describing the video to generate. */
  readonly prompt: string;
  /** Optional video duration in seconds (positive finite number). */
  readonly duration?: number;
  /** Optional aspect ratio (for example `'16:9'`). */
  readonly aspectRatio?: string;
  /** Optional output resolution (for example `'720p'` or `'1080p'`). */
  readonly resolution?: string;
  /** Whether to generate synchronized audio alongside the video. */
  readonly generateAudio?: boolean;
  /** Optional start/end frame images for image-to-video generation. */
  readonly frameImages?: readonly unknown[];
  /** Optional reference media assets (images, audio, or video) for reference-to-video generation. */
  readonly inputReferences?: readonly unknown[];
  /** Optional HTTP(S) webhook URL invoked when the video job reaches a terminal state. */
  readonly callbackUrl?: string;
  /** Optional OpenRouter upstream provider routing preferences. */
  readonly provider?: OpenRouterProviderRouting;
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
  /** Maximum JSON response size in bytes (default 16 MiB). */
  readonly maxResponseBytes?: number;
}

/** Submitted async video job handle returned by {@link openRouterSubmitVideo}. */
export interface OpenRouterVideoSubmitResult {
  readonly id: string;
  readonly jobStatus: string;
  readonly pollingUrl?: string;
  readonly raw: OpenRouterVideoSubmitResponse;
  readonly status: number;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly costUsd?: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** Input options for {@link openRouterGetVideo} and {@link openRouterDownloadVideo}. */
export interface OpenRouterVideoJobInput extends OpenRouterTransportOptions {
  /** Video generation job identifier returned by {@link openRouterSubmitVideo}. */
  readonly jobId: string;
  /** Maximum JSON response size in bytes (used by {@link openRouterGetVideo}, default 16 MiB). */
  readonly maxResponseBytes?: number;
}

/** Polled async video job status, signed URLs, and usage returned by {@link openRouterGetVideo}. */
export interface OpenRouterVideoStatusResult {
  readonly id: string;
  readonly jobStatus: string;
  readonly urls?: readonly string[];
  readonly unsignedUrls?: readonly string[];
  readonly expiresAt?: number;
  readonly usage?: OpenRouterVideoStatusResponse['usage'];
  readonly error?: unknown;
  readonly raw: OpenRouterVideoStatusResponse;
  readonly status: number;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly costUsd?: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** Submit an asynchronous video generation job through OpenRouter's `POST /videos` endpoint. */
export async function openRouterSubmitVideo(
  input: OpenRouterVideoSubmitInput,
): Promise<OpenRouterVideoSubmitResult> {
  assertOpenRouterDirectAuth(input);
  const model = assertNonEmptyOpenRouterField('openRouterSubmitVideo', 'model', input.model);
  assertNonEmptyOpenRouterField('openRouterSubmitVideo', 'prompt', input.prompt);
  if (
    input.duration !== undefined &&
    (!Number.isFinite(input.duration) || input.duration <= 0)
  ) {
    throw new RangeError('openRouterSubmitVideo: duration must be a positive finite number');
  }
  const callbackUrl =
    input.callbackUrl !== undefined
      ? assertOpenRouterHttpUrl('callbackUrl', input.callbackUrl)
      : undefined;
  assertNoExtraBodyClash('openRouterSubmitVideo', input.extraBody, VIDEO_OWNED_KEYS);
  const provider =
    input.provider !== undefined
      ? serializeOpenRouterProviderRouting(input.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(input.extraBody ?? {}),
    model,
    prompt: input.prompt,
    ...(input.duration !== undefined && { duration: input.duration }),
    ...(input.aspectRatio !== undefined && { aspect_ratio: input.aspectRatio }),
    ...(input.resolution !== undefined && { resolution: input.resolution }),
    ...(input.generateAudio !== undefined && { generate_audio: input.generateAudio }),
    ...(input.frameImages !== undefined && { frame_images: [...input.frameImages] }),
    ...(input.inputReferences !== undefined && {
      input_references: [...input.inputReferences],
    }),
    ...(callbackUrl !== undefined && { callback_url: callbackUrl }),
    ...(provider !== undefined && { provider }),
  };

  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: '/videos',
    method: 'POST',
    body,
    schema: VideoSubmitResponseSchema,
  });

  return {
    id: response.data.id,
    jobStatus: response.data.status,
    ...(response.data.polling_url !== undefined && { pollingUrl: response.data.polling_url }),
    raw: response.data,
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    ...(response.costUsd !== undefined && { costUsd: response.costUsd }),
    headers: response.headers,
  };
}

/** Poll the status, output URLs, and cost of an OpenRouter video generation job (`GET /videos/{jobId}`). */
export async function openRouterGetVideo(
  input: OpenRouterVideoJobInput,
): Promise<OpenRouterVideoStatusResult> {
  assertOpenRouterDirectAuth(input);
  const jobId = assertOpenRouterPathSegment('jobId', input.jobId);
  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: `/videos/${encodeURIComponent(jobId)}`,
    method: 'GET',
    schema: VideoStatusResponseSchema,
  });

  return {
    id: response.data.id,
    jobStatus: response.data.status,
    ...(response.data.urls !== undefined && { urls: response.data.urls }),
    ...(response.data.unsigned_urls !== undefined && {
      unsignedUrls: response.data.unsigned_urls,
    }),
    ...(response.data.expires_at !== undefined && { expiresAt: response.data.expires_at }),
    ...(response.data.usage !== undefined && { usage: response.data.usage }),
    ...(response.data.error !== undefined && { error: response.data.error }),
    raw: response.data,
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    ...(response.costUsd !== undefined && { costUsd: response.costUsd }),
    headers: response.headers,
  };
}

/** Stream the completed binary video bytes through OpenRouter's authenticated `GET /videos/{jobId}/content` endpoint. */
export async function openRouterDownloadVideo(
  input: Omit<OpenRouterVideoJobInput, 'maxResponseBytes'>,
): Promise<OpenRouterStreamResponse> {
  assertOpenRouterDirectAuth(input);
  const jobId = assertOpenRouterPathSegment('jobId', input.jobId);
  return openRouterRequestStream({
    ...pickOpenRouterTransport(input),
    path: `/videos/${encodeURIComponent(jobId)}/content`,
    method: 'GET',
  });
}
