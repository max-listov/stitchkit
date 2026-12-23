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
  OpenRouterProviderRoutingSchema,
  serializeOpenRouterProviderRouting,
} from './openrouter-options';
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

const EMBEDDINGS_OWNED_KEYS = [
  'model',
  'input',
  'encoding_format',
  'dimensions',
  'user',
  'provider',
] as const;

const RERANK_OWNED_KEYS = ['model', 'query', 'documents', 'top_n', 'provider'] as const;

const EmbeddingDatumSchema = z
  .object({
    index: NonNegativeInt,
    embedding: z.union([z.array(z.number()), z.string()]),
  })
  .loose();

/** Zod schema validating OpenRouter's `POST /embeddings` response envelope. */
export const OpenRouterEmbeddingsResponseSchema = z
  .object({
    model: z.string().min(1).optional(),
    data: z.array(EmbeddingDatumSchema),
    usage: OpenRouterUsageSchema.optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /embeddings` wire response inferred from `OpenRouterEmbeddingsResponseSchema`. */
export type OpenRouterEmbeddingsResponse = z.infer<
  typeof OpenRouterEmbeddingsResponseSchema
>;

const EmbeddingsRequestSchema = z.object({
  /** Embedding model identifier (for example `'openai/text-embedding-3-small'`). */
  model: z.string(),
  /** Single text or non-empty array of texts to embed. */
  input: z.union([z.string(), z.array(z.string()).min(1).readonly()]),
  /** Vector encoding format (`'float'` or `'base64'`). */
  encodingFormat: z.enum(['float', 'base64']).optional(),
  /** Optional output embedding dimension count (positive safe integer). */
  dimensions: RangedNumber.optional(),
  /** Optional stable end-user identifier forwarded to OpenRouter. */
  user: z.string().optional(),
  /** Optional OpenRouter upstream provider routing preferences. */
  provider: OpenRouterProviderRoutingSchema.optional(),
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  extraBody: ExtraBodySchema.optional(),
});

/** Input options for {@link openRouterEmbeddings} (`POST /embeddings`): the request fields plus the shared transport. */
export type OpenRouterEmbeddingsInput = z.input<typeof EmbeddingsRequestSchema> &
  OpenRouterTransportOptions & {
    /** Maximum JSON response size in bytes (default 16 MiB). */
    readonly maxResponseBytes?: number;
  };

/** Generated embedding vectors and OpenRouter metadata returned by {@link openRouterEmbeddings}. */
export interface OpenRouterEmbeddingsResult extends OpenRouterResponseMeta {
  readonly model?: string;
  readonly data: OpenRouterEmbeddingsResponse['data'];
  readonly usage?: OpenRouterEmbeddingsResponse['usage'];
  readonly raw: OpenRouterEmbeddingsResponse;
}

/** Generate vector embeddings through OpenRouter's `POST /embeddings` endpoint. */
export async function openRouterEmbeddings(
  input: OpenRouterEmbeddingsInput,
): Promise<OpenRouterEmbeddingsResult> {
  assertOpenRouterDirectAuth(input);
  const request = parseOpenRouterRequest(
    'openRouterEmbeddings',
    EmbeddingsRequestSchema,
    input,
  );
  const model = assertNonEmptyOpenRouterField(
    'openRouterEmbeddings',
    'model',
    request.model,
  );
  if (request.dimensions !== undefined)
    assertPositiveSafeInteger('dimensions', request.dimensions);
  assertNoExtraBodyClash(
    'openRouterEmbeddings',
    request.extraBody,
    EMBEDDINGS_OWNED_KEYS,
  );
  const provider =
    request.provider !== undefined
      ? serializeOpenRouterProviderRouting(request.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(request.extraBody ?? {}),
    model,
    input: typeof request.input === 'string' ? request.input : [...request.input],
    ...(request.encodingFormat !== undefined && {
      encoding_format: request.encodingFormat,
    }),
    ...(request.dimensions !== undefined && { dimensions: request.dimensions }),
    ...(request.user !== undefined && { user: request.user }),
    ...(provider !== undefined && { provider }),
  };

  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: '/embeddings',
    method: 'POST',
    body,
    schema: OpenRouterEmbeddingsResponseSchema,
  });

  return {
    ...(response.data.model !== undefined && { model: response.data.model }),
    data: response.data.data,
    ...(response.data.usage !== undefined && { usage: response.data.usage }),
    raw: response.data,
    ...responseMetaOf(response),
  };
}

/** A rerank candidate: plain text, or `text` and/or `image` (http(s) URL or `data:image/` URI) for multimodal models. */
const RerankDocumentSchema = z.union([
  z.string(),
  z
    .strictObject({
      text: z.string().optional(),
      image: z
        .string()
        .refine((value) => /^(?:https?:\/\/|data:image\/)/iu.test(value.trim()), {
          message: 'image must be an http(s) URL or a data:image/ URI',
        })
        .optional(),
    })
    .refine((value) => value.text !== undefined || value.image !== undefined, {
      message: 'a rerank document object needs text or image',
    }),
]);

const RerankDocumentsSchema = z.array(RerankDocumentSchema).min(1).readonly();

/** The input document echoed back in a rerank result (text and/or image). */
const RerankResultDocumentSchema = z
  .object({ text: z.string().optional(), image: z.string().optional() })
  .loose();

const RerankResultItemSchema = z
  .object({
    index: NonNegativeInt,
    relevance_score: z.number(),
    document: RerankResultDocumentSchema.optional(),
  })
  .loose();

/** Zod schema validating OpenRouter's `POST /rerank` response envelope. */
export const OpenRouterRerankResponseSchema = z
  .object({
    results: z.array(RerankResultItemSchema),
    meta: z.record(z.string(), z.unknown()).optional(),
    usage: OpenRouterUsageSchema.optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /rerank` wire response inferred from `OpenRouterRerankResponseSchema`. */
export type OpenRouterRerankResponse = z.infer<typeof OpenRouterRerankResponseSchema>;

const RerankRequestSchema = z.object({
  /** Reranking model identifier (for example `'cohere/rerank-v3.5'`). */
  model: z.string(),
  /** Query string against which candidate documents are scored. */
  query: z.string(),
  /** Non-empty list of candidate documents: strings, or `{ text?, image? }` objects for multimodal rerank models. */
  documents: RerankDocumentsSchema,
  /** Optional maximum number of top-ranked results to return (positive safe integer). */
  topN: RangedNumber.optional(),
  /** Optional OpenRouter upstream provider routing preferences. */
  provider: OpenRouterProviderRoutingSchema.optional(),
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  extraBody: ExtraBodySchema.optional(),
});

/** Input options for {@link openRouterRerank} (`POST /rerank`): the request fields plus the shared transport. */
export type OpenRouterRerankInput = z.input<typeof RerankRequestSchema> &
  OpenRouterTransportOptions & {
    /** Maximum JSON response size in bytes (default 16 MiB). */
    readonly maxResponseBytes?: number;
  };

/** Ranked relevance results and OpenRouter metadata returned by {@link openRouterRerank}. */
export interface OpenRouterRerankResult extends OpenRouterResponseMeta {
  readonly results: readonly {
    readonly index: number;
    readonly relevanceScore: number;
    readonly document?: z.infer<typeof RerankResultDocumentSchema>;
  }[];
  readonly meta?: OpenRouterRerankResponse['meta'];
  readonly usage?: OpenRouterRerankResponse['usage'];
  readonly raw: OpenRouterRerankResponse;
}

/** Rerank candidate documents against a query through OpenRouter's `POST /rerank` endpoint. */
export async function openRouterRerank(
  input: OpenRouterRerankInput,
): Promise<OpenRouterRerankResult> {
  assertOpenRouterDirectAuth(input);
  const request = parseOpenRouterRequest('openRouterRerank', RerankRequestSchema, input);
  const model = assertNonEmptyOpenRouterField('openRouterRerank', 'model', request.model);
  assertNonEmptyOpenRouterField('openRouterRerank', 'query', request.query);
  if (request.topN !== undefined) assertPositiveSafeInteger('topN', request.topN);
  assertNoExtraBodyClash('openRouterRerank', request.extraBody, RERANK_OWNED_KEYS);
  const provider =
    request.provider !== undefined
      ? serializeOpenRouterProviderRouting(request.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(request.extraBody ?? {}),
    model,
    query: request.query,
    documents: [...request.documents],
    ...(request.topN !== undefined && { top_n: request.topN }),
    ...(provider !== undefined && { provider }),
  };

  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: '/rerank',
    method: 'POST',
    body,
    schema: OpenRouterRerankResponseSchema,
  });

  return {
    results: response.data.results.map((item) => ({
      index: item.index,
      relevanceScore: item.relevance_score,
      ...(item.document !== undefined && { document: item.document }),
    })),
    ...(response.data.meta !== undefined && { meta: response.data.meta }),
    ...(response.data.usage !== undefined && { usage: response.data.usage }),
    raw: response.data,
    ...responseMetaOf(response),
  };
}
