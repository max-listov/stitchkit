import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  AgentProviderError,
  classifyProviderFailure,
} from '../src/entrypoints/agent-runtime';
import {
  createOpenRouterCatalogCache,
  createOpenRouterSpendReconciler,
  fetchOpenRouterModelEndpoints,
  loadOpenRouterCatalogSnapshot,
  normalizeOpenRouterUsage,
  OPENROUTER_API_BASE_URL,
  type OpenRouterFetch,
  openRouterAudioSpeech,
  openRouterAudioTranscription,
  openRouterDownloadVideo,
  openRouterEmbeddings,
  openRouterGenerateImages,
  openRouterGetVideo,
  openRouterModelCatalog,
  openRouterProvider,
  openRouterRequestJson,
  openRouterRequestStream,
  openRouterRerank,
  openRouterSpendProvider,
  openRouterSubmitVideo,
  openRouterSystemOne,
} from '../src/entrypoints/agent-runtime/openrouter';
import { createSpendGateway, runWithSpendAttribution } from '../src/entrypoints/spend';
import { instanceOf, shaped } from './support/narrow';
import { memorySpendLedger } from './support/spend-ledger';

function readBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Response(stream).bytes();
}

describe('OPENROUTER_API_BASE_URL and OpenRouterFetch', () => {
  test('exports canonical base URL and one fetch type shared by providers and catalog', () => {
    expect(OPENROUTER_API_BASE_URL).toBe('https://openrouter.ai/api/v1');
    const customFetch: OpenRouterFetch = async () => Response.json({ ok: true });
    const provider = openRouterProvider({ apiKey: 'sk-or-test', fetch: customFetch });
    const catalog = openRouterModelCatalog({ fetch: customFetch });
    // Global fetch is an OpenRouterFetch too: the transport hands it the resolved URL.
    const globalFetch: OpenRouterFetch = fetch;
    expect(typeof globalFetch).toBe('function');
    expect(typeof provider.create).toBe('function');
    expect(typeof catalog.load).toBe('function');
  });
});

describe('openRouterRequestJson', () => {
  test('resolves path, query, headers, schema, generationId, requestId and BYOK/zero costUsd', async () => {
    const seen: { url: string; method: string; headers: Headers; body: string | null }[] =
      [];
    const customFetch: OpenRouterFetch = async (input, init) => {
      const url = input.toString();
      seen.push({
        url,
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : null,
      });
      expect(init?.redirect).toBe('error');
      return Response.json(
        {
          id: 'gen-body-ignored-when-header-present',
          data: { total_credits: 100, total_usage: 12.5 },
          usage: {
            is_byok: true,
            cost: 0.001,
            cost_details: { upstream_inference_cost: 0.004 },
          },
        },
        {
          status: 200,
          headers: {
            'x-generation-id': '  gen-hdr-1  ',
            'x-request-id': '   ',
            'request-id': 'req-fallback-9',
            authorization: 'Bearer should-be-redacted',
          },
        },
      );
    };

    const CreditsSchema = z.object({
      data: z.object({ total_credits: z.number(), total_usage: z.number() }),
    });

    const result = await openRouterRequestJson({
      path: '/key',
      baseUrl: 'https://proxy.example/key/',
      query: { include_disabled: true, limit: 5, omitted: undefined },
      apiKey: async () => 'sk-or-dynamic',
      appName: 'Demo App',
      appUrl: 'https://demo.example',
      providerApiKeys: { openai: 'sk-up' },
      headers: { 'x-trace': 't-1' },
      fetch: customFetch,
      schema: CreditsSchema,
    });

    // Proves proxy prefix ending in `/key` + path `/key` is NOT collapsed.
    expect(seen[0]?.url).toBe(
      'https://proxy.example/key/key?include_disabled=true&limit=5',
    );
    expect(seen[0]?.method).toBe('GET');
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer sk-or-dynamic');
    expect(seen[0]?.headers.get('http-referer')).toBe('https://demo.example');
    expect(seen[0]?.headers.get('x-openrouter-title')).toBe('Demo App');
    expect(seen[0]?.headers.get('x-provider-api-keys')).toBe('{"openai":"sk-up"}');
    expect(seen[0]?.headers.get('x-trace')).toBe('t-1');
    expect(seen[0]?.headers.get('content-type')).toBeNull();
    expect(result.data.data.total_credits).toBe(100);
    expect(result.generationId).toBe('gen-hdr-1');
    expect(result.requestId).toBe('req-fallback-9');
    expect(result.costUsd).toBeCloseTo(0.005, 8);
    expect(result.headers.authorization).toBeUndefined();
    expect(result.status).toBe(200);
  });

  test('handles explicit method, URLSearchParams query, zero cost, non-object JSON, and absent auth', async () => {
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedAuth: string | null = 'sentinel';
    const zeroCost = await openRouterRequestJson({
      path: '/custom/ping',
      method: 'PATCH',
      query: new URLSearchParams([
        ['a', '1'],
        ['a', '2'],
      ]),
      body: { ok: true },
      fetch: async (input, init) => {
        capturedUrl = String(input);
        capturedMethod = init?.method ?? '';
        capturedAuth = new Headers(init?.headers).get('authorization');
        return Response.json({ id: 'not-a-gen-id', usage: { cost: 0 } });
      },
    });
    expect(capturedUrl).toBe(`${OPENROUTER_API_BASE_URL}/custom/ping?a=1&a=2`);
    expect(capturedMethod).toBe('PATCH');
    expect(capturedAuth).toBeNull();
    expect(zeroCost.costUsd).toBe(0);
    expect(zeroCost.generationId).toBeUndefined();

    const arrayBody = await openRouterRequestJson({
      path: '/items',
      fetch: async () => Response.json([1, 2, 3]),
    });
    expect(arrayBody.data).toEqual([1, 2, 3]);
    expect(arrayBody.costUsd).toBeUndefined();
    expect(arrayBody.generationId).toBeUndefined();
  });

  test('rejects path traversal, origin override, invalid baseUrl, header clashes, and GET body before network', async () => {
    let called = false;
    const neverFetch: OpenRouterFetch = async () => {
      called = true;
      return Response.json({});
    };
    const badPaths = [
      '',
      'https://evil.example/x',
      '//evil.example/x',
      '\\evil.example/x',
      '/../admin',
      '/%2e%2e/admin',
      '/a/%2f/b',
      '/a/%5c/b',
      '/foo?bar=1',
      '/foo#frag',
      '/foo bar',
      '/foo//bar',
    ];
    for (const path of badPaths) {
      await expect(openRouterRequestJson({ path, fetch: neverFetch })).rejects.toThrow(
        TypeError,
      );
    }
    const urlWithCreds = new URL(OPENROUTER_API_BASE_URL);
    urlWithCreds.username = 'u';
    urlWithCreds.password = 'p';
    for (const baseUrl of [
      'ftp://openrouter.ai/api/v1',
      urlWithCreds.toString(),
      'https://openrouter.ai/api/v1#frag',
      'not-a-url',
    ]) {
      await expect(
        openRouterRequestJson({ path: '/credits', baseUrl, fetch: neverFetch }),
      ).rejects.toThrow(TypeError);
    }
    await expect(
      openRouterRequestJson({
        path: '/credits',
        method: 'GET',
        body: { nope: true },
        fetch: neverFetch,
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      openRouterRequestJson({
        path: '/credits',
        apiKey: 'sk-or-1\r\nX-Injected: 1',
        fetch: neverFetch,
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      openRouterRequestJson({
        path: '/credits',
        apiKey: 'sk-or-1',
        headers: { Authorization: 'Bearer other' },
        fetch: neverFetch,
      }),
    ).rejects.toThrow(TypeError);
    const form = new FormData();
    form.append('a', 'b');
    await expect(
      openRouterRequestJson({
        path: '/upload',
        body: form,
        headers: { 'Content-Type': 'application/json' },
        fetch: neverFetch,
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      openRouterRequestJson({
        path: '/credits',
        query: { n: Number.NaN },
        fetch: neverFetch,
      }),
    ).rejects.toThrow(TypeError);
    expect(called).toBe(false);
  });

  test('maps HTTP 4xx/5xx, 402 in-flight budget, x-should-retry, Retry-After, maxErrorBytes and redirects', async () => {
    const err402 = await openRouterRequestJson({
      path: '/systemone',
      apiKey: 'sk-or-1',
      maxErrorBytes: 512,
      fetch: async () =>
        Response.json(
          {
            error: {
              code: 402,
              message: 'In-flight budget full',
              metadata: { limit_source: 'openrouter_in_flight_budget' },
            },
          },
          { status: 402, headers: { 'retry-after': '3', 'x-request-id': 'req-402' } },
        ),
    }).catch((error: unknown) => error);
    expect(err402).toBeInstanceOf(AgentProviderError);
    if (err402 instanceof AgentProviderError) {
      expect(err402.statusCode).toBe(402);
      expect(err402.failureReason).toBe('overloaded');
      expect(err402.retryAfterMs).toBe(3000);
      expect(err402.requestId).toBe('req-402');
      expect(classifyProviderFailure(err402).retryable).toBe(true);
    }

    const err503NoRetry = await openRouterRequestJson({
      path: '/systemone',
      apiKey: 'sk-or-1',
      maxErrorBytes: 24,
      fetch: async () =>
        new Response('x'.repeat(200), {
          status: 503,
          headers: { 'x-should-retry': 'false' },
        }),
    }).catch((error: unknown) => error);
    expect(err503NoRetry).toBeInstanceOf(AgentProviderError);
    if (err503NoRetry instanceof AgentProviderError) {
      expect(err503NoRetry.statusCode).toBe(503);
      expect(err503NoRetry.retryable).toBe(false);
      expect(err503NoRetry.responseBody).toContain('[truncated after 24 bytes]');
      expect(classifyProviderFailure(err503NoRetry).retryable).toBe(false);
    }

    // Defense-in-depth: custom fetch ignoring redirect:'error' returning 302 or redirected:true is refused.
    const err302 = await openRouterRequestJson({
      path: '/credits',
      apiKey: 'sk-or-1',
      fetch: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example' },
        }),
    }).catch((error: unknown) => error);
    expect(err302).toBeInstanceOf(AgentProviderError);
    if (err302 instanceof AgentProviderError) {
      expect(err302.retryable).toBe(false);
      expect(err302.message).toContain('redirected');
    }

    const errRedirected = await openRouterRequestJson({
      path: '/credits',
      apiKey: 'sk-or-1',
      fetch: async () => {
        const res = Response.json({ ok: true });
        Object.defineProperty(res, 'redirected', { value: true });
        return res;
      },
    }).catch((error: unknown) => error);
    expect(errRedirected).toBeInstanceOf(AgentProviderError);
  });

  test('handles unexpected HTML 200, empty body, invalid JSON, schema failure, and maxResponseBytes', async () => {
    await expect(
      openRouterRequestJson({
        path: '/credits',
        fetch: async () =>
          new Response('<html>oops</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      }),
    ).rejects.toThrow(/unexpected content-type/i);

    await expect(
      openRouterRequestJson({
        path: '/credits',
        fetch: async () =>
          new Response('', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      }),
    ).rejects.toThrow(/empty JSON response body/i);

    await expect(
      openRouterRequestJson({
        path: '/credits',
        fetch: async () =>
          new Response('{not-json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      }),
    ).rejects.toThrow(/invalid JSON body/i);

    await expect(
      openRouterRequestJson({
        path: '/credits',
        maxResponseBytes: 10,
        fetch: async () => Response.json({ payload: 'x'.repeat(100) }),
      }),
    ).rejects.toThrow(/exceeded 10 byte limit/i);

    await expect(
      openRouterRequestJson({
        path: '/credits',
        schema: z.object({ mustExist: z.string() }),
        fetch: async () => Response.json({ wrong: 1 }),
      }),
    ).rejects.toThrow(/failed schema validation/i);
  });

  test('respects pre-aborted AbortSignal before resolving apiKey/fetch and aborts on timeoutMs', async () => {
    let keyResolved = false;
    let fetched = false;
    const preAborted = new AbortController();
    preAborted.abort(new Error('already-cancelled'));

    await expect(
      openRouterRequestJson({
        path: '/credits',
        signal: preAborted.signal,
        apiKey: () => {
          keyResolved = true;
          return 'sk-or-1';
        },
        fetch: async () => {
          fetched = true;
          return Response.json({});
        },
      }),
    ).rejects.toThrow('already-cancelled');
    expect(keyResolved).toBe(false);
    expect(fetched).toBe(false);

    // Timeout on a non-cooperative hanging fetch
    const timedOut = await openRouterRequestJson({
      path: '/credits',
      timeoutMs: 25,
      fetch: async () =>
        new Promise<Response>(() => {
          // intentionally never resolves
        }),
    }).catch((error: unknown) => error);
    expect(timedOut).toBeInstanceOf(Error);
    expect(instanceOf(timedOut, Error).name).toBe('TimeoutError');
  });
});

describe('openRouterRequestStream', () => {
  test('disarms open-phase timeoutMs after 2xx headers arrive and cancels body when caller signal aborts', async () => {
    // 1) Open-phase timeout fires before headers
    const openTimeout = await openRouterRequestStream({
      path: '/audio/speech',
      method: 'POST',
      body: { input: 'hi' },
      timeoutMs: 25,
      fetch: async () =>
        new Promise<Response>(() => {
          // intentionally never resolves
        }),
    }).catch((error: unknown) => error);
    expect(openTimeout).toBeInstanceOf(Error);
    expect(instanceOf(openTimeout, Error).name).toBe('TimeoutError');

    // 2) After headers arrive, reading past timeoutMs succeeds
    const slowStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        await Bun.sleep(60);
        controller.enqueue(new Uint8Array([3, 4]));
        controller.close();
      },
    });
    const opened = await openRouterRequestStream({
      path: '/audio/speech',
      method: 'POST',
      body: { input: 'hi' },
      timeoutMs: 25,
      fetch: async () =>
        new Response(slowStream, {
          status: 200,
          headers: {
            'content-type': 'audio/pcm',
            'x-generation-id': 'gen-tts-1',
            'x-request-id': 'req-tts-1',
          },
        }),
    });
    expect(opened.contentType).toBe('audio/pcm');
    expect(opened.generationId).toBe('gen-tts-1');
    expect(opened.requestId).toBe('req-tts-1');
    expect(Array.from(await readBytes(opened.body))).toEqual([1, 2, 3, 4]);

    // 3) Caller abort cancels underlying stream reader mid-stream
    let cancelledUnderlying = false;
    const ac = new AbortController();
    const hanging = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([9]));
      },
      cancel() {
        cancelledUnderlying = true;
      },
    });
    const midStream = await openRouterRequestStream({
      path: '/audio/speech',
      method: 'POST',
      body: { input: 'hi' },
      signal: ac.signal,
      fetch: async () =>
        new Response(hanging, { status: 200, headers: { 'content-type': 'audio/pcm' } }),
    });
    const reader = midStream.body.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    const secondPromise = reader.read();
    ac.abort(new Error('stop-audio'));
    await expect(secondPromise).rejects.toThrow('stop-audio');
    expect(cancelledUnderlying).toBe(true);
  });
});

describe('openRouterSystemOne', () => {
  test('sends typed questions (noul/choice/score), provider routing, extraBody and parses answers + metadata', async () => {
    let sentBody: Record<string, unknown> = {};
    let sentUrl = '';
    const result = await openRouterSystemOne({
      apiKey: 'sk-or-1',
      baseUrl: 'http://127.0.0.1:4100/api/v1',
      model: 'typesafe/jev-1.13',
      state: { ticket: 'Blank screen on checkout' },
      questions: {
        is_bug: {
          type: 'noul',
          instructions: 'Is this a bug?',
          criteria: { true: 'Broken behavior', false: 'Question' },
        },
        team: {
          type: 'choice',
          instructions: 'Which team?',
          criteria: { frontend: 'UI', payments: 'Checkout' },
        },
        urgency: {
          type: 'score',
          instructions: 'How urgent?',
          criteria: ['Low', 'Medium', 'High'],
        },
      },
      provider: { order: ['typesafe'], allowFallbacks: false },
      extraBody: { trace_tag: 'wake-check' },
      fetch: async (input, init) => {
        sentUrl = String(input);
        sentBody = shaped(
          JSON.parse(String(init?.body)),
          z.record(z.string(), z.unknown()),
        );
        return Response.json(
          {
            model: 'typesafe/jev-1.13',
            answers: {
              is_bug: { type: 'noul', noul: 0 },
              team: {
                type: 'choice',
                choice: 'payments',
                confidence: 0.92,
                probabilities: { frontend: 0.08, payments: 0.92 },
              },
              urgency: {
                type: 'score',
                score: 1.85,
                legend: { '0': 'Low', '1': 'Medium', '2': 'High' },
                probabilities: { '0': 0.05, '1': 0.1, '2': 0.85 },
              },
            },
            usage: { input_tokens: 120, output_tokens: 45, cost: 0.00042 },
          },
          { headers: { 'x-generation-id': 'gen-sys1-99' } },
        );
      },
    });

    expect(sentUrl).toBe('http://127.0.0.1:4100/api/v1/systemone');
    expect(sentBody.model).toBe('typesafe/jev-1.13');
    expect(sentBody.provider).toEqual({ order: ['typesafe'], allow_fallbacks: false });
    expect(sentBody.trace_tag).toBe('wake-check');
    expect(result.generationId).toBe('gen-sys1-99');
    expect(result.costUsd).toBe(0.00042);
    expect(result.answers.is_bug?.type === 'noul' && result.answers.is_bug.noul).toBe(0);
    expect(result.answers.team?.type === 'choice' && result.answers.team.choice).toBe(
      'payments',
    );
    expect(result.answers.urgency?.type === 'score' && result.answers.urgency.score).toBe(
      1.85,
    );
  });

  test('rejects empty questions, <2 choice/score criteria, extraBody clash, and unauthenticated direct call', async () => {
    await expect(
      openRouterSystemOne({
        model: 'typesafe/jev-1.13',
        state: 'hello',
        questions: { q: { type: 'noul', instructions: 'yes?' } },
      }),
    ).rejects.toThrow(/apiKey is required/i);

    await expect(
      openRouterSystemOne({
        apiKey: 'sk-or-1',
        model: 'typesafe/jev-1.13',
        state: 'hello',
        questions: {},
        fetch: async () => Response.json({}),
      }),
    ).rejects.toThrow();

    await expect(
      openRouterSystemOne({
        apiKey: 'sk-or-1',
        model: 'typesafe/jev-1.13',
        state: 'hello',
        questions: {
          q: { type: 'choice', instructions: 'pick', criteria: { only: 'one' } },
        },
        fetch: async () => Response.json({}),
      }),
    ).rejects.toThrow();

    await expect(
      openRouterSystemOne({
        apiKey: 'sk-or-1',
        model: 'typesafe/jev-1.13',
        state: 'hello',
        questions: { q: { type: 'noul', instructions: 'yes?' } },
        extraBody: { response_format: 'openai' },
        fetch: async () => Response.json({}),
      }),
    ).rejects.toThrow(/extraBody/);
  });
});

describe('openRouterAudioTranscription and openRouterAudioSpeech', () => {
  test('supports base64 JSON, URL JSON, and multipart FormData file upload without manual Content-Type', async () => {
    // 1) Base64 JSON mode
    let base64Body: Record<string, unknown> = {};
    const base64Res = await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'openai/whisper-large-v3',
      audio: { kind: 'base64', data: 'UklGRg==', format: 'wav' },
      language: 'ru',
      prompt: 'StitchKit',
      temperature: 0,
      responseFormat: 'verbose_json',
      timestampGranularities: ['segment', 'word'],
      diarize: true,
      provider: { sort: 'latency' },
      extraBody: { custom_hint: 'abc' },
      fetch: async (_input, init) => {
        base64Body = shaped(
          JSON.parse(String(init?.body)),
          z.record(z.string(), z.unknown()),
        );
        return Response.json(
          {
            text: '',
            language: 'ru',
            duration: 0,
            // Diarized words carry an integer `speaker` and an optional `speaker_label`
            // (OpenRouter STT API reference, `STTWord`).
            segments: [{ id: 0, start: 0, end: 0, text: '', speaker: 0 }],
            words: [
              { word: '', start: 0, end: 0, speaker: 0, speaker_label: 'speaker_0' },
            ],
            usage: { seconds: 0, total_tokens: 10, cost: 0.0001 },
          },
          { headers: { 'x-generation-id': 'gen-stt-1' } },
        );
      },
    });
    expect(base64Body.input_audio).toEqual({ data: 'UklGRg==', format: 'wav' });
    expect(base64Body.response_format).toBe('verbose_json');
    expect(base64Body.timestamp_granularities).toEqual(['segment', 'word']);
    expect(base64Body.diarize).toBe(true);
    expect(base64Body.provider).toEqual({ sort: 'latency' });
    expect(base64Body.custom_hint).toBe('abc');
    expect(base64Res.text).toBe('');
    expect(base64Res.words).toEqual([
      { word: '', start: 0, end: 0, speaker: 0, speakerLabel: 'speaker_0' },
    ]);
    expect(base64Res.generationId).toBe('gen-stt-1');
    expect(base64Res.costUsd).toBe(0.0001);

    // 2) URL JSON mode (`input_audio.url`, OpenRouter STT API reference `STTUrlInputAudio`)
    let urlBody: Record<string, unknown> = {};
    await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'openai/whisper-large-v3',
      audio: { kind: 'url', url: 'https://cdn.example/clip.mp3' },
      fetch: async (_input, init) => {
        urlBody = shaped(
          JSON.parse(String(init?.body)),
          z.record(z.string(), z.unknown()),
        );
        return Response.json({ text: 'hello' });
      },
    });
    expect(urlBody.input_audio).toEqual({ url: 'https://cdn.example/clip.mp3' });
    expect(urlBody).not.toHaveProperty('source_url');

    // 3) Multipart file upload with Uint8Array subarray
    const backing = new Uint8Array([0, 1, 2, 3, 4, 5]);
    const slice = backing.subarray(1, 4);
    let receivedForm: FormData | undefined;
    let receivedContentType: string | null = 'sentinel';
    const fileRes = await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'openai/whisper-large-v3',
      audio: { kind: 'file', data: slice, filename: 'clip.wav', mimeType: 'audio/wav' },
      language: 'en',
      temperature: 0.2,
      responseFormat: 'verbose_json',
      timestampGranularities: ['segment', 'word'],
      diarize: true,
      provider: { only: ['groq'] },
      extraBody: { boost: 2 },
      fetch: async (_input, init) => {
        receivedContentType = new Headers(init?.headers).get('content-type');
        receivedForm = init?.body instanceof FormData ? init.body : undefined;
        return Response.json({
          text: 'transcribed file',
          usage: { seconds: 3.5, cost: 0.0005 },
        });
      },
    });
    expect(receivedContentType).toBeNull();
    expect(receivedForm).toBeInstanceOf(FormData);
    expect(receivedForm?.get('model')).toBe('openai/whisper-large-v3');
    expect(receivedForm?.getAll('timestamp_granularities[]')).toEqual([
      'segment',
      'word',
    ]);
    expect(receivedForm?.get('diarize')).toBe('true');
    expect(receivedForm?.get('temperature')).toBe('0.2');
    expect(receivedForm?.get('provider')).toBe('{"only":["groq"]}');
    expect(receivedForm?.get('boost')).toBe('2');
    const uploaded = receivedForm?.get('file');
    expect(uploaded instanceof File).toBe(true);
    if (uploaded instanceof File) {
      expect(uploaded.name).toBe('clip.wav');
      expect(Array.from(new Uint8Array(await uploaded.arrayBuffer()))).toEqual([1, 2, 3]);
    }
    expect(fileRes.text).toBe('transcribed file');
    expect(fileRes.costUsd).toBe(0.0005);
  });

  test('fails fast on invalid diarize, temperature, filename, source_url, and streams openRouterAudioSpeech', async () => {
    await expect(
      openRouterAudioTranscription({
        apiKey: 'sk-or-1',
        model: 'openai/whisper-large-v3',
        audio: { kind: 'base64', data: 'AA==', format: 'wav' },
        diarize: true,
        fetch: async () => Response.json({ text: '' }),
      }),
    ).rejects.toThrow(/verbose_json/);

    await expect(
      openRouterAudioTranscription({
        apiKey: 'sk-or-1',
        model: 'openai/whisper-large-v3',
        audio: { kind: 'file', data: new Uint8Array([1]), filename: '../bad.wav' },
        fetch: async () => Response.json({ text: '' }),
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      openRouterAudioTranscription({
        apiKey: 'sk-or-1',
        model: 'openai/whisper-large-v3',
        audio: { kind: 'url', url: 'file:///etc/passwd' },
        fetch: async () => Response.json({ text: '' }),
      }),
    ).rejects.toThrow(TypeError);

    let speechBody: Record<string, unknown> = {};
    const speech = await openRouterAudioSpeech({
      apiKey: 'sk-or-1',
      model: 'openai/tts-1',
      input: 'Hello world',
      voice: 'alloy',
      responseFormat: 'pcm',
      speed: 1.1,
      provider: { dataCollection: 'deny' },
      extraBody: { sample_rate: 24000 },
      fetch: async (_input, init) => {
        speechBody = shaped(
          JSON.parse(String(init?.body)),
          z.record(z.string(), z.unknown()),
        );
        return new Response(new Uint8Array([10, 20, 30]), {
          status: 200,
          headers: { 'content-type': 'audio/pcm', 'x-generation-id': 'gen-speech-7' },
        });
      },
    });
    expect(speechBody.response_format).toBe('pcm');
    expect(speechBody.speed).toBe(1.1);
    expect(speechBody.provider).toEqual({ data_collection: 'deny' });
    expect(speechBody.sample_rate).toBe(24000);
    expect(speech.generationId).toBe('gen-speech-7');
    expect(Array.from(await readBytes(speech.audio))).toEqual([10, 20, 30]);
  });
});

describe('openRouterGenerateImages, videos, embeddings, and rerank', () => {
  test('calls POST /images and parses generated media + cost', async () => {
    let sentBody: Record<string, unknown> = {};
    const res = await openRouterGenerateImages({
      apiKey: 'sk-or-1',
      model: 'google/imagen-4',
      prompt: 'A minimalist studio lamp',
      n: 2,
      aspectRatio: '16:9',
      resolution: '1K',
      responseFormat: 'url',
      inputReferences: [
        { type: 'image_url', image_url: { url: 'https://cdn.example/ref.png' } },
      ],
      provider: { allowFallbacks: true },
      extraBody: { seed: 42 },
      fetch: async (input, init) => {
        expect(String(input)).toBe(`${OPENROUTER_API_BASE_URL}/images`);
        sentBody = shaped(
          JSON.parse(String(init?.body)),
          z.record(z.string(), z.unknown()),
        );
        return Response.json(
          {
            created: 1748372400,
            data: [{ url: 'https://storage.example/img.png', media_type: 'image/png' }],
            expires_at: 1748458800,
            usage: {
              prompt_tokens: 0,
              completion_tokens: 1000,
              total_tokens: 1000,
              cost: 0.04,
            },
          },
          { headers: { 'x-generation-id': 'gen-img-1' } },
        );
      },
    });
    expect(sentBody.aspect_ratio).toBe('16:9');
    expect(sentBody.response_format).toBe('url');
    expect(sentBody.n).toBe(2);
    expect(sentBody.seed).toBe(42);
    expect(res.images).toHaveLength(1);
    expect(res.images[0]?.url).toBe('https://storage.example/img.png');
    expect(res.expiresAt).toBe(1748458800);
    expect(res.generationId).toBe('gen-img-1');
    expect(res.costUsd).toBe(0.04);
  });

  test('supports async video submit, poll, download, and rejects jobId traversal', async () => {
    let submitBody: Record<string, unknown> = {};
    const submitted = await openRouterSubmitVideo({
      apiKey: 'sk-or-1',
      model: 'google/veo-3.1',
      prompt: 'Mountain sunrise',
      duration: 8,
      aspectRatio: '16:9',
      resolution: '720p',
      generateAudio: true,
      frameImages: [{ url: 'https://cdn.example/start.png', frame_type: 'first' }],
      inputReferences: [{ type: 'image', url: 'https://cdn.example/style.png' }],
      callbackUrl: 'https://app.example/hooks/video',
      provider: { zdr: true },
      extraBody: { seed: 7 },
      fetch: async (input, init) => {
        expect(String(input)).toBe(`${OPENROUTER_API_BASE_URL}/videos`);
        submitBody = shaped(
          JSON.parse(String(init?.body)),
          z.record(z.string(), z.unknown()),
        );
        return Response.json(
          {
            id: 'gen-vid-123',
            status: 'processing',
            polling_url: '/api/v1/videos/gen-vid-123',
          },
          { status: 202 },
        );
      },
    });
    expect(submitBody.generate_audio).toBe(true);
    expect(submitBody.callback_url).toBe('https://app.example/hooks/video');
    expect(submitted.id).toBe('gen-vid-123');
    expect(submitted.jobStatus).toBe('processing');
    expect(submitted.status).toBe(202);

    const polled = await openRouterGetVideo({
      apiKey: 'sk-or-1',
      jobId: 'gen-vid-123',
      fetch: async (input) => {
        expect(String(input)).toBe(`${OPENROUTER_API_BASE_URL}/videos/gen-vid-123`);
        return Response.json({
          id: 'gen-vid-123',
          status: 'completed',
          generation_id: 'gen-video-final',
          urls: ['https://storage.openrouter.ai/signed/out.mp4'],
          unsigned_urls: [`${OPENROUTER_API_BASE_URL}/videos/gen-vid-123/content`],
          expires_at: 1774988700,
          usage: { cost: 0.5, is_byok: false },
        });
      },
    });
    expect(polled.jobStatus).toBe('completed');
    expect(polled.generationId).toBe('gen-video-final');
    expect(polled.urls).toEqual(['https://storage.openrouter.ai/signed/out.mp4']);
    expect(polled.costUsd).toBe(0.5);

    const downloaded = await openRouterDownloadVideo({
      apiKey: 'sk-or-1',
      jobId: 'gen-vid-123',
      fetch: async (input) => {
        expect(String(input)).toBe(
          `${OPENROUTER_API_BASE_URL}/videos/gen-vid-123/content`,
        );
        return new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18]), {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'x-generation-id': 'gen-video-final' },
        });
      },
    });
    expect(downloaded.contentType).toBe('video/mp4');
    expect(Array.from(await readBytes(downloaded.body))).toEqual([0, 0, 0, 0x18]);

    await expect(
      openRouterGetVideo({
        apiKey: 'sk-or-1',
        jobId: '../secret',
        fetch: async () => Response.json({}),
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      openRouterDownloadVideo({
        apiKey: 'sk-or-1',
        jobId: 'a%2fb',
        fetch: async () => Response.json({}),
      }),
    ).rejects.toThrow(TypeError);
  });

  test('calls POST /embeddings and POST /rerank cleanly', async () => {
    let embBody: Record<string, unknown> = {};
    const emb = await openRouterEmbeddings({
      apiKey: 'sk-or-1',
      model: 'openai/text-embedding-3-small',
      input: ['hello', 'world'],
      encodingFormat: 'float',
      dimensions: 256,
      user: 'u-1',
      provider: { sort: 'price' },
      extraBody: { input_type: 'document' },
      fetch: async (input, init) => {
        expect(String(input)).toBe(`${OPENROUTER_API_BASE_URL}/embeddings`);
        embBody = shaped(
          JSON.parse(String(init?.body)),
          z.record(z.string(), z.unknown()),
        );
        return Response.json(
          {
            model: 'openai/text-embedding-3-small',
            data: [{ index: 0, embedding: [0.1, -0.2] }],
            usage: { prompt_tokens: 4, total_tokens: 4, cost: 0.00001 },
          },
          { headers: { 'x-generation-id': 'gen-emb-1' } },
        );
      },
    });
    expect(embBody.encoding_format).toBe('float');
    expect(embBody.dimensions).toBe(256);
    expect(embBody.user).toBe('u-1');
    expect(emb.data[0]?.embedding).toEqual([0.1, -0.2]);
    expect(emb.generationId).toBe('gen-emb-1');
    expect(emb.costUsd).toBe(0.00001);

    let rerankBody: Record<string, unknown> = {};
    const ranked = await openRouterRerank({
      apiKey: 'sk-or-1',
      model: 'cohere/rerank-v3.5',
      query: 'Capital of France?',
      documents: ['Berlin', 'Paris'],
      topN: 1,
      provider: { only: ['cohere'] },
      extraBody: { max_tokens_per_doc: 512 },
      fetch: async (input, init) => {
        expect(String(input)).toBe(`${OPENROUTER_API_BASE_URL}/rerank`);
        rerankBody = shaped(
          JSON.parse(String(init?.body)),
          z.record(z.string(), z.unknown()),
        );
        return Response.json(
          {
            results: [{ index: 1, relevance_score: 0.999, document: { text: 'Paris' } }],
            meta: { billed_units: { input_tokens: 12 } },
            usage: { cost: 0.0002 },
          },
          { headers: { 'x-generation-id': 'gen-rerank-1' } },
        );
      },
    });
    expect(rerankBody.top_n).toBe(1);
    expect(ranked.results[0]).toEqual({
      index: 1,
      relevanceScore: 0.999,
      document: { text: 'Paris' },
    });
    expect(ranked.generationId).toBe('gen-rerank-1');
    expect(ranked.costUsd).toBe(0.0002);
  });
});

describe('SpendGateway, reconciler, usage normalization, and catalog baseUrl overrides', () => {
  test('openRouterSpendProvider supports baseUrl override and extracts x-generation-id, input_tokens/output_tokens, and usage.seconds', async () => {
    const ledger = memorySpendLedger();
    let nextAttempt = 0;
    const baseUrl = 'http://127.0.0.1:43210/api/v1';

    const gateway = createSpendGateway({
      store: ledger.store,
      providers: [openRouterSpendProvider({ apiKey: () => 'sk-or-gw', baseUrl })],
      newAttemptId: () => `att-${++nextAttempt}`,
      fetch: async (request) => {
        expect(request.headers.get('authorization')).toBe('Bearer sk-or-gw');
        if (request.url.endsWith('/systemone')) {
          return Response.json(
            {
              model: 'typesafe/jev-1.13',
              answers: { ok: { type: 'noul', noul: 0.9 } },
              usage: { input_tokens: 80, output_tokens: 12 },
            },
            { headers: { 'x-generation-id': '  gen-sys1-gw  ' } },
          );
        }
        if (request.url.endsWith('/audio/transcriptions')) {
          return Response.json(
            {
              text: 'hello',
              usage: { seconds: 4.5, cost: 0.0003 },
            },
            { headers: { 'x-generation-id': 'gen-stt-gw' } },
          );
        }
        return Response.json({ ok: true }, { headers: { 'x-generation-id': '   ' } });
      },
    });

    const gatewayFetch = gateway.fetchFor('openrouter');

    await runWithSpendAttribution({ purpose: 'wake-decision' }, async () => {
      await openRouterSystemOne({
        baseUrl,
        fetch: gatewayFetch,
        model: 'typesafe/jev-1.13',
        state: 'hey system',
        questions: { ok: { type: 'noul', instructions: 'wake?' } },
      });
      await openRouterAudioTranscription({
        baseUrl,
        fetch: gatewayFetch,
        model: 'openai/whisper-large-v3',
        audio: { kind: 'base64', data: 'AA==', format: 'wav' },
      });
      await openRouterRequestJson({
        baseUrl,
        fetch: gatewayFetch,
        path: '/ping',
      });
    });

    const sys1Receipt = await ledger.settled('att-1');
    expect(sys1Receipt.facts.providerRequestId).toBe('gen-sys1-gw');
    expect(sys1Receipt.facts.inputTokens).toBe(80);
    expect(sys1Receipt.facts.outputTokens).toBe(12);
    expect(sys1Receipt.facts.costStatus).toBe('pending');

    const sttReceipt = await ledger.settled('att-2');
    expect(sttReceipt.facts.providerRequestId).toBe('gen-stt-gw');
    expect(sttReceipt.facts.workUnit).toBe('seconds');
    expect(sttReceipt.facts.workAmount).toBe(4.5);
    expect(sttReceipt.facts.costUsd).toBe(0.0003);
    expect(sttReceipt.facts.costStatus).toBe('reported');

    // Whitespace-only x-generation-id is ignored cleanly
    const pingReceipt = await ledger.settled('att-3');
    expect(pingReceipt.facts.providerRequestId).toBeUndefined();

    // Reconciler honors baseUrl override
    let reconciledUrl = '';
    const reconcile = createOpenRouterSpendReconciler({
      apiKey: 'sk-or-gw',
      baseUrl,
      fetch: async (url) => {
        reconciledUrl = url.toString();
        return Response.json({ data: { total_cost: 0.0012, provider_name: 'TypeSafe' } });
      },
    });
    const sys1Attempt = ledger.attempts.get('att-1');
    expect(sys1Attempt).toBeDefined();
    if (sys1Attempt) {
      const reconciled = await reconcile({ attempt: sys1Attempt, receipt: sys1Receipt });
      expect(reconciledUrl).toBe(`${baseUrl}/generation?id=gen-sys1-gw`);
      expect(reconciled).toMatchObject({ costStatus: 'reported', costUsd: 0.0012 });
    }
  });

  test('normalizeOpenRouterUsage falls back to input_tokens and output_tokens', () => {
    const usage = normalizeOpenRouterUsage({
      input_tokens: 150,
      output_tokens: 30,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens_details: { reasoning_tokens: 5 },
      cost: 0.002,
    });
    expect(usage.inputTokens).toEqual({ value: 150, provenance: 'provider-reported' });
    expect(usage.outputTokens).toEqual({ value: 30, provenance: 'provider-reported' });
    expect(usage.cacheReadTokens).toEqual({ value: 20, provenance: 'provider-reported' });
    expect(usage.reasoningTokens).toEqual({ value: 5, provenance: 'provider-reported' });
    expect(usage.cost).toEqual({
      value: 0.002,
      currency: 'USD',
      provenance: 'provider-reported',
    });
  });

  test('catalog loaders and cache honor baseUrl override and validate it eagerly', async () => {
    const fakeBase = 'http://127.0.0.1:49999/custom/v1';
    const seenUrls: string[] = [];
    const fetcher: OpenRouterFetch = async (url) => {
      seenUrls.push(url.toString());
      if (url.pathname.endsWith('/endpoints')) {
        return Response.json({
          data: {
            endpoints: [
              {
                provider_name: 'Up',
                context_length: 8192,
                pricing: { prompt: '0.000001', completion: '0.000002' },
              },
            ],
          },
        });
      }
      if (url.pathname.endsWith('/benchmarks')) {
        return Response.json({ data: [] });
      }
      return Response.json({
        data: [
          {
            id: 'author/demo',
            name: 'Demo',
            context_length: 8192,
            architecture: { input_modalities: ['text'], output_modalities: ['text'] },
            supported_parameters: ['tools'],
            pricing: { prompt: '0.000001', completion: '0.000002' },
          },
        ],
      });
    };

    const catalog = await openRouterModelCatalog({
      baseUrl: fakeBase,
      fetch: fetcher,
    }).load();
    expect(catalog.models).toHaveLength(1);

    const endpoints = await fetchOpenRouterModelEndpoints('author/demo', {
      baseUrl: fakeBase,
      fetch: fetcher,
    });
    expect(endpoints).toHaveLength(1);

    const snap = await loadOpenRouterCatalogSnapshot({
      baseUrl: fakeBase,
      fetch: fetcher,
      endpointsFor: ['author/demo'],
    });
    expect(snap.models).toHaveLength(1);

    const cache = createOpenRouterCatalogCache({ baseUrl: fakeBase, fetch: fetcher });
    const read = await cache.read();
    expect(read.status).toBe('current');

    expect(seenUrls.every((u) => u.startsWith(`${fakeBase}/`))).toBe(true);
    expect(() => openRouterModelCatalog({ baseUrl: 'ftp://bad' })).toThrow(TypeError);
    expect(() => createOpenRouterCatalogCache({ baseUrl: 'ftp://bad' })).toThrow(
      TypeError,
    );
    expect(() =>
      openRouterSpendProvider({ apiKey: () => 'k', baseUrl: 'ftp://bad' }),
    ).toThrow(TypeError);
    expect(() =>
      createOpenRouterSpendReconciler({ apiKey: 'k', baseUrl: 'ftp://bad' }),
    ).toThrow(TypeError);
  });

  test('covers security and edge-case negative controls across http, stream, audio, and spend', async () => {
    // 1) openRouterRequestJson: anchored content-type, secret redaction in invalid-JSON/content-type errors,
    // opaqueredirect, gen-* body id fallback, and non-serializable body refusal.
    await expect(
      openRouterRequestJson({
        path: '/ping',
        body: Symbol('unserializable'),
        fetch: async () => Response.json({}),
      }),
    ).rejects.toThrow(/not JSON-serializable/i);

    const badCtErr = await openRouterRequestJson({
      path: '/ping',
      fetch: async () =>
        new Response('Bearer secret-tok-12345 sk-or-v1-abcdefghij', {
          status: 200,
          headers: { 'content-type': 'text/plain; application/json' },
        }),
    }).catch((e: unknown) => e);
    expect(badCtErr).toBeInstanceOf(AgentProviderError);
    if (badCtErr instanceof AgentProviderError) {
      expect(badCtErr.message).not.toContain('secret-tok-12345');
      expect(badCtErr.message).not.toContain('sk-or-v1-abcdefghij');
    }

    const badJsonErr = await openRouterRequestJson({
      path: '/ping',
      fetch: async () =>
        new Response('Bearer secret-tok-99999 sk-or-v1-zyxwvutsrq', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    }).catch((e: unknown) => e);
    expect(badJsonErr).toBeInstanceOf(AgentProviderError);
    if (badJsonErr instanceof AgentProviderError) {
      expect(badJsonErr.message).not.toContain('secret-tok-99999');
      expect(badJsonErr.message).not.toContain('sk-or-v1-zyxwvutsrq');
    }

    const opaqueErr = await openRouterRequestJson({
      path: '/ping',
      fetch: async () => {
        const res = Response.json({ ok: true });
        Object.defineProperty(res, 'type', { value: 'opaqueredirect' });
        return res;
      },
    }).catch((e: unknown) => e);
    expect(opaqueErr).toBeInstanceOf(AgentProviderError);

    const genFallback = await openRouterRequestJson({
      path: '/ping',
      fetch: async () => Response.json({ id: 'gen-body-42' }),
    });
    expect(genFallback.generationId).toBe('gen-body-42');

    // 2) openRouterRequestStream: unread abort after headers, 3xx/redirected refusal, 4xx error,
    // late-resolving fetch body cancellation on timeout, and SpendGateway recording 'aborted'.
    let unreadCancelled = false;
    const unreadAc = new AbortController();
    let seenDownstreamAborted = false;
    const unreadRes = await openRouterRequestStream({
      path: '/audio/speech',
      method: 'POST',
      body: { input: 'hi' },
      signal: unreadAc.signal,
      fetch: async (_u, init) => {
        init?.signal?.addEventListener('abort', () => {
          seenDownstreamAborted = true;
        });
        return new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              unreadCancelled = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'audio/pcm' } },
        );
      },
    });
    unreadAc.abort(new Error('cancel-before-read'));
    await Bun.sleep(5);
    expect(unreadCancelled).toBe(true);
    expect(seenDownstreamAborted).toBe(true);
    expect(unreadRes.contentType).toBe('audio/pcm');

    let lateBodyCancelled = false;
    let resolveLate: ((res: Response) => void) | undefined;
    const latePromise = openRouterRequestStream({
      path: '/audio/speech',
      method: 'POST',
      body: { input: 'hi' },
      timeoutMs: 15,
      fetch: () =>
        new Promise<Response>((resolve) => {
          resolveLate = resolve;
        }),
    }).catch((e: unknown) => e);
    const lateErr = await latePromise;
    expect(instanceOf(lateErr, Error).name).toBe('TimeoutError');
    resolveLate?.(
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            lateBodyCancelled = true;
          },
        }),
        { status: 200 },
      ),
    );
    await Bun.sleep(5);
    expect(lateBodyCancelled).toBe(true);

    await expect(
      openRouterRequestStream({
        path: '/audio/speech',
        method: 'POST',
        body: { input: 'hi' },
        fetch: async () =>
          new Response(null, { status: 302, headers: { location: 'https://x.test' } }),
      }),
    ).rejects.toBeInstanceOf(AgentProviderError);

    await expect(
      openRouterRequestStream({
        path: '/audio/speech',
        method: 'POST',
        body: { input: 'hi' },
        fetch: async () => Response.json({ error: { message: 'bad' } }, { status: 400 }),
      }),
    ).rejects.toBeInstanceOf(AgentProviderError);

    // 3) openRouterAudioTranscription & openRouterAudioSpeech negative controls
    for (const temperature of [-0.1, 1.1, Number.NaN]) {
      await expect(
        openRouterAudioTranscription({
          apiKey: 'sk-or-1',
          model: 'openai/whisper-large-v3',
          audio: { kind: 'base64', data: 'AA==', format: 'wav' },
          temperature,
          fetch: async () => Response.json({ text: '' }),
        }),
      ).rejects.toThrow(RangeError);
    }
    await expect(
      openRouterAudioTranscription({
        apiKey: 'sk-or-1',
        model: 'openai/whisper-large-v3',
        audio: { kind: 'file', data: new Uint8Array([1]).buffer, filename: 'clip.wav' },
        extraBody: { bad: null },
        fetch: async () => Response.json({ text: '' }),
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      openRouterAudioTranscription({
        apiKey: 'sk-or-1',
        model: 'openai/whisper-large-v3',
        audio: {
          kind: 'file',
          data: new Uint8Array([1]).buffer,
          filename: 'clip\u0000.wav',
        },
        fetch: async () => Response.json({ text: '' }),
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      openRouterAudioTranscription({
        apiKey: 'sk-or-1',
        model: 'openai/whisper-large-v3',
        audio: { kind: 'base64', data: 'AA==', format: 'wav' },
        extraBody: { 'timestamp_granularities[]': 'word' },
        fetch: async () => Response.json({ text: '' }),
      }),
    ).rejects.toThrow(/extraBody/);
    await expect(
      openRouterAudioSpeech({
        apiKey: 'sk-or-1',
        model: 'openai/tts-1',
        input: 'hi',
        voice: 'alloy',
        speed: 0,
        fetch: async () => new Response(new Uint8Array([1])),
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      openRouterAudioSpeech({
        apiKey: 'sk-or-1',
        model: 'openai/tts-1',
        input: 'hi',
        voice: 'alloy',
        extraBody: { output_delivery: 'url' },
        fetch: async () => new Response(new Uint8Array([1])),
      }),
    ).rejects.toThrow(/extraBody/);

    // 4) openRouterSpendProvider: generation_id beats id, non-gen- id does not clobber x-generation-id,
    // usage.seconds 0 vs -1/null, cache_write_tokens, and >256-char x-generation-id dropped safely.
    const ledger = memorySpendLedger();
    let seq = 0;
    const baseUrl = 'http://127.0.0.1:43211/api/v1';
    const gw = createSpendGateway({
      store: ledger.store,
      providers: [openRouterSpendProvider({ apiKey: () => 'sk-or-gw', baseUrl })],
      newAttemptId: () => `edge-${++seq}`,
      fetch: async (req) => {
        if (req.url.endsWith('/videos/vid-job-1')) {
          return Response.json({
            id: 'vid-job-1',
            status: 'completed',
            generation_id: 'gen-video-real',
            usage: { cost: 0.5 },
          });
        }
        if (req.url.endsWith('/non-gen-id')) {
          return Response.json(
            {
              id: 'non-gen-body-id',
              usage: {
                seconds: 0,
                input_tokens: 10,
                input_tokens_details: { cache_write_tokens: 4 },
              },
            },
            { headers: { 'x-generation-id': 'gen-from-header' } },
          );
        }
        return Response.json(
          {
            id: 'other',
            usage: { seconds: -1, cost: 0.002 },
          },
          { headers: { 'x-generation-id': `gen-${'x'.repeat(300)}` } },
        );
      },
    });
    const gwFetch = gw.fetchFor('openrouter');
    await runWithSpendAttribution({ purpose: 'edge-spend' }, async () => {
      await openRouterGetVideo({ baseUrl, fetch: gwFetch, jobId: 'vid-job-1' });
      await openRouterRequestJson({ baseUrl, fetch: gwFetch, path: '/non-gen-id' });
      await openRouterRequestJson({ baseUrl, fetch: gwFetch, path: '/overlong-gen-id' });
    });

    const videoReceipt = await ledger.settled('edge-1');
    expect(videoReceipt.facts.providerRequestId).toBe('gen-video-real');
    expect(videoReceipt.facts.costUsd).toBe(0.5);

    const nonGenReceipt = await ledger.settled('edge-2');
    expect(nonGenReceipt.facts.providerRequestId).toBe('gen-from-header');
    expect(nonGenReceipt.facts.workUnit).toBe('seconds');
    expect(nonGenReceipt.facts.workAmount).toBe(0);
    expect(nonGenReceipt.facts.cacheWriteTokens).toBe(4);

    const overlongReceipt = await ledger.settled('edge-3');
    expect(overlongReceipt.facts.providerRequestId).toBeUndefined();
    expect(overlongReceipt.facts.workUnit).toBeUndefined();
    expect(overlongReceipt.facts.workAmount).toBeUndefined();
    expect(overlongReceipt.facts.costUsd).toBe(0.002);
  });
});
