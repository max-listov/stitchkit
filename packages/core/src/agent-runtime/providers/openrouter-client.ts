import type { z } from 'zod';
import { openRouterAudioTranscription } from './openrouter-audio';
import {
  assertValidOpenRouterApiKey,
  type OpenRouterJsonResponse,
  type OpenRouterRequestJsonOptions,
  type OpenRouterTransportOptions,
  openRouterRequestJson,
} from './openrouter-http';
import {
  openRouterDownloadVideo,
  openRouterGenerateImages,
  openRouterGetVideo,
  openRouterSubmitVideo,
} from './openrouter-media';
import { openRouterEmbeddings, openRouterRerank } from './openrouter-retrieval';
import {
  type OpenRouterAudioSpeechInput,
  type OpenRouterAudioSpeechResult,
  type OpenRouterAudioSpeechUrlResult,
  openRouterAudioSpeech,
} from './openrouter-speech';
import { openRouterRequestStream } from './openrouter-stream';
import { openRouterSystemOne } from './openrouter-systemone';
import { validateOpenRouterBaseUrl } from './openrouter-url';

/**
 * Transport settings a {@link createOpenRouterClient} client applies to every call. A call's own value
 * wins; `headers` and `providerApiKeys` are merged key by key, the call's entries over the client's.
 */
export type OpenRouterClientOptions = Omit<OpenRouterTransportOptions, 'signal'>;

/**
 * The OpenRouter non-chat clients with shared transport settings bound once. Each method is the
 * function of the same name (`audioTranscription` → `openRouterAudioTranscription`) called with the
 * client's settings under the call's input.
 */
export interface OpenRouterClient {
  readonly audioTranscription: typeof openRouterAudioTranscription;
  readonly audioSpeech: typeof openRouterAudioSpeech;
  readonly systemOne: typeof openRouterSystemOne;
  readonly generateImages: typeof openRouterGenerateImages;
  readonly submitVideo: typeof openRouterSubmitVideo;
  readonly getVideo: typeof openRouterGetVideo;
  readonly downloadVideo: typeof openRouterDownloadVideo;
  readonly embeddings: typeof openRouterEmbeddings;
  readonly rerank: typeof openRouterRerank;
  readonly requestJson: typeof openRouterRequestJson;
  readonly requestStream: typeof openRouterRequestStream;
}

/** The client settings under one call's input: scalars from the call win, header and BYOK maps merge. */
function underCall<I extends OpenRouterClientOptions>(
  defaults: OpenRouterClientOptions,
  input: I,
): I {
  const headers =
    defaults.headers !== undefined && input.headers !== undefined
      ? { ...defaults.headers, ...input.headers }
      : (input.headers ?? defaults.headers);
  const providerApiKeys =
    defaults.providerApiKeys !== undefined && input.providerApiKeys !== undefined
      ? { ...defaults.providerApiKeys, ...input.providerApiKeys }
      : (input.providerApiKeys ?? defaults.providerApiKeys);
  return {
    ...defaults,
    ...input,
    ...(headers !== undefined && { headers }),
    ...(providerApiKeys !== undefined && { providerApiKeys }),
  };
}

/** Bind `defaults` under every call of `call`; see {@link underCall}. */
function withDefaults<I extends OpenRouterClientOptions, R>(
  call: (input: I) => R,
  defaults: OpenRouterClientOptions,
): (input: I) => R {
  return (input) => call(underCall(defaults, input));
}

/**
 * Create one OpenRouter client for the non-chat endpoints: `apiKey`, `baseUrl`, `fetch`, headers,
 * attribution, BYOK keys and limits are stated once instead of on every call. An invalid `baseUrl` or
 * static `apiKey` is refused here, before any call; `headers` and `providerApiKeys` are copied.
 */
export function createOpenRouterClient(
  options: OpenRouterClientOptions = {},
): OpenRouterClient {
  validateOpenRouterBaseUrl(options.baseUrl);
  assertValidOpenRouterApiKey(options.apiKey);
  const defaults: OpenRouterClientOptions = {
    ...options,
    ...(options.headers !== undefined && { headers: { ...options.headers } }),
    ...(options.providerApiKeys !== undefined && {
      providerApiKeys: { ...options.providerApiKeys },
    }),
  };

  function audioSpeech(
    input: OpenRouterAudioSpeechInput & { readonly outputDelivery?: 'stream' },
  ): Promise<OpenRouterAudioSpeechResult>;
  function audioSpeech(
    input: OpenRouterAudioSpeechInput,
  ): Promise<OpenRouterAudioSpeechResult | OpenRouterAudioSpeechUrlResult>;
  function audioSpeech(
    input: OpenRouterAudioSpeechInput,
  ): Promise<OpenRouterAudioSpeechResult | OpenRouterAudioSpeechUrlResult> {
    return openRouterAudioSpeech(underCall(defaults, input));
  }

  function requestJson<T>(
    input: OpenRouterRequestJsonOptions & { readonly schema: z.ZodType<T> },
  ): Promise<OpenRouterJsonResponse<T>>;
  function requestJson(
    input: OpenRouterRequestJsonOptions & { readonly schema?: undefined },
  ): Promise<OpenRouterJsonResponse<unknown>>;
  function requestJson(
    input: OpenRouterRequestJsonOptions,
  ): Promise<OpenRouterJsonResponse<unknown>> {
    const merged = underCall(defaults, input);
    return input.schema === undefined
      ? openRouterRequestJson({ ...merged, schema: undefined })
      : openRouterRequestJson({ ...merged, schema: input.schema });
  }

  return {
    audioTranscription: withDefaults(openRouterAudioTranscription, defaults),
    audioSpeech,
    systemOne: withDefaults(openRouterSystemOne, defaults),
    generateImages: withDefaults(openRouterGenerateImages, defaults),
    submitVideo: withDefaults(openRouterSubmitVideo, defaults),
    getVideo: withDefaults(openRouterGetVideo, defaults),
    downloadVideo: withDefaults(openRouterDownloadVideo, defaults),
    embeddings: withDefaults(openRouterEmbeddings, defaults),
    rerank: withDefaults(openRouterRerank, defaults),
    requestJson,
    requestStream: withDefaults(openRouterRequestStream, defaults),
  };
}
