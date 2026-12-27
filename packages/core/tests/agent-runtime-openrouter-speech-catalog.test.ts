import { describe, expect, test } from 'bun:test';
import { AgentProviderError } from '../src/entrypoints/agent-runtime';
import {
  createOpenRouterSpeechCatalogCache,
  findOpenRouterSpeechModel,
  listOpenRouterSpeechModels,
  loadOpenRouterSpeechCatalogSnapshot,
  type OpenRouterSpeechCatalogSnapshot,
  OpenRouterSpeechCatalogSnapshotSchema,
  type OpenRouterSpeechCatalogStore,
  OpenRouterSpeechModelSchema,
  type OpenRouterSpeechSnapshotOptions,
} from '../src/entrypoints/agent-runtime/openrouter';
import { MAX_TIMER_MS } from '../src/internal/timers';

const observedAt = '2026-12-27T11:00:00.000Z';

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function speechPayload() {
  return {
    data: [
      {
        id: 'vendor/voice-enum',
        name: 'Vendor: Enum Voice TTS',
        description: 'Multilingual TTS with curated voices.',
        created: 1_797_972_134,
        input_modalities: [{ type: 'text', max_characters: 4000 }, { type: 'audio' }],
        output_modalities: [
          {
            type: 'speech',
            supported_parameters: {
              voice: {
                type: 'enum',
                values: ['alloy', 'nova', 'alloy', '  '],
                references: 'excluded',
              },
              response_format: {
                type: 'enum',
                values: ['mp3', 'pcm', 'wav'],
              },
              stream_format: {
                type: 'enum',
                values: ['audio', 'sse'],
              },
              speed: {
                type: 'range',
                min: 0.5,
                max: 2,
              },
              instructions: {
                type: 'unknown',
              },
            },
            languages: ['en', 'ru', 'en'],
          },
        ],
        endpoints: [
          {
            provider_name: 'DeepInfra',
            provider_slug: 'deepinfra/us',
          },
          {
            provider_name: 'DeepInfra',
            provider_slug: 'deepinfra/eu',
          },
          {
            provider_name: 'Together',
            provider_slug: 'together/us',
          },
        ],
        pricing: {
          prompt: '0.000001',
          completion: '0.000002',
          request: '0.001',
          audio: '0.000015',
        },
      },
      {
        id: 'fish-audio/custom-voice:free',
        name: 'Fish Audio: Custom Voice',
        created: 1_797_972_130,
        input_modalities: [{ type: 'text' }],
        output_modalities: [
          {
            type: 'speech',
            supported_parameters: {
              voice: {
                type: 'unknown',
                references: 'excluded',
              },
              response_format: {
                type: 'enum',
                values: ['mp3'],
              },
              stream_format: {
                type: 'enum',
                values: ['audio'],
              },
            },
          },
        ],
        endpoints: [{ provider_name: 'FishAudio', provider_slug: 'fish/us' }],
      },
      {
        id: 'open-voice/explicit-free',
        name: 'Open Voice Free',
        input_modalities: [{ type: 'text' }],
        output_modalities: [
          {
            type: 'speech',
            supported_parameters: {
              response_format: {
                type: 'enum',
                values: ['wav'],
              },
            },
            languages: ['en'],
          },
        ],
        pricing: {
          prompt: '0',
          completion: '0',
          audio: '0',
        },
      },
      {
        id: 'vendor/unknown-price',
        name: 'Vendor Unknown Price',
        input_modalities: [{ type: 'text' }],
        output_modalities: [
          {
            type: 'speech',
            supported_parameters: {
              voice: {
                type: 'enum',
                values: [],
              },
            },
          },
        ],
        pricing: {
          prompt: '0',
          completion: '-1',
          audio: null,
        },
      },
    ],
  };
}

describe('OpenRouter speech models catalog snapshot', () => {
  test('loads /audio/speech/models without an API key and parses enum, free-form, absent voices, formats, speed, providers, and honest pricing', async () => {
    const seenUrls: string[] = [];
    const seenAuth: Array<string | null> = [];
    const fetcher: NonNullable<OpenRouterSpeechSnapshotOptions['fetch']> = async (
      url,
      init,
    ) => {
      seenUrls.push(url.toString());
      seenAuth.push(new Headers(init?.headers).get('authorization'));
      return jsonResponse(speechPayload());
    };

    const snapshot = await loadOpenRouterSpeechCatalogSnapshot({
      fetch: fetcher,
      now: () => new Date(observedAt),
    });

    expect(seenUrls).toEqual(['https://openrouter.ai/api/v1/audio/speech/models']);
    expect(seenAuth).toEqual([null]);
    expect(OpenRouterSpeechCatalogSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.observedAt).toBe(observedAt);
    expect(snapshot.models).toHaveLength(4);

    const enumModel = snapshot.models[0];
    expect(enumModel).toEqual({
      id: 'vendor/voice-enum',
      name: 'Vendor: Enum Voice TTS',
      description: 'Multilingual TTS with curated voices.',
      createdAt: new Date(1_797_972_134 * 1000).toISOString(),
      voices: ['alloy', 'nova'],
      voiceInput: 'enum',
      responseFormats: ['mp3', 'pcm', 'wav'],
      streamFormats: ['audio', 'sse'],
      speedRange: { min: 0.5, max: 2 },
      languages: ['en', 'ru'],
      inputModalities: ['text', 'audio'],
      supportedParameters: [
        'voice',
        'response_format',
        'stream_format',
        'speed',
        'instructions',
      ],
      providers: ['DeepInfra', 'Together'],
      promptUsdPerMillion: 1,
      completionUsdPerMillion: 2,
      requestUsd: 0.001,
      audioUsd: 0.000015,
      isFree: false,
    });

    // Free-form voice ({ type: 'unknown' }) without pricing: `:free` id suffix never implies isFree.
    const freeFormModel = snapshot.models[1];
    expect(freeFormModel).toEqual({
      id: 'fish-audio/custom-voice:free',
      name: 'Fish Audio: Custom Voice',
      createdAt: new Date(1_797_972_130 * 1000).toISOString(),
      voices: [],
      voiceInput: 'free-form',
      responseFormats: ['mp3'],
      streamFormats: ['audio'],
      languages: [],
      inputModalities: ['text'],
      supportedParameters: ['voice', 'response_format', 'stream_format'],
      providers: ['FishAudio'],
      isFree: false,
    });

    // Absent voice parameter + explicit zero pricing across all stated fields -> isFree: true.
    const explicitFree = snapshot.models[2];
    expect(explicitFree).toEqual({
      id: 'open-voice/explicit-free',
      name: 'Open Voice Free',
      voices: [],
      voiceInput: 'none',
      responseFormats: ['wav'],
      streamFormats: [],
      languages: ['en'],
      inputModalities: ['text'],
      supportedParameters: ['response_format'],
      providers: [],
      promptUsdPerMillion: 0,
      completionUsdPerMillion: 0,
      audioUsd: 0,
      isFree: true,
    });

    // Empty enum stays voiceInput: 'enum' with voices: []; `-1` and `null` prices stay undefined and prevent isFree.
    const unknownPrice = snapshot.models[3];
    expect(unknownPrice).toEqual({
      id: 'vendor/unknown-price',
      name: 'Vendor Unknown Price',
      voices: [],
      voiceInput: 'enum',
      responseFormats: [],
      streamFormats: [],
      languages: [],
      inputModalities: ['text'],
      supportedParameters: ['voice'],
      providers: [],
      promptUsdPerMillion: 0,
      unknownPricingFields: ['completion', 'audio'],
      isFree: false,
    });
    expect(unknownPrice?.completionUsdPerMillion).toBeUndefined();
    expect(unknownPrice?.audioUsd).toBeUndefined();
    expect(unknownPrice?.requestUsd).toBeUndefined();
  });

  test('never marks empty pricing, non-zero extra pricing keys, or pricing overrides as free', async () => {
    const snapshot = await loadOpenRouterSpeechCatalogSnapshot({
      fetch: async () =>
        jsonResponse({
          data: [
            {
              id: 'vendor/empty-pricing:free',
              name: 'Empty Pricing',
              pricing: {},
            },
            {
              id: 'vendor/extra-paid-key',
              name: 'Extra Paid Key',
              pricing: { prompt: '0', per_character: '0.000015' },
            },
            {
              id: 'vendor/extra-unknown-key',
              name: 'Extra Unknown Key',
              pricing: { prompt: '0', per_character: '-1' },
            },
            {
              id: 'vendor/extra-zero-key',
              name: 'Extra Zero Key',
              pricing: { prompt: '0', per_character: '0' },
            },
            {
              id: 'vendor/override-paid',
              name: 'Override Paid',
              pricing: {
                prompt: '0',
                overrides: [{ min_prompt_tokens: 1000, prompt: '0.000001' }],
              },
            },
            {
              id: 'vendor/override-opaque',
              name: 'Override Opaque',
              pricing: {
                prompt: '0',
                overrides: [{ custom_rule: true }],
              },
            },
            {
              id: 'vendor/request-zero-only',
              name: 'Request Zero Only',
              pricing: { request: '0' },
            },
          ],
        }),
      now: () => new Date(observedAt),
    });

    const byId = new Map(snapshot.models.map((m) => [m.id, m]));
    expect(byId.get('vendor/empty-pricing:free')?.isFree).toBe(false);
    expect(byId.get('vendor/empty-pricing:free')?.requestUsd).toBeUndefined();
    expect(byId.get('vendor/extra-paid-key')?.isFree).toBe(false);
    expect(byId.get('vendor/extra-unknown-key')?.isFree).toBe(false);
    expect(byId.get('vendor/extra-unknown-key')?.unknownPricingFields).toEqual([
      'per_character',
    ]);
    expect(byId.get('vendor/extra-zero-key')?.isFree).toBe(true);
    expect(byId.get('vendor/override-paid')?.isFree).toBe(false);
    expect(byId.get('vendor/override-opaque')?.isFree).toBe(false);
    expect(byId.get('vendor/override-opaque')?.unknownPricingFields).toEqual([
      'overrides',
    ]);
    expect(byId.get('vendor/request-zero-only')?.isFree).toBe(true);
    expect(byId.get('vendor/request-zero-only')?.requestUsd).toBe(0);
  });

  test('supports optional apiKey, baseUrl, timeoutMs, maxResponseBytes, signal, and fails closed on redirects, invalid JSON, duplicate ids, pagination, and oversized bodies', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const ok = await loadOpenRouterSpeechCatalogSnapshot({
      apiKey: async () => 'sk-or-speech-test',
      baseUrl: 'https://proxy.example.com/v1',
      timeoutMs: 5_000,
      maxResponseBytes: 65_536,
      signal: new AbortController().signal,
      fetch: async (url, init) => {
        seen.push({
          url: url.toString(),
          auth: new Headers(init?.headers).get('authorization'),
        });
        return jsonResponse({ data: [] });
      },
      now: () => new Date(observedAt),
    });
    expect(ok.models).toEqual([]);
    expect(seen).toEqual([
      {
        url: 'https://proxy.example.com/v1/audio/speech/models',
        auth: 'Bearer sk-or-speech-test',
      },
    ]);

    // Eager option validation before any network call.
    let calls = 0;
    const countingFetch: NonNullable<
      OpenRouterSpeechSnapshotOptions['fetch']
    > = async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    };
    for (const invalidTimeout of [0, -1, 1.5, Number.NaN, MAX_TIMER_MS + 1]) {
      await expect(
        loadOpenRouterSpeechCatalogSnapshot({
          fetch: countingFetch,
          timeoutMs: invalidTimeout,
        }),
      ).rejects.toThrow(RangeError);
    }
    await expect(
      loadOpenRouterSpeechCatalogSnapshot({
        fetch: countingFetch,
        maxResponseBytes: 0,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      loadOpenRouterSpeechCatalogSnapshot({
        fetch: countingFetch,
        apiKey: '   ',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      loadOpenRouterSpeechCatalogSnapshot({
        fetch: countingFetch,
        baseUrl: 'http://remote.example.com/v1',
      }),
    ).rejects.toThrow(TypeError);
    expect(calls).toBe(0);

    // Pre-aborted signal aborts without fetching.
    const aborted = new AbortController();
    aborted.abort(new Error('cancelled-early'));
    await expect(
      loadOpenRouterSpeechCatalogSnapshot({
        fetch: countingFetch,
        signal: aborted.signal,
      }),
    ).rejects.toThrow('cancelled-early');
    expect(calls).toBe(0);

    // Redirect refusal (302).
    await expect(
      loadOpenRouterSpeechCatalogSnapshot({
        fetch: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example.com/models' },
          }),
      }),
    ).rejects.toThrow(AgentProviderError);

    // Invalid JSON body.
    await expect(
      loadOpenRouterSpeechCatalogSnapshot({
        fetch: async () =>
          new Response('{not-valid-json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      }),
    ).rejects.toThrow(AgentProviderError);

    // Oversized body refused by maxResponseBytes.
    await expect(
      loadOpenRouterSpeechCatalogSnapshot({
        maxResponseBytes: 32,
        fetch: async () => jsonResponse(speechPayload()),
      }),
    ).rejects.toThrow(/exceeded 32 byte limit/);

    // Duplicate model id refused.
    await expect(
      loadOpenRouterSpeechCatalogSnapshot({
        fetch: async () =>
          jsonResponse({
            data: [{ id: 'vendor/dup' }, { id: 'vendor/dup' }],
          }),
      }),
    ).rejects.toThrow(AgentProviderError);

    // Paginated truncation (links.next) refused.
    await expect(
      loadOpenRouterSpeechCatalogSnapshot({
        fetch: async () =>
          jsonResponse({
            data: [{ id: 'vendor/one' }],
            links: { next: 'https://openrouter.ai/api/v1/audio/speech/models?page=2' },
          }),
      }),
    ).rejects.toThrow(AgentProviderError);
  });

  test('findOpenRouterSpeechModel and listOpenRouterSpeechModels filter by author, language, responseFormat, voiceInput, and freeOnly', async () => {
    const snapshot = await loadOpenRouterSpeechCatalogSnapshot({
      fetch: async () => jsonResponse(speechPayload()),
      now: () => new Date(observedAt),
    });

    expect(findOpenRouterSpeechModel(snapshot, 'vendor/voice-enum')?.name).toBe(
      'Vendor: Enum Voice TTS',
    );
    expect(findOpenRouterSpeechModel(snapshot, 'missing/model')).toBeUndefined();

    const all = listOpenRouterSpeechModels(snapshot);
    expect(all).toHaveLength(4);
    expect(all).not.toBe(snapshot.models);

    expect(
      listOpenRouterSpeechModels(snapshot, { author: 'Vendor' }).map((m) => m.id),
    ).toEqual(['vendor/voice-enum', 'vendor/unknown-price']);
    expect(
      listOpenRouterSpeechModels(snapshot, { language: 'RU' }).map((m) => m.id),
    ).toEqual(['vendor/voice-enum']);
    expect(
      listOpenRouterSpeechModels(snapshot, { responseFormat: 'WAV' }).map((m) => m.id),
    ).toEqual(['vendor/voice-enum', 'open-voice/explicit-free']);
    expect(
      listOpenRouterSpeechModels(snapshot, { voiceInput: 'free-form' }).map((m) => m.id),
    ).toEqual(['fish-audio/custom-voice:free']);
    expect(
      listOpenRouterSpeechModels(snapshot, { voiceInput: 'none' }).map((m) => m.id),
    ).toEqual(['open-voice/explicit-free']);
    expect(
      listOpenRouterSpeechModels(snapshot, { freeOnly: true }).map((m) => m.id),
    ).toEqual(['open-voice/explicit-free']);
    expect(listOpenRouterSpeechModels(snapshot, { freeOnly: false })).toHaveLength(4);
  });

  test('OpenRouterSpeechModelSchema rejects inverted speedRange', () => {
    const parsed = OpenRouterSpeechModelSchema.safeParse({
      id: 'vendor/bad-speed',
      name: 'Bad Speed',
      voices: [],
      voiceInput: 'none',
      responseFormats: [],
      streamFormats: [],
      speedRange: { min: 2, max: 0.5 },
      languages: [],
      inputModalities: [],
      supportedParameters: [],
      providers: [],
      isFree: false,
    });
    expect(parsed.success).toBe(false);
  });
});

describe('OpenRouter speech catalog cache', () => {
  test('validates speech cache timer, maxResponseBytes, apiKey, and baseUrl options eagerly before any fetch or store read', () => {
    let fetches = 0;
    let reads = 0;
    const fetcher = async () => {
      fetches += 1;
      return jsonResponse(speechPayload());
    };
    const store: OpenRouterSpeechCatalogStore = {
      read: () => {
        reads += 1;
        return null;
      },
      write: () => undefined,
    };

    for (const option of ['timeoutMs', 'freshMs', 'retryBackoffMs'] as const) {
      for (const invalid of [0, -1, 1.5, Number.NaN, MAX_TIMER_MS + 1]) {
        expect(() =>
          createOpenRouterSpeechCatalogCache({
            fetch: fetcher,
            store,
            [option]: invalid,
          }),
        ).toThrow(RangeError);
      }
    }
    expect(() =>
      createOpenRouterSpeechCatalogCache({ fetch: fetcher, store, maxResponseBytes: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      createOpenRouterSpeechCatalogCache({ fetch: fetcher, store, apiKey: '' }),
    ).toThrow(TypeError);
    expect(() =>
      createOpenRouterSpeechCatalogCache({
        fetch: fetcher,
        store,
        baseUrl: 'http://remote.example.com/v1',
      }),
    ).toThrow(TypeError);
    expect(fetches).toBe(0);
    expect(reads).toBe(0);
  });

  test('coalesces concurrent speech catalog reads, honours freshMs TTL, isolates caller aborts, and supports getModel/listModels', async () => {
    let nowMs = Date.parse(observedAt);
    let fetchCount = 0;
    let releaseFirst: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const upstreamAborts: boolean[] = [];

    const fetcher: NonNullable<OpenRouterSpeechSnapshotOptions['fetch']> = (
      _url,
      init,
    ) => {
      fetchCount += 1;
      const callNumber = fetchCount;
      return new Promise<Response>((resolve, reject) => {
        const onAbort = () => {
          upstreamAborts.push(true);
          reject(init?.signal?.reason);
        };
        init?.signal?.addEventListener('abort', onAbort, { once: true });
        const finish = () => {
          init?.signal?.removeEventListener('abort', onAbort);
          resolve(jsonResponse(speechPayload()));
        };
        if (callNumber === 1) {
          releaseFirst = finish;
          markStarted?.();
        } else {
          finish();
        }
      });
    };

    const cache = createOpenRouterSpeechCatalogCache({
      fetch: fetcher,
      freshMs: 60_000,
      retryBackoffMs: 10_000,
      now: () => new Date(nowMs),
    });

    const abortA = new AbortController();
    const readA = cache.read({ signal: abortA.signal });
    const readB = cache.read();
    const readC = cache.read();
    await started;
    expect(fetchCount).toBe(1);

    abortA.abort(new Error('caller-a-stopped'));
    await expect(readA).rejects.toThrow('caller-a-stopped');
    expect(upstreamAborts).toEqual([]);

    releaseFirst?.();
    const [resultB, resultC] = await Promise.all([readB, readC]);
    expect(fetchCount).toBe(1);
    expect(resultB.status).toBe('current');
    expect(resultC.status).toBe('current');
    expect(resultB.models).toHaveLength(4);
    expect((await cache.getModel('vendor/voice-enum'))?.voices).toEqual([
      'alloy',
      'nova',
    ]);
    expect(
      (await cache.listModels({ voiceInput: 'free-form' })).map((m) => m.id),
    ).toEqual(['fish-audio/custom-voice:free']);

    nowMs += 59_999;
    expect((await cache.read()).status).toBe('current');
    expect(fetchCount).toBe(1);

    nowMs += 1;
    expect((await cache.read()).status).toBe('current');
    expect(fetchCount).toBe(2);
  });

  test('falls back to unavailable and stale on upstream errors, obeys retryBackoffMs, hydrates from store, and notifies onError', async () => {
    let nowMs = Date.parse(observedAt);
    let failUpstream = true;
    let fetchCount = 0;
    const errors: unknown[] = [];
    const written: OpenRouterSpeechCatalogSnapshot[] = [];

    const storedSnapshot: OpenRouterSpeechCatalogSnapshot = {
      schemaVersion: 1,
      observedAt,
      models: [
        {
          id: 'stored/tts',
          name: 'Stored TTS',
          voices: ['default'],
          voiceInput: 'enum',
          responseFormats: ['mp3'],
          streamFormats: ['audio'],
          languages: ['en'],
          inputModalities: ['text'],
          supportedParameters: ['voice'],
          providers: ['StoredProvider'],
          isFree: false,
        },
      ],
    };

    // Cold failure without store -> unavailable, then refresh recovers and writes to store.
    const coldCache = createOpenRouterSpeechCatalogCache({
      apiKey: 'sk-or-cache',
      baseUrl: 'https://proxy.example.com/v1',
      timeoutMs: 5_000,
      maxResponseBytes: 1_048_576,
      fetch: async () => {
        fetchCount += 1;
        return failUpstream ? jsonResponse({}, 503) : jsonResponse(speechPayload());
      },
      freshMs: 10_000,
      retryBackoffMs: 30_000,
      store: {
        read: () => null,
        write: (snapshot) => {
          written.push(snapshot);
        },
      },
      onError: (error) => errors.push(error),
      now: () => new Date(nowMs),
    });

    const cold = await coldCache.read();
    expect(cold.status).toBe('unavailable');
    expect(cold.snapshot).toBeNull();
    expect(cold.models).toEqual([]);
    expect(cold.lastError).toBeInstanceOf(Error);
    expect(errors).toHaveLength(1);
    expect(await coldCache.getModel('vendor/voice-enum')).toBeUndefined();
    expect(await coldCache.listModels()).toEqual([]);
    expect(fetchCount).toBe(1);

    failUpstream = false;
    const refreshed = await coldCache.refresh();
    expect(refreshed.status).toBe('current');
    expect(refreshed.models).toHaveLength(4);
    expect(written).toHaveLength(1);

    // Expire and fail -> stale fallback obeying retryBackoffMs.
    nowMs += 15_000;
    failUpstream = true;
    const stale = await coldCache.read();
    expect(stale.status).toBe('stale');
    expect(stale.models).toHaveLength(4);
    expect(stale.lastError).toBeInstanceOf(Error);
    expect(fetchCount).toBe(3);

    nowMs += 29_999;
    expect((await coldCache.read()).status).toBe('stale');
    expect(fetchCount).toBe(3);

    nowMs += 1;
    failUpstream = false;
    const recovered = await coldCache.read();
    expect(recovered.status).toBe('current');
    expect(fetchCount).toBe(4);

    // Hydrated fresh store avoids network calls completely.
    let hydratedFetches = 0;
    const hydratedCache = createOpenRouterSpeechCatalogCache({
      fetch: async () => {
        hydratedFetches += 1;
        return jsonResponse(speechPayload());
      },
      freshMs: 60_000,
      store: {
        read: () => storedSnapshot,
        write: () => undefined,
      },
      now: () => new Date(observedAt),
    });
    const hydrated = await hydratedCache.read();
    expect(hydrated.status).toBe('current');
    expect(hydrated.models[0]?.id).toBe('stored/tts');
    expect(hydratedFetches).toBe(0);
  });
});
