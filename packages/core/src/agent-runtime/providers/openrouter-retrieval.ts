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
import { assertNoExtraBodyClash } from './provider-http';

const NonNegativeInt = z.int().nonnegative();
const NonNegativeNum = z.number().nonnegative();

const EMBEDDINGS_OWNED_KEYS = [
  'model',
  'input',
  'encoding_format',
  'dimensions',
  'user',
  'provider',
] as const;

const RERANK_OWNED_KEYS = ['model', 'query', 'documents', 'top_n', 'provider'] as const;

const RetrievalUsageSchema = z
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

const EmbeddingDatumSchema = z
  .object({
    index: NonNegativeInt,
    embedding: z.union([z.array(z.number()), z.string()]),
  })
  .loose();

const EmbeddingsResponseSchema = z
  .object({
    model: z.string().min(1).optional(),
    data: z.array(EmbeddingDatumSchema),
    usage: RetrievalUsageSchema.optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /embeddings` wire response. */
export type OpenRouterEmbeddingsResponse = z.infer<typeof EmbeddingsResponseSchema>;

/** Input options for {@link openRouterEmbeddings} (`POST /embeddings`). */
export interface OpenRouterEmbeddingsInput extends OpenRouterTransportOptions {
  /** Embedding model identifier (for example `'openai/text-embedding-3-small'`). */
  readonly model: string;
  /** Single text or non-empty array of texts to embed. */
  readonly input: string | readonly string[];
  /** Vector encoding format (`'float'` or `'base64'`). */
  readonly encodingFormat?: 'float' | 'base64';
  /** Optional output embedding dimension count (positive safe integer). */
  readonly dimensions?: number;
  /** Optional stable end-user identifier forwarded to OpenRouter. */
  readonly user?: string;
  /** Optional OpenRouter upstream provider routing preferences. */
  readonly provider?: OpenRouterProviderRouting;
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
  /** Maximum JSON response size in bytes (default 16 MiB). */
  readonly maxResponseBytes?: number;
}

/** Generated embedding vectors and OpenRouter metadata returned by {@link openRouterEmbeddings}. */
export interface OpenRouterEmbeddingsResult {
  readonly model?: string;
  readonly data: OpenRouterEmbeddingsResponse['data'];
  readonly usage?: OpenRouterEmbeddingsResponse['usage'];
  readonly raw: OpenRouterEmbeddingsResponse;
  readonly status: number;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly costUsd?: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** Generate vector embeddings through OpenRouter's `POST /embeddings` endpoint. */
export async function openRouterEmbeddings(
  input: OpenRouterEmbeddingsInput,
): Promise<OpenRouterEmbeddingsResult> {
  assertOpenRouterDirectAuth(input);
  const model = assertNonEmptyOpenRouterField('openRouterEmbeddings', 'model', input.model);
  if (Array.isArray(input.input) && input.input.length === 0) {
    throw new TypeError('openRouterEmbeddings: input array must not be empty');
  }
  if (input.dimensions !== undefined)
    assertPositiveSafeInteger('dimensions', input.dimensions);
  assertNoExtraBodyClash('openRouterEmbeddings', input.extraBody, EMBEDDINGS_OWNED_KEYS);
  const provider =
    input.provider !== undefined
      ? serializeOpenRouterProviderRouting(input.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(input.extraBody ?? {}),
    model,
    input: Array.isArray(input.input) ? [...input.input] : input.input,
    ...(input.encodingFormat !== undefined && { encoding_format: input.encodingFormat }),
    ...(input.dimensions !== undefined && { dimensions: input.dimensions }),
    ...(input.user !== undefined && { user: input.user }),
    ...(provider !== undefined && { provider }),
  };

  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: '/embeddings',
    method: 'POST',
    body,
    schema: EmbeddingsResponseSchema,
  });

  return {
    ...(response.data.model !== undefined && { model: response.data.model }),
    data: response.data.data,
    ...(response.data.usage !== undefined && { usage: response.data.usage }),
    raw: response.data,
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    ...(response.costUsd !== undefined && { costUsd: response.costUsd }),
    headers: response.headers,
  };
}

const RerankResultItemSchema = z
  .object({
    index: NonNegativeInt,
    relevance_score: z.number().finite(),
    document: z.object({ text: z.string() }).loose().optional(),
  })
  .loose();

const RerankResponseSchema = z
  .object({
    results: z.array(RerankResultItemSchema),
    meta: z.record(z.string(), z.unknown()).optional(),
    usage: RetrievalUsageSchema.optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /rerank` wire response. */
export type OpenRouterRerankResponse = z.infer<typeof RerankResponseSchema>;

/** Input options for {@link openRouterRerank} (`POST /rerank`). */
export interface OpenRouterRerankInput extends OpenRouterTransportOptions {
  /** Reranking model identifier (for example `'cohere/rerank-v3.5'`). */
  readonly model: string;
  /** Query string against which candidate documents are scored. */
  readonly query: string;
  /** Non-empty list of candidate documents to rank. */
  readonly documents: readonly string[];
  /** Optional maximum number of top-ranked results to return (positive safe integer). */
  readonly topN?: number;
  /** Optional OpenRouter upstream provider routing preferences. */
  readonly provider?: OpenRouterProviderRouting;
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
  /** Maximum JSON response size in bytes (default 16 MiB). */
  readonly maxResponseBytes?: number;
}

/** Ranked relevance results and OpenRouter metadata returned by {@link openRouterRerank}. */
export interface OpenRouterRerankResult {
  readonly results: readonly {
    readonly index: number;
    readonly relevanceScore: number;
    readonly document?: { readonly text: string };
  }[];
  readonly meta?: OpenRouterRerankResponse['meta'];
  readonly usage?: OpenRouterRerankResponse['usage'];
  readonly raw: OpenRouterRerankResponse;
  readonly status: number;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly costUsd?: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** Rerank candidate documents against a query through OpenRouter's `POST /rerank` endpoint. */
export async function openRouterRerank(
  input: OpenRouterRerankInput,
): Promise<OpenRouterRerankResult> {
  assertOpenRouterDirectAuth(input);
  const model = assertNonEmptyOpenRouterField('openRouterRerank', 'model', input.model);
  assertNonEmptyOpenRouterField('openRouterRerank', 'query', input.query);
  if (input.documents.length === 0) {
    throw new TypeError('openRouterRerank: documents must be a non-empty array');
  }
  if (input.topN !== undefined) assertPositiveSafeInteger('topN', input.topN);
  assertNoExtraBodyClash('openRouterRerank', input.extraBody, RERANK_OWNED_KEYS);
  const provider =
    input.provider !== undefined
      ? serializeOpenRouterProviderRouting(input.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(input.extraBody ?? {}),
    model,
    query: input.query,
    documents: [...input.documents],
    ...(input.topN !== undefined && { top_n: input.topN }),
    ...(provider !== undefined && { provider }),
  };

  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: '/rerank',
    method: 'POST',
    body,
    schema: RerankResponseSchema,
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
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    ...(response.costUsd !== undefined && { costUsd: response.costUsd }),
    headers: response.headers,
  };
}
