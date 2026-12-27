import { describe, expect, test } from 'bun:test';
import {
  type AgentModelDriverFactory,
  fromAgentModelDriver,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import {
  AiCallRecordSchema,
  AiCapabilitySchema,
  AiCostSchema,
  AiGatewayError,
  AiModelInfoSchema,
  type AiProvider,
  AiProviderIdSchema,
  AiRoutingConfigSchema,
  type AiSpeechRequest,
  AiTaskRouteSchema,
  type AiTaskSpeechSynthesizer,
  assertAiModelParams,
  createAiGateway,
  createAiTaskRouter,
  createProviderRegistry,
  isAiGatewayError,
  validateAiModelParams,
} from '../src/entrypoints/ai';
import { createOpenRouterAiProvider } from '../src/entrypoints/ai/openrouter';
import { instanceOf } from './support/narrow';

function audioStreamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function createMockProvider(
  id: string,
  options: {
    readonly supportsTts?: boolean;
    readonly supportsStt?: boolean;
    readonly supportsText?: boolean;
    readonly ttsCost?:
      | { status: 'reported'; usd: number }
      | { status: 'free'; usd: 0 }
      | { status: 'unpriced' };
    readonly onSpeech?: (request: AiSpeechRequest) => void | Promise<void>;
    readonly delayMs?: number;
    readonly models?: readonly ReturnType<typeof AiModelInfoSchema.parse>[];
  } = {},
): AiProvider {
  return {
    id,
    label: `Mock ${id}`,
    capabilities: {
      ...(options.supportsTts !== false && {
        tts: {
          async synthesize(request) {
            if (options.delayMs !== undefined) {
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, options.delayMs);
                request.signal?.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    reject(
                      request.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
                    );
                  },
                  { once: true },
                );
              });
            }
            await options.onSpeech?.(request);
            return {
              provider: id,
              model: request.model,
              audio: audioStreamOf(
                `${id}:${request.model}:${request.voice ?? 'default'}:${typeof request.input === 'string' ? request.input : 'turns'}`,
              ),
              contentType: 'audio/mpeg',
              cost: options.ttsCost ?? { status: 'unpriced' },
              usage: {
                characters: typeof request.input === 'string' ? request.input.length : 0,
              },
            };
          },
        },
      }),
      ...(options.supportsStt === true && {
        stt: {
          async transcribe(request) {
            return {
              provider: id,
              model: request.model,
              text: `transcript:${id}:${request.model}:${request.language ?? 'auto'}`,
              cost: { status: 'reported', usd: 0.004 },
              usage: { audioSeconds: 12.5 },
            };
          },
        },
      }),
      ...(options.supportsText === true && {
        text: {
          async generate(request) {
            return {
              provider: id,
              model: request.model,
              resolvedModel: `${request.model}-resolved`,
              text: `text:${id}:${request.model}:${request.prompt ?? request.messages?.[0]?.content ?? ''}`,
              finishReason: 'stop',
              cost: { status: 'reported', usd: 0.0012 },
              usage: { inputTokens: 15, outputTokens: 8, totalTokens: 23 },
            };
          },
        },
      }),
    },
    ...(options.models !== undefined && {
      async listModels(capability) {
        return capability === undefined
          ? (options.models ?? [])
          : (options.models ?? []).filter((entry) => entry.capability === capability);
      },
    }),
  };
}

describe('stitchkit/ai schemas', () => {
  test('browser-safe Zod schemas validate routes, configs and honest costs', () => {
    expect(AiProviderIdSchema.parse(' openrouter ')).toBe('openrouter');
    expect(() => AiProviderIdSchema.parse('   ')).toThrow();
    expect(() => AiProviderIdSchema.parse('bad provider!')).toThrow();
    expect(AiCapabilitySchema.parse('tts')).toBe('tts');
    expect(AiCapabilitySchema.parse('video')).toBe('video');

    const route = AiTaskRouteSchema.parse({
      provider: 'elevenlabs',
      model: 'eleven_v3',
      params: { voice: 'rachel', speed: 1.05 },
    });
    expect(route.provider).toBe('elevenlabs');

    const routing = AiRoutingConfigSchema.parse({
      defaults: { tts: { provider: 'openrouter', model: 'openai/gpt-4o-mini-tts' } },
      tasks: { 'notch-voice': route },
    });
    expect(routing.tasks?.['notch-voice']?.model).toBe('eleven_v3');

    // Honest cost union: unpriced and pending cannot carry a synthesized usd number.
    expect(AiCostSchema.parse({ status: 'reported', usd: 0.015 })).toEqual({
      status: 'reported',
      usd: 0.015,
    });
    expect(AiCostSchema.parse({ status: 'free', usd: 0 })).toEqual({
      status: 'free',
      usd: 0,
    });
    expect(AiCostSchema.parse({ status: 'unpriced', reason: 'not_reported' })).toEqual({
      status: 'unpriced',
      reason: 'not_reported',
    });
    expect(() => AiCostSchema.parse({ status: 'unpriced', usd: 0 })).toThrow();
    expect(() => AiCostSchema.parse({ status: 'pending', usd: 0 })).toThrow();

    expect(() =>
      AiModelInfoSchema.parse({
        provider: 'openrouter',
        id: 'x/tts',
        name: 'TTS',
        capability: 'tts',
        capabilities: { speedRange: { min: 2, max: 1 } },
      }),
    ).toThrow();
  });
});

describe('stitchkit/ai three-layer routing and isolation', () => {
  test('two tasks of one capability route independently across providers without changing consumer code', async () => {
    const calls: ReturnType<typeof AiCallRecordSchema.parse>[] = [];
    const openrouterMock = createMockProvider('openrouter', {
      supportsTts: true,
      supportsStt: true,
      supportsText: true,
      ttsCost: { status: 'reported', usd: 0.002 },
    });
    const elevenLabsMock = createMockProvider('elevenlabs', {
      supportsTts: true,
      ttsCost: { status: 'reported', usd: 0.009 },
    });
    const localMock = createMockProvider('local', {
      supportsTts: true,
      ttsCost: { status: 'free', usd: 0 },
    });

    const gateway = createAiGateway({
      providers: [openrouterMock, elevenLabsMock],
      routing: {
        defaults: {
          tts: {
            provider: 'openrouter',
            model: 'x-ai/grok-voice-tts-1.0',
            params: { voice: 'ara' },
          },
        },
        tasks: {
          'notch-voice': {
            provider: 'openrouter',
            model: 'x-ai/grok-voice-tts-1.0',
            params: { voice: 'ara' },
          },
          'telegram-voice': {
            provider: 'openrouter',
            model: 'openai/gpt-4o-mini-tts',
            params: { voice: 'alloy' },
          },
        },
      },
      onCall(record) {
        calls.push(AiCallRecordSchema.parse(record));
      },
    });

    // Domain consumer function depends ONLY on narrow AiTaskSpeechSynthesizer port.
    async function speakMessage(port: AiTaskSpeechSynthesizer, text: string) {
      const result = await port.synthesize({ input: text });
      return {
        provider: result.provider,
        model: result.model,
        cost: result.cost,
        payload: await readStreamText(result.audio),
      };
    }

    const notchPort = gateway.forTtsTask('notch-voice');
    const telegramPort = gateway.forTtsTask('telegram-voice');

    // Baseline: both on openrouter with distinct models & voices.
    const beforeNotch = await speakMessage(notchPort, 'ready');
    const beforeTelegram = await speakMessage(telegramPort, 'done');
    expect(beforeNotch.payload).toBe('openrouter:x-ai/grok-voice-tts-1.0:ara:ready');
    expect(beforeTelegram.payload).toBe('openrouter:openai/gpt-4o-mini-tts:alloy:done');

    // Switch ONLY notch-voice to elevenlabs without changing speakMessage or touching telegram-voice.
    gateway.updateRouting({
      ...gateway.getRouting(),
      tasks: {
        ...gateway.getRouting().tasks,
        'notch-voice': {
          provider: 'elevenlabs',
          model: 'eleven_v3',
          params: { voice: 'rachel' },
        },
      },
    });

    const afterNotch = await speakMessage(notchPort, 'ready');
    const afterTelegram = await speakMessage(telegramPort, 'done');
    expect(afterNotch.provider).toBe('elevenlabs');
    expect(afterNotch.payload).toBe('elevenlabs:eleven_v3:rachel:ready');
    expect(afterTelegram.provider).toBe('openrouter');
    expect(afterTelegram.payload).toBe('openrouter:openai/gpt-4o-mini-tts:alloy:done');

    // Registering a third provider (local) at runtime works without touching router or consumers.
    gateway.registerProvider(localMock);
    const localOverride = await notchPort.synthesize(
      { input: 'offline' },
      { route: { provider: 'local', model: 'kokoro-v1', params: { voice: 'af_sky' } } },
    );
    expect(localOverride.provider).toBe('local');
    expect(localOverride.cost).toEqual({ status: 'free', usd: 0 });
    expect(await readStreamText(localOverride.audio)).toBe(
      'local:kokoro-v1:af_sky:offline',
    );

    // Capability default serves an unconfigured task, and param-only override merges over saved route.
    const fallbackTask = await gateway.synthesize('ad-hoc-tts', { input: 'hi' });
    expect(fallbackTask.provider).toBe('openrouter');
    expect(fallbackTask.model).toBe('x-ai/grok-voice-tts-1.0');
    const resolvedParamOverride = gateway.resolveRoute('telegram-voice', 'tts', {
      params: { speed: 1.2 },
    });
    expect(resolvedParamOverride.source).toBe('override');
    expect(resolvedParamOverride.params).toEqual({ voice: 'alloy', speed: 1.2 });

    // Switching model in override does not leak stale params from the previous model.
    const resolvedModelSwitch = gateway.resolveRoute('telegram-voice', 'tts', {
      provider: 'elevenlabs',
      model: 'eleven_v3',
    });
    expect(resolvedModelSwitch.params).toEqual({});

    expect(calls.length).toBe(6);
    expect(calls[0]?.routeSource).toBe('task');
    expect(calls[4]?.routeSource).toBe('override');
    expect(calls[5]?.routeSource).toBe('default');
  });

  test('fails closed on missing route, unregistered provider, unsupported capability and duplicate registration without silent fallback', async () => {
    const records: ReturnType<typeof AiCallRecordSchema.parse>[] = [];
    let openrouterTtsCalled = false;
    const openrouter = createMockProvider('openrouter', {
      supportsTts: true,
      supportsStt: true,
      supportsText: true,
      onSpeech() {
        openrouterTtsCalled = true;
      },
    });
    const localTtsOnly = createMockProvider('local-tts', {
      supportsTts: true,
      supportsStt: false,
      supportsText: false,
    });

    const registry = createProviderRegistry([openrouter, localTtsOnly]);
    expect(() => registry.register(openrouter)).toThrow(AiGatewayError);
    try {
      registry.register(openrouter);
    } catch (error) {
      const err = instanceOf(error, AiGatewayError);
      expect(err.code).toBe('PROVIDER_ALREADY_REGISTERED');
    }

    const router = createAiTaskRouter({
      registry,
      routing: {
        defaults: {
          tts: { provider: 'openrouter', model: 'openai/gpt-4o-mini-tts' },
        },
        tasks: {
          'ghost-tts': { provider: 'unregistered-vendor', model: 'm1' },
          'bad-stt': { provider: 'local-tts', model: 'whisper-local' },
          'bad-text': { provider: 'local-tts', model: 'llama-local' },
        },
      },
      onCall(record) {
        records.push(AiCallRecordSchema.parse(record));
      },
    });

    // 1. Unregistered provider: fails closed, never falls back to openrouter.
    await expect(
      router.synthesize('ghost-tts', { input: 'hello' }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_NOT_FOUND',
      provider: 'unregistered-vendor',
      task: 'ghost-tts',
    });
    expect(openrouterTtsCalled).toBe(false);

    // 2. Registered provider without requested capability: fails closed.
    await expect(
      router.transcribe('bad-stt', {
        audio: { kind: 'base64', data: 'AAAA', format: 'wav' },
      }),
    ).rejects.toMatchObject({
      code: 'CAPABILITY_NOT_SUPPORTED',
      provider: 'local-tts',
      capability: 'stt',
    });
    await expect(router.generateText('bad-text', { prompt: 'hi' })).rejects.toMatchObject(
      {
        code: 'CAPABILITY_NOT_SUPPORTED',
        provider: 'local-tts',
        capability: 'text',
      },
    );

    // 3. No route and no capability default: ROUTE_NOT_FOUND.
    await expect(
      router.generateText('unconfigured-text', { prompt: 'hi' }),
    ).rejects.toMatchObject({
      code: 'ROUTE_NOT_FOUND',
      capability: 'text',
    });

    // 4. Invalid text request (neither prompt nor messages): INVALID_REQUEST.
    router.updateRouting({
      defaults: { text: { provider: 'openrouter', model: 'openai/gpt-4o-mini' } },
    });
    await expect(router.generateText('commit-message', {})).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      task: 'commit-message',
    });

    // 5. All refusals were recorded with honest unpriced cost.
    expect(records.every((record) => record.status === 'refused')).toBe(true);
    expect(records.every((record) => record.cost.status === 'unpriced')).toBe(true);
    expect(isAiGatewayError(new AiGatewayError('x', { code: 'ROUTE_NOT_FOUND' }))).toBe(
      true,
    );
  });

  test('validates route and call parameters strictly against model capability metadata without model-name string checks', async () => {
    const modelMeta = AiModelInfoSchema.parse({
      provider: 'custom',
      id: 'opaque-id-001',
      name: 'Opaque Speech',
      capability: 'tts',
      capabilities: {
        supportedParameters: ['voice', 'response_format', 'speed'],
        voiceInput: 'enum',
        voices: ['alpha', 'beta'],
        responseFormats: ['mp3', 'wav'],
        speedRange: { min: 0.5, max: 2.0 },
        languages: ['en', 'ru'],
      },
    });

    expect(
      validateAiModelParams(modelMeta, {
        voice: 'alpha',
        responseFormat: 'mp3',
        speed: 1.25,
      }),
    ).toEqual([]);

    const issues = validateAiModelParams(modelMeta, {
      voice: 'gamma',
      instructions: 'whisper softly',
      responseFormat: 'opus',
      speed: 3.0,
    });
    expect(issues.map((issue) => issue.reason)).toEqual([
      'unsupported_parameter',
      'invalid_voice',
      'unsupported_format',
      'speed_out_of_range',
    ]);
    expect(() => assertAiModelParams(modelMeta, { voice: 'gamma' })).toThrow(
      AiGatewayError,
    );

    let invoked = false;
    const provider = createMockProvider('custom', {
      supportsTts: true,
      models: [modelMeta],
      onSpeech() {
        invoked = true;
      },
    });

    // Using resolveModelInfo option.
    const gatewayWithResolver = createAiGateway({
      providers: [provider],
      routing: {
        tasks: {
          'voice-task': {
            provider: 'custom',
            model: 'opaque-id-001',
            params: { voice: 'gamma' },
          },
        },
      },
      validateModelParams: true,
      resolveModelInfo: (_p, _c, id) => (id === 'opaque-id-001' ? modelMeta : undefined),
    });

    await expect(
      gatewayWithResolver.synthesize('voice-task', { input: 'test' }),
    ).rejects.toMatchObject({ code: 'INVALID_MODEL_PARAMS' });
    expect(invoked).toBe(false);

    // Falling back to provider.listModels when resolveModelInfo is omitted.
    const gatewayViaCatalog = createAiGateway({
      providers: [provider],
      routing: {
        tasks: {
          'voice-task': {
            provider: 'custom',
            model: 'opaque-id-001',
            params: { voice: 'alpha', responseFormat: 'mp3', speed: 1.1 },
          },
        },
      },
      validateModelParams: true,
    });
    const ok = await gatewayViaCatalog.synthesize('voice-task', { input: 'test' });
    expect(ok.provider).toBe('custom');
    expect(invoked).toBe(true);
  });

  test('enforces defaultTimeoutMs, AbortSignal cancellation, and records aborted/failed outcomes in onCall', async () => {
    const records: ReturnType<typeof AiCallRecordSchema.parse>[] = [];
    const slowProvider = createMockProvider('slow', {
      supportsTts: true,
      delayMs: 500,
    });
    const gateway = createAiGateway({
      providers: [slowProvider],
      routing: {
        defaults: { tts: { provider: 'slow', model: 'slow-1' } },
      },
      defaultTimeoutMs: 40,
      onCall(record) {
        records.push(AiCallRecordSchema.parse(record));
      },
    });

    await expect(gateway.synthesize('timed-task', { input: 'hello' })).rejects.toThrow();
    expect(records[0]?.status).toBe('aborted');
    expect(records[0]?.cost).toEqual({ status: 'unpriced', reason: 'call_aborted' });

    const preAborted = new AbortController();
    preAborted.abort(new DOMException('cancelled by caller', 'AbortError'));
    await expect(
      gateway.synthesize(
        'aborted-task',
        { input: 'hello' },
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow();
    expect(records[1]?.status).toBe('aborted');
  });
});

describe('stitchkit/ai/openrouter adapter', () => {
  test('wires tts, stt, text and live model catalogs over OpenRouter transport with honest cost tracking', async () => {
    const seenRequests: {
      url: string;
      auth: string | null;
      headers: Headers;
      bodyText: string;
    }[] = [];

    const mockFetch = async (input: URL, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      const bodyText =
        typeof init?.body === 'string'
          ? init.body
          : init?.body instanceof FormData
            ? '[FormData]'
            : '';
      seenRequests.push({
        url: input.toString(),
        auth: headers.get('authorization'),
        headers,
        bodyText,
      });

      if (input.pathname.endsWith('/audio/speech/models')) {
        return Response.json({
          data: [
            {
              id: 'x-ai/grok-voice-tts-1.0',
              name: 'Grok Voice TTS',
              output_modalities: [
                {
                  type: 'speech',
                  supported_parameters: {
                    voice: { type: 'enum', values: ['ara', 'eve'] },
                    response_format: { type: 'enum', values: ['mp3', 'pcm', 'wav'] },
                    speed: { type: 'range', min: 0.5, max: 2.0 },
                  },
                  languages: ['en', 'ru'],
                },
              ],
              pricing: { request: '0.005' },
            },
          ],
        });
      }

      if (input.pathname.endsWith('/models')) {
        return Response.json({
          data: [
            {
              id: 'openai/gpt-4o-mini',
              name: 'GPT-4o mini',
              context_length: 128_000,
              architecture: {
                input_modalities: ['text'],
                output_modalities: ['text'],
              },
              supported_parameters: [
                'temperature',
                'max_tokens',
                'top_p',
                'response_format',
              ],
              pricing: { prompt: '0.00000015', completion: '0.0000006' },
            },
            {
              id: 'openai/whisper-large-v3',
              name: 'Whisper Large v3',
              context_length: 448,
              architecture: {
                input_modalities: ['audio'],
                output_modalities: ['text'],
              },
              supported_parameters: ['language', 'temperature'],
              pricing: { prompt: '0', completion: '0' },
            },
          ],
        });
      }

      if (input.pathname.endsWith('/audio/speech')) {
        return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x11, 0x22]), {
          status: 200,
          headers: {
            'content-type': 'audio/mpeg',
            'x-generation-id': 'gen-tts-1',
            'x-request-id': 'req-tts-1',
          },
        });
      }

      if (input.pathname.endsWith('/audio/transcriptions')) {
        return Response.json(
          {
            text: 'hello from voice note',
            language: 'en',
            duration: 3.4,
            usage: { seconds: 3.4, cost: 0.0011 },
          },
          {
            status: 200,
            headers: { 'x-generation-id': 'gen-stt-1', 'x-request-id': 'req-stt-1' },
          },
        );
      }

      if (input.pathname.endsWith('/chat/completions')) {
        const parsed = JSON.parse(bodyText);
        const unpriced = parsed.model === 'unpriced/model';
        return Response.json(
          {
            id: unpriced ? undefined : 'gen-txt-1',
            model: `${parsed.model}-2026`,
            choices: [
              {
                message: { content: 'feat: separate AI gateway layers' },
                finish_reason: 'stop',
              },
            ],
            usage: unpriced
              ? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
              : {
                  prompt_tokens: 20,
                  completion_tokens: 9,
                  total_tokens: 29,
                  cost: 0.00042,
                },
          },
          {
            status: 200,
            headers: unpriced
              ? {}
              : { 'x-generation-id': 'gen-txt-1', 'x-request-id': 'req-txt-1' },
          },
        );
      }

      return new Response('Not Found', { status: 404 });
    };

    const openrouter = createOpenRouterAiProvider({
      id: 'openrouter',
      label: 'OpenRouter Gateway',
      apiKey: 'sk-or-test-key',
      baseUrl: 'https://openrouter.example/api/v1',
      headers: { 'X-Custom-Gateway': 'yes' },
      appName: 'stitchkit-test',
      appUrl: 'https://example.com',
      providerApiKeys: { openai: 'sk-byok' },
      fetch: mockFetch,
      timeoutMs: 5_000,
      catalogTimeoutMs: 4_000,
      maxResponseBytes: 1_048_576,
      maxErrorBytes: 16_384,
      access: { defaultPolicy: { provider: { allowFallbacks: true } } },
    });

    const gateway = createAiGateway({
      providers: [openrouter],
      validateModelParams: true,
      routing: {
        tasks: {
          'notch-voice': {
            provider: 'openrouter',
            model: 'x-ai/grok-voice-tts-1.0',
            params: { voice: 'ara', responseFormat: 'mp3', speed: 1.0 },
          },
          'telegram-stt': {
            provider: 'openrouter',
            model: 'openai/whisper-large-v3',
            params: { language: 'en' },
          },
          'commit-message': {
            provider: 'openrouter',
            model: 'openai/gpt-4o-mini',
            params: { temperature: 0.2, maxTokens: 64 },
          },
          'unpriced-text': {
            provider: 'openrouter',
            model: 'unpriced/model',
          },
        },
      },
    });

    // Live model discovery works per capability.
    const ttsModels = await gateway.listModels({
      provider: 'openrouter',
      capability: 'tts',
    });
    expect(ttsModels).toHaveLength(1);
    expect(ttsModels[0]?.capabilities?.voices).toEqual(['ara', 'eve']);
    const sttModels = await gateway.listModels({
      provider: 'openrouter',
      capability: 'stt',
    });
    expect(sttModels.map((m) => m.id)).toEqual(['openai/whisper-large-v3']);
    expect(sttModels[0]?.isFree).toBe(true);

    // 1. TTS (with live catalog parameter validation + honest pending cost via generationId).
    const tts = await gateway.forTtsTask('notch-voice').synthesize({ input: 'Ready!' });
    expect(tts.provider).toBe('openrouter');
    expect(tts.contentType).toBe('audio/mpeg');
    expect(tts.generationId).toBe('gen-tts-1');
    expect(tts.cost).toEqual({ status: 'pending', generationId: 'gen-tts-1' });
    expect(tts.usage).toEqual({ characters: 6 });
    await tts.audio.cancel();

    // Unsupported voice rejected via live OpenRouter speech catalog metadata.
    await expect(
      gateway
        .forTtsTask('notch-voice')
        .synthesize({ input: 'Nope', voice: 'unknown-voice' }),
    ).rejects.toMatchObject({ code: 'INVALID_MODEL_PARAMS' });

    // Unsupported format for OpenRouter ('opus') refused cleanly.
    const rawGateway = createAiGateway({
      providers: [openrouter],
      routing: {
        tasks: {
          'opus-tts': {
            provider: 'openrouter',
            model: 'x-ai/grok-voice-tts-1.0',
            params: { responseFormat: 'opus' },
          },
        },
      },
    });
    await expect(
      rawGateway.synthesize('opus-tts', { input: 'hi' }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // 2. STT with multipart file upload + reported cost.
    const stt = await gateway.forSttTask('telegram-stt').transcribe({
      audio: {
        kind: 'file',
        data: new Uint8Array([1, 2, 3, 4]),
        filename: 'voice.ogg',
        mimeType: 'audio/ogg',
      },
    });
    expect(stt.text).toBe('hello from voice note');
    expect(stt.durationSeconds).toBe(3.4);
    expect(stt.cost).toEqual({ status: 'reported', usd: 0.0011 });
    expect(stt.usage).toEqual({ audioSeconds: 3.4 });

    // 3. Text generation with reported cost and attribution headers.
    const text = await gateway.forTextTask('commit-message').generate({
      system: 'Write concise commit subjects.',
      prompt: 'Diff: added AI gateway.',
    });
    expect(text.text).toBe('feat: separate AI gateway layers');
    expect(text.resolvedModel).toBe('openai/gpt-4o-mini-2026');
    expect(text.finishReason).toBe('stop');
    expect(text.cost).toEqual({ status: 'reported', usd: 0.00042 });
    expect(text.usage).toEqual({ inputTokens: 20, outputTokens: 9, totalTokens: 29 });

    const chatReq = seenRequests.find((req) => req.url.endsWith('/chat/completions'));
    expect(chatReq?.auth).toBe('Bearer sk-or-test-key');
    expect(chatReq?.headers.get('x-custom-gateway')).toBe('yes');
    expect(chatReq?.headers.get('x-openrouter-title')).toBe('stitchkit-test');
    expect(chatReq?.headers.get('http-referer')).toBe('https://example.com');
    expect(chatReq?.headers.get('x-provider-api-keys')).toBe(
      JSON.stringify({ openai: 'sk-byok' }),
    );
    expect(JSON.parse(chatReq?.bodyText ?? '{}').provider).toEqual({
      allow_fallbacks: true,
    });

    // 4. Unpriced response (no cost, no generationId) reports honest `unpriced`, never `0`.
    const unpriced = await gateway
      .forTextTask('unpriced-text')
      .generate({ prompt: 'ping' });
    expect(unpriced.cost).toEqual({
      status: 'unpriced',
      reason: 'provider_did_not_report_cost',
    });

    // 5. Works without apiKey when custom fetch injects auth (e.g. SpendGateway.fetchFor).
    let injectedSeen = false;
    const doorProvider = createOpenRouterAiProvider({
      baseUrl: 'https://openrouter.example/api/v1',
      fetch: async (url, init) => {
        injectedSeen = true;
        return mockFetch(url, init);
      },
    });
    const doorGateway = createAiGateway({
      providers: [doorProvider],
      routing: {
        defaults: { text: { provider: 'openrouter', model: 'openai/gpt-4o-mini' } },
      },
    });
    const doorText = await doorGateway.generateText('door-task', { prompt: 'hello' });
    expect(injectedSeen).toBe(true);
    expect(doorText.text).toBe('feat: separate AI gateway layers');
  });

  test('bridges existing AgentModelDriver and AgentModelDriverFactory providers into AiGateway via fromAgentModelDriver', async () => {
    const requestedModels: string[] = [];
    const factory: AgentModelDriverFactory = {
      create(modelId) {
        requestedModels.push(modelId);
        return {
          provider: 'anthropic',
          modelId,
          async stream(request) {
            const firstUser = request.messages.find((msg) => msg.role === 'user');
            const textPart =
              firstUser && Array.isArray(firstUser.content)
                ? firstUser.content.find((part) => part.type === 'text')
                : undefined;
            const promptText =
              typeof firstUser?.content === 'string'
                ? firstUser.content
                : textPart && 'text' in textPart
                  ? String(textPart.text)
                  : '';
            async function* parts() {
              yield {
                type: 'response-metadata' as const,
                id: 'msg-anth-1',
                modelId: `${modelId}-20260101`,
              };
              yield {
                type: 'text-delta' as const,
                id: 't1',
                delta: `anthropic:${modelId}:${promptText}`,
              };
              yield {
                type: 'finish' as const,
                finishReason: 'stop' as const,
                usage: {
                  inputTokens: { value: 11, provenance: 'provider-reported' as const },
                  outputTokens: { value: 7, provenance: 'provider-reported' as const },
                  cost: {
                    value: 0.0008,
                    currency: 'USD',
                    provenance: 'provider-reported' as const,
                  },
                },
              };
            }
            return { parts: parts() };
          },
        };
      },
    };

    const scripted = createScriptedModelDriver({
      steps: [
        [
          { type: 'text-delta', id: 't1', delta: 'scripted answer' },
          {
            type: 'finish',
            finishReason: 'stop',
            usage: {
              inputTokens: { provenance: 'unavailable' },
              outputTokens: { provenance: 'unavailable' },
            },
          },
        ],
      ],
    });

    const bridgedAnthropic = fromAgentModelDriver(factory, {
      id: 'anthropic',
      label: 'Anthropic Direct',
      async listModels(capability) {
        if (capability !== undefined && capability !== 'text') return [];
        return [
          {
            provider: 'anthropic',
            id: 'claude-sonnet-4-5',
            name: 'Claude Sonnet 4.5',
            capability: 'text',
          },
        ];
      },
    });
    const bridgedScripted = fromAgentModelDriver(scripted, {
      id: 'scripted-local',
      label: 'Scripted Driver',
    });

    const gateway = createAiGateway({
      providers: [bridgedAnthropic, bridgedScripted],
      routing: {
        tasks: {
          'commit-message': {
            provider: 'anthropic',
            model: 'claude-sonnet-4-5',
            params: { temperature: 0.1 },
          },
        },
      },
    });

    const models = await gateway.listModels({
      provider: 'anthropic',
      capability: 'text',
    });
    expect(models.map((entry) => entry.id)).toEqual(['claude-sonnet-4-5']);

    const writer = gateway.forTextTask('commit-message');
    const first = await writer.generate({ prompt: 'summarize diff' });
    expect(first.provider).toBe('anthropic');
    expect(first.model).toBe('claude-sonnet-4-5');
    expect(first.resolvedModel).toBe('claude-sonnet-4-5-20260101');
    expect(first.generationId).toBe('msg-anth-1');
    expect(first.text).toBe('anthropic:claude-sonnet-4-5:summarize diff');
    expect(first.cost).toEqual({ status: 'reported', usd: 0.0008 });
    expect(first.usage).toEqual({ inputTokens: 11, outputTokens: 7, totalTokens: 18 });
    expect(requestedModels).toContain('claude-sonnet-4-5');

    // Switch the same task to the single-driver bridged provider without changing caller code.
    gateway.updateRouting({
      tasks: {
        'commit-message': {
          provider: 'scripted-local',
          model: 'scripted-1',
        },
      },
    });
    const second = await writer.generate({ prompt: 'ignored' });
    expect(second.provider).toBe('scripted-local');
    expect(second.text).toBe('scripted answer');
    expect(second.cost).toEqual({
      status: 'unpriced',
      reason: 'provider_did_not_report_cost',
    });
  });
});
