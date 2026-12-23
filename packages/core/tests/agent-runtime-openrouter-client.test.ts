import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { AgentProviderError } from '../src/entrypoints/agent-runtime';
import {
  createOpenRouterClient,
  OPENROUTER_API_BASE_URL,
  type OpenRouterAudioSpeechResult,
  type OpenRouterFetch,
  openRouterEmbeddings,
} from '../src/entrypoints/agent-runtime/openrouter';

interface Seen {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Headers;
}

function recorder(seen: Seen[], reply: (url: URL) => Response): OpenRouterFetch {
  return async (input, init) => {
    seen.push({
      url: input.href,
      method: init?.method,
      headers: new Headers(init?.headers),
    });
    return reply(input);
  };
}

describe('createOpenRouterClient', () => {
  test('applies the client transport settings to every call and lets a call override them', async () => {
    const seen: Seen[] = [];
    const client = createOpenRouterClient({
      apiKey: 'sk-or-client',
      baseUrl: 'https://gateway.example/api/v1',
      headers: { 'x-team': 'a' },
      appName: 'Minutes',
      appUrl: 'https://minutes.example',
      providerApiKeys: { openai: 'sk-byok' },
      timeoutMs: 5_000,
      maxErrorBytes: 1_024,
      fetch: recorder(seen, () => Response.json({ text: 'ok' })),
    });
    await client.audioTranscription({
      model: 'openai/whisper-large-v3',
      audio: { kind: 'base64', data: 'AA==', format: 'wav' },
    });
    await client.audioTranscription({
      model: 'openai/whisper-large-v3',
      audio: { kind: 'base64', data: 'AA==', format: 'wav' },
      apiKey: 'sk-or-call',
    });
    expect(seen.map((call) => call.url)).toEqual([
      'https://gateway.example/api/v1/audio/transcriptions',
      'https://gateway.example/api/v1/audio/transcriptions',
    ]);
    const [first, second] = seen;
    expect(first?.headers.get('authorization')).toBe('Bearer sk-or-client');
    expect(first?.headers.get('x-team')).toBe('a');
    expect(first?.headers.get('x-openrouter-title')).toBe('Minutes');
    expect(first?.headers.get('http-referer')).toBe('https://minutes.example');
    expect(first?.headers.get('x-provider-api-keys')).toBe('{"openai":"sk-byok"}');
    expect(second?.headers.get('authorization')).toBe('Bearer sk-or-call');
  });

  test('refuses an invalid baseUrl or static apiKey when the client is created', () => {
    expect(() =>
      createOpenRouterClient({ baseUrl: 'http://gateway.internal/api/v1?team=a' }),
    ).toThrow(/must use https: unless it names a loopback host/);
    expect(() =>
      createOpenRouterClient({ baseUrl: 'https://gateway.example/api/v1?team=a' }),
    ).toThrow(/must not contain a query string/);
    expect(() => createOpenRouterClient({ apiKey: '   ' })).toThrow(
      /apiKey must be a non-empty/,
    );
    expect(() => createOpenRouterClient({ apiKey: 'sk-or\nx' })).toThrow(/CR or LF/);
  });

  test('merges call headers and BYOK keys over the client ones instead of replacing them', async () => {
    const seen: Seen[] = [];
    const clientHeaders: Record<string, string> = { 'x-team': 'alpha', 'x-env': 'prod' };
    const clientKeys: Record<string, string> = { openai: 'sk-byok-openai' };
    const client = createOpenRouterClient({
      apiKey: 'sk-or-client',
      headers: clientHeaders,
      providerApiKeys: clientKeys,
      fetch: recorder(seen, () => Response.json({ data: {} })),
    });
    // Mutating the objects after creation does not change the client.
    clientHeaders['x-team'] = 'mutated';
    clientKeys.openai = 'mutated';
    await client.requestJson({
      path: '/key',
      headers: { 'x-trace': 't1', 'x-env': 'staging' },
      providerApiKeys: { anthropic: 'sk-byok-anthropic' },
    });
    await client
      .embeddings({ model: 'm', input: 'lamp', headers: { 'x-trace': 't2' } })
      .catch(() => undefined); // the answer is not an embeddings body; only the request matters
    const [json, embeddings] = seen;
    expect(json?.headers.get('x-team')).toBe('alpha');
    expect(json?.headers.get('x-env')).toBe('staging');
    expect(json?.headers.get('x-trace')).toBe('t1');
    expect(JSON.parse(json?.headers.get('x-provider-api-keys') ?? '{}')).toEqual({
      openai: 'sk-byok-openai',
      anthropic: 'sk-byok-anthropic',
    });
    expect(embeddings?.headers.get('x-team')).toBe('alpha');
    expect(embeddings?.headers.get('x-trace')).toBe('t2');
    expect(embeddings?.headers.get('x-provider-api-keys')).toBe(
      '{"openai":"sk-byok-openai"}',
    );
  });

  test('bounds calls by the client timeoutMs and maxErrorBytes', async () => {
    const slow = createOpenRouterClient({
      apiKey: 'sk-or-1',
      timeoutMs: 20,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    });
    await expect(slow.requestJson({ path: '/credits' })).rejects.toThrow(
      /timed out after 20 ms/,
    );

    const noisy = createOpenRouterClient({
      apiKey: 'sk-or-1',
      maxErrorBytes: 64,
      fetch: async () =>
        new Response(`{"error":{"message":"${'x'.repeat(4_096)}"}}`, { status: 500 }),
    });
    const failure = await noisy
      .requestJson({ path: '/credits' })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentProviderError);
    if (failure instanceof AgentProviderError) {
      expect(failure.responseBody).toContain('[truncated after 64 bytes]');
    }
  });

  test('every method is the function of the same name on its own endpoint', async () => {
    const seen: Seen[] = [];
    const client = createOpenRouterClient({
      apiKey: 'sk-or-1',
      fetch: recorder(seen, () =>
        Response.json({ error: { message: 'stop after the request' } }, { status: 400 }),
      ),
    });
    const calls: (() => Promise<unknown>)[] = [
      () =>
        client.audioTranscription({
          model: 'm',
          audio: { kind: 'base64', data: 'AA==', format: 'wav' },
        }),
      () => client.audioSpeech({ model: 'm', input: 'hi', voice: 'v' }),
      () =>
        client.systemOne({
          model: 'm',
          state: 'hello',
          questions: { q: { type: 'noul', instructions: 'yes?' } },
        }),
      () => client.generateImages({ model: 'm', prompt: 'lamp' }),
      () => client.submitVideo({ model: 'm', prompt: 'lamp' }),
      () => client.getVideo({ jobId: 'job-1' }),
      () => client.downloadVideo({ jobId: 'job-1' }),
      () => client.embeddings({ model: 'm', input: 'lamp' }),
      () => client.rerank({ model: 'm', query: 'q', documents: ['d'] }),
      () => client.requestJson({ path: '/credits' }),
      () => client.requestStream({ path: '/audio/speech', body: { input: 'hi' } }),
    ];
    for (const call of calls)
      await expect(call()).rejects.toThrow(/stop after the request/);
    expect(seen.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'POST /api/v1/audio/transcriptions',
      'POST /api/v1/audio/speech',
      'POST /api/v1/systemone',
      'POST /api/v1/images',
      'POST /api/v1/videos',
      'GET /api/v1/videos/job-1',
      'GET /api/v1/videos/job-1/content',
      'POST /api/v1/embeddings',
      'POST /api/v1/rerank',
      'GET /api/v1/credits',
      'POST /api/v1/audio/speech',
    ]);
  });

  test('keeps the typed overloads of audioSpeech and requestJson', async () => {
    const client = createOpenRouterClient({
      apiKey: 'sk-or-1',
      fetch: async (input) =>
        input.pathname.endsWith('/credits')
          ? Response.json({ data: { total_credits: 10, total_usage: 4 } })
          : new Response(new Uint8Array([1]), {
              headers: { 'content-type': 'audio/mpeg' },
            }),
    });
    const speech: OpenRouterAudioSpeechResult = await client.audioSpeech({
      model: 'm',
      input: 'hi',
      voice: 'v',
    });
    expect(speech.delivery).toBe('stream');
    const credits = await client.requestJson({
      path: '/credits',
      schema: z.object({
        data: z.object({ total_credits: z.number(), total_usage: z.number() }),
      }),
    });
    const left: number = credits.data.data.total_credits - credits.data.data.total_usage;
    expect(left).toBe(6);
  });

  test("refuses a call without credentials to OpenRouter's own host before any request", async () => {
    let calls = 0;
    const original = globalThis.fetch;
    const globalCounting = async (): Promise<Response> => {
      calls += 1;
      return Response.json({ text: 'ok' });
    };
    globalThis.fetch = Object.assign(globalCounting, { preconnect: original.preconnect });
    try {
      for (const baseUrl of [
        undefined,
        OPENROUTER_API_BASE_URL,
        'https://OpenRouter.ai/api/v1/',
        // The fully qualified DNS name (trailing root dot) is the same host.
        'https://openrouter.ai./api/v1',
      ]) {
        const keyless = createOpenRouterClient(baseUrl === undefined ? {} : { baseUrl });
        await expect(
          keyless.audioTranscription({
            model: 'openai/whisper-large-v3',
            audio: { kind: 'base64', data: 'AA==', format: 'wav' },
          }),
        ).rejects.toThrow(/apiKey is required for openrouter\.ai/);
        await expect(
          openRouterEmbeddings({
            model: 'm',
            input: 'lamp',
            ...(baseUrl !== undefined && { baseUrl }),
          }),
        ).rejects.toThrow(/apiKey is required for openrouter\.ai/);
      }
      expect(calls).toBe(0);

      // A gateway on another host may inject credentials itself: the call goes out without a key.
      await createOpenRouterClient({
        baseUrl: 'https://gateway.example/api/v1',
      }).audioTranscription({
        model: 'openai/whisper-large-v3',
        audio: { kind: 'base64', data: 'AA==', format: 'wav' },
      });
    } finally {
      globalThis.fetch = original;
    }
    expect(calls).toBe(1);
  });
});

describe('non-chat request schemas', () => {
  test('refuse a value outside the schema before any request, naming the field', async () => {
    let calls = 0;
    const client = createOpenRouterClient({
      apiKey: 'sk-or-1',
      fetch: async () => {
        calls += 1;
        return Response.json({});
      },
    });
    const loose = (value: Record<string, unknown>): Record<string, unknown> => value;
    const cases: [RegExp, () => Promise<unknown>][] = [
      [
        /openRouterAudioTranscription: invalid request: responseFormat/,
        () =>
          Reflect.apply(client.audioTranscription, undefined, [
            loose({
              model: 'm',
              audio: { kind: 'base64', data: 'AA==', format: 'wav' },
              responseFormat: 'srt',
            }),
          ]),
      ],
      [
        /openRouterAudioTranscription: invalid request: timestampGranularities/,
        () =>
          Reflect.apply(client.audioTranscription, undefined, [
            loose({
              model: 'm',
              audio: { kind: 'base64', data: 'AA==', format: 'wav' },
              timestampGranularities: ['sentence'],
            }),
          ]),
      ],
      [
        /openRouterAudioSpeech: invalid request: outputDelivery/,
        () =>
          Reflect.apply(client.audioSpeech, undefined, [
            loose({ model: 'm', input: 'hi', outputDelivery: 'email' }),
          ]),
      ],
      [
        /openRouterGenerateImages: invalid request: responseFormat/,
        () =>
          Reflect.apply(client.generateImages, undefined, [
            loose({ model: 'm', prompt: 'lamp', responseFormat: 'png' }),
          ]),
      ],
      [
        /openRouterEmbeddings: invalid request: encodingFormat/,
        () =>
          Reflect.apply(client.embeddings, undefined, [
            loose({ model: 'm', input: 'lamp', encodingFormat: 'int8' }),
          ]),
      ],
      [
        /openRouterSubmitVideo: invalid request: generateAudio/,
        () =>
          Reflect.apply(client.submitVideo, undefined, [
            loose({ model: 'm', prompt: 'lamp', generateAudio: 'yes' }),
          ]),
      ],
      [
        /openRouterSystemOne: invalid request: questions/,
        () =>
          Reflect.apply(client.systemOne, undefined, [
            loose({ model: 'm', state: 'hello', questions: {} }),
          ]),
      ],
    ];
    for (const [refusal, call] of cases) {
      const failure = await call().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(TypeError);
      expect(String(failure)).toMatch(refusal);
    }
    expect(calls).toBe(0);
  });
});
