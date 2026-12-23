import { z } from 'zod';
import {
  assertNonNegativeSafeInteger,
  assertPositiveSafeInteger,
} from '../../internal/positive-integer';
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
import {
  type OpenRouterStreamResponse,
  openRouterRequestStream,
} from './openrouter-stream';
import { assertOpenRouterHttpUrl, assertOpenRouterPathSegment } from './openrouter-url';
import {
  ExtraBodySchema,
  type OpenRouterResponseMeta,
  OpenRouterUsageSchema,
  parseOpenRouterRequest,
  RangedNumber,
  responseMetaOf,
} from './openrouter-wire';
import { assertNoExtraBodyClash } from './provider-http';
import { NonNegativeInt } from './provider-usage';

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

/** Zod schema validating OpenRouter's `POST /images` Unified Image API response envelope. */
export const OpenRouterImageGenerationResponseSchema = z
  .object({
    created: NonNegativeInt.optional(),
    data: z.array(ImageItemSchema),
    expires_at: NonNegativeInt.optional(),
    usage: OpenRouterUsageSchema.optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /images` wire response inferred from `OpenRouterImageGenerationResponseSchema`. */
export type OpenRouterImageGenerationResponse = z.infer<
  typeof OpenRouterImageGenerationResponseSchema
>;

const ImageGenerationRequestSchema = z.object({
  /** Image generation model identifier. */
  model: z.string(),
  /** Prompt describing the image to generate or edit. */
  prompt: z.string(),
  /** Optional number of images to generate (positive safe integer). */
  n: RangedNumber.optional(),
  /** Optional aspect ratio (for example `'16:9'` or `'1:1'`). */
  aspectRatio: z.string().optional(),
  /** Optional target resolution (for example `'1K'` or `'1024x1024'`). */
  resolution: z.string().optional(),
  /** Preferred output format (`'b64_json'` or `'url'`). */
  responseFormat: z.enum(['b64_json', 'url']).optional(),
  /** Optional reference images for editing or style/character guidance. */
  inputReferences: z.array(z.unknown()).readonly().optional(),
  /** Optional OpenRouter upstream provider routing preferences. */
  provider: OpenRouterProviderRoutingSchema.optional(),
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  extraBody: ExtraBodySchema.optional(),
});

/** Input options for {@link openRouterGenerateImages} (`POST /images`): the request fields plus the shared transport. */
export type OpenRouterImageGenerationInput = z.input<
  typeof ImageGenerationRequestSchema
> &
  OpenRouterTransportOptions & {
    /** Maximum JSON response size in bytes (default 16 MiB). */
    readonly maxResponseBytes?: number;
  };

/** Generated image entries and OpenRouter metadata returned by {@link openRouterGenerateImages}. */
export interface OpenRouterImageGenerationResult extends OpenRouterResponseMeta {
  readonly created?: number;
  readonly images: OpenRouterImageGenerationResponse['data'];
  readonly expiresAt?: number;
  readonly usage?: OpenRouterImageGenerationResponse['usage'];
  readonly raw: OpenRouterImageGenerationResponse;
}

/** Generate images through OpenRouter's Unified Image API (`POST /images`). */
export async function openRouterGenerateImages(
  input: OpenRouterImageGenerationInput,
): Promise<OpenRouterImageGenerationResult> {
  assertOpenRouterDirectAuth(input);
  const request = parseOpenRouterRequest(
    'openRouterGenerateImages',
    ImageGenerationRequestSchema,
    input,
  );
  const model = assertNonEmptyOpenRouterField(
    'openRouterGenerateImages',
    'model',
    request.model,
  );
  assertNonEmptyOpenRouterField('openRouterGenerateImages', 'prompt', request.prompt);
  if (request.n !== undefined) assertPositiveSafeInteger('n', request.n);
  assertNoExtraBodyClash('openRouterGenerateImages', request.extraBody, IMAGE_OWNED_KEYS);
  const provider =
    request.provider !== undefined
      ? serializeOpenRouterProviderRouting(request.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(request.extraBody ?? {}),
    model,
    prompt: request.prompt,
    ...(request.n !== undefined && { n: request.n }),
    ...(request.aspectRatio !== undefined && { aspect_ratio: request.aspectRatio }),
    ...(request.resolution !== undefined && { resolution: request.resolution }),
    ...(request.responseFormat !== undefined && {
      response_format: request.responseFormat,
    }),
    ...(request.inputReferences !== undefined && {
      input_references: [...request.inputReferences],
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
    ...(response.data.expires_at !== undefined && {
      expiresAt: response.data.expires_at,
    }),
    ...(response.data.usage !== undefined && { usage: response.data.usage }),
    raw: response.data,
    ...responseMetaOf(response),
  };
}

/** Zod schema validating OpenRouter's `POST /videos` submit response. */
export const OpenRouterVideoSubmitResponseSchema = z
  .object({
    id: z.string().min(1),
    status: z.string().min(1),
    polling_url: z.string().min(1).optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /videos` submit wire response inferred from `OpenRouterVideoSubmitResponseSchema`. */
export type OpenRouterVideoSubmitResponse = z.infer<
  typeof OpenRouterVideoSubmitResponseSchema
>;

/** Zod schema validating OpenRouter's `GET /videos/{jobId}` status response. */
export const OpenRouterVideoStatusResponseSchema = z
  .object({
    id: z.string().min(1),
    status: z.string().min(1),
    generation_id: z.string().min(1).optional(),
    urls: z.array(z.string()).optional(),
    unsigned_urls: z.array(z.string()).optional(),
    expires_at: NonNegativeInt.optional(),
    usage: OpenRouterUsageSchema.optional(),
    error: z.unknown().optional(),
  })
  .loose();

/** Parsed OpenRouter `GET /videos/{jobId}` status wire response inferred from `OpenRouterVideoStatusResponseSchema`. */
export type OpenRouterVideoStatusResponse = z.infer<
  typeof OpenRouterVideoStatusResponseSchema
>;

const VideoSubmitRequestSchema = z.object({
  /** Video generation model identifier (for example `'google/veo-3.1'`). */
  model: z.string(),
  /** Prompt describing the video to generate. */
  prompt: z.string(),
  /** Optional video duration in seconds (positive finite number). */
  duration: RangedNumber.optional(),
  /** Optional aspect ratio (for example `'16:9'`). */
  aspectRatio: z.string().optional(),
  /** Optional output resolution (for example `'720p'` or `'1080p'`). */
  resolution: z.string().optional(),
  /** Whether to generate synchronized audio alongside the video. */
  generateAudio: z.boolean().optional(),
  /** Optional start/end frame images for image-to-video generation. */
  frameImages: z.array(z.unknown()).readonly().optional(),
  /** Optional reference media assets (images, audio, or video) for reference-to-video generation. */
  inputReferences: z.array(z.unknown()).readonly().optional(),
  /** Optional HTTP(S) webhook URL invoked when the video job reaches a terminal state. */
  callbackUrl: z.string().optional(),
  /** Optional OpenRouter upstream provider routing preferences. */
  provider: OpenRouterProviderRoutingSchema.optional(),
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  extraBody: ExtraBodySchema.optional(),
});

/** Input options for {@link openRouterSubmitVideo} (`POST /videos`): the request fields plus the shared transport. */
export type OpenRouterVideoSubmitInput = z.input<typeof VideoSubmitRequestSchema> &
  OpenRouterTransportOptions & {
    /** Maximum JSON response size in bytes (default 16 MiB). */
    readonly maxResponseBytes?: number;
  };

/** Submitted async video job handle returned by {@link openRouterSubmitVideo}. */
export interface OpenRouterVideoSubmitResult extends OpenRouterResponseMeta {
  readonly id: string;
  readonly jobStatus: string;
  readonly pollingUrl?: string;
  readonly raw: OpenRouterVideoSubmitResponse;
}

const VideoJobRequestSchema = z.object({
  /** Video generation job identifier returned by {@link openRouterSubmitVideo}. */
  jobId: z.string(),
  /** Which generated output to download, zero-based (used by {@link openRouterDownloadVideo}; OpenRouter's default is 0). */
  index: RangedNumber.optional(),
});

/** Input options for {@link openRouterGetVideo} and {@link openRouterDownloadVideo}: the job fields plus the shared transport. */
export type OpenRouterVideoJobInput = z.input<typeof VideoJobRequestSchema> &
  OpenRouterTransportOptions & {
    /** Maximum JSON response size in bytes (used by {@link openRouterGetVideo}, default 16 MiB). */
    readonly maxResponseBytes?: number;
  };

/** Polled async video job status, signed URLs, and usage returned by {@link openRouterGetVideo}. */
export interface OpenRouterVideoStatusResult extends OpenRouterResponseMeta {
  readonly id: string;
  readonly jobStatus: string;
  readonly urls?: readonly string[];
  readonly unsignedUrls?: readonly string[];
  readonly expiresAt?: number;
  readonly usage?: OpenRouterVideoStatusResponse['usage'];
  readonly error?: unknown;
  readonly raw: OpenRouterVideoStatusResponse;
}

/** Submit an asynchronous video generation job through OpenRouter's `POST /videos` endpoint. */
export async function openRouterSubmitVideo(
  input: OpenRouterVideoSubmitInput,
): Promise<OpenRouterVideoSubmitResult> {
  assertOpenRouterDirectAuth(input);
  const request = parseOpenRouterRequest(
    'openRouterSubmitVideo',
    VideoSubmitRequestSchema,
    input,
  );
  const model = assertNonEmptyOpenRouterField(
    'openRouterSubmitVideo',
    'model',
    request.model,
  );
  assertNonEmptyOpenRouterField('openRouterSubmitVideo', 'prompt', request.prompt);
  if (
    request.duration !== undefined &&
    (!Number.isFinite(request.duration) || request.duration <= 0)
  ) {
    throw new RangeError(
      'openRouterSubmitVideo: duration must be a positive finite number',
    );
  }
  const callbackUrl =
    request.callbackUrl !== undefined
      ? assertOpenRouterHttpUrl('callbackUrl', request.callbackUrl)
      : undefined;
  assertNoExtraBodyClash('openRouterSubmitVideo', request.extraBody, VIDEO_OWNED_KEYS);
  const provider =
    request.provider !== undefined
      ? serializeOpenRouterProviderRouting(request.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(request.extraBody ?? {}),
    model,
    prompt: request.prompt,
    ...(request.duration !== undefined && { duration: request.duration }),
    ...(request.aspectRatio !== undefined && { aspect_ratio: request.aspectRatio }),
    ...(request.resolution !== undefined && { resolution: request.resolution }),
    ...(request.generateAudio !== undefined && { generate_audio: request.generateAudio }),
    ...(request.frameImages !== undefined && { frame_images: [...request.frameImages] }),
    ...(request.inputReferences !== undefined && {
      input_references: [...request.inputReferences],
    }),
    ...(callbackUrl !== undefined && { callback_url: callbackUrl }),
    ...(provider !== undefined && { provider }),
  };

  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: '/videos',
    method: 'POST',
    body,
    schema: OpenRouterVideoSubmitResponseSchema,
  });

  return {
    id: response.data.id,
    jobStatus: response.data.status,
    ...(response.data.polling_url !== undefined && {
      pollingUrl: response.data.polling_url,
    }),
    raw: response.data,
    ...responseMetaOf(response),
  };
}

/** Poll the status, output URLs, and cost of an OpenRouter video generation job (`GET /videos/{jobId}`). */
export async function openRouterGetVideo(
  input: Omit<OpenRouterVideoJobInput, 'index'>,
): Promise<OpenRouterVideoStatusResult> {
  assertOpenRouterDirectAuth(input);
  const request = parseOpenRouterRequest(
    'openRouterGetVideo',
    VideoJobRequestSchema,
    input,
  );
  const jobId = assertOpenRouterPathSegment('jobId', request.jobId);
  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: `/videos/${encodeURIComponent(jobId)}`,
    method: 'GET',
    schema: OpenRouterVideoStatusResponseSchema,
  });

  return {
    id: response.data.id,
    jobStatus: response.data.status,
    ...(response.data.urls !== undefined && { urls: response.data.urls }),
    ...(response.data.unsigned_urls !== undefined && {
      unsignedUrls: response.data.unsigned_urls,
    }),
    ...(response.data.expires_at !== undefined && {
      expiresAt: response.data.expires_at,
    }),
    ...(response.data.usage !== undefined && { usage: response.data.usage }),
    ...(response.data.error !== undefined && { error: response.data.error }),
    raw: response.data,
    ...responseMetaOf(response),
  };
}

/** Stream the completed binary video bytes through OpenRouter's authenticated `GET /videos/{jobId}/content` endpoint. */
export async function openRouterDownloadVideo(
  input: Omit<OpenRouterVideoJobInput, 'maxResponseBytes'>,
): Promise<OpenRouterStreamResponse> {
  assertOpenRouterDirectAuth(input);
  const request = parseOpenRouterRequest(
    'openRouterDownloadVideo',
    VideoJobRequestSchema,
    input,
  );
  const jobId = assertOpenRouterPathSegment('jobId', request.jobId);
  const index = request.index;
  assertNonNegativeSafeInteger('openRouterDownloadVideo: index', index, RangeError);
  return openRouterRequestStream({
    ...pickOpenRouterTransport(input),
    path: `/videos/${encodeURIComponent(jobId)}/content`,
    method: 'GET',
    ...(index !== undefined && { query: { index } }),
  });
}
