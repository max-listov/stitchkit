# AI Gateway

`stitchkit/ai` separates AI execution into three independent layers so domain modules never import
a specific vendor client directly and each task chooses its own provider, model and parameters:

1. **Provider (`AiProvider` + `ProviderRegistry`):** a named transport/adapter (`'openrouter'`,
   `'elevenlabs'`, `'fal'`, `'replicate'`, `'local'`, direct vendor APIs) declaring which
   capabilities it implements and optionally exposing a live model catalog (`listModels`).
2. **Capability (`tts`, `stt`, `text`; schema-ready for `embedding`, `image`, `video`):** narrow,
   provider-agnostic contracts (`SpeechSynthesizer`, `AudioTranscriber`, `TextGenerator`) returning
   uniform results with `provider`, `model`, `usage`, honest `cost` (`reported`, `free`, `pending`,
   or `unpriced` — never synthesizing `0` for an unknown charge), `AbortSignal` cancellation, and
   timeout bounds.
3. **Task Route (`AiTaskRouter` / `AiRoutingConfig`):** independent `{ provider, model, params }`
   configuration per named task (for example `'assistant-voice'`, `'messenger-voice'`,
   `'voice-transcription'`, `'commit-summary'`), with optional capability-level defaults,
   metadata-driven parameter validation, and a unified `onCall` spend/audit hook.

`stitchkit/ai` is peer-free and browser-safe — browser UIs can validate and edit
`AiRoutingConfigSchema` / `AiTaskRouteSchema` directly while servers run `createAiGateway`.
Provider adapters live in isolated subpath leaves such as `stitchkit/ai/openrouter`.

## How `stitchkit/ai`, `stitchkit/agent-runtime` and `stitchkit/voice` fit together

Each StitchKit layer owns one distinct job with no duplicate transports: **`stitchkit/ai`** is the
lightweight single-call and media task router (`Provider -> Capability -> Task Route` for `tts`,
`stt`, `text`, and future `image`/`video`/`embedding`); **`stitchkit/agent-runtime`** owns
multi-step agent loops with tools, conversation history, retries/fallbacks, and a durable store; and
**`stitchkit/voice`** owns live full-duplex voice calls (WebSocket streaming, barge-in, floor and
playout control, double-talk, Deepgram and ElevenLabs live streams). For `text` generation,
`stitchkit/ai/openrouter` delegates directly to `openRouterProvider` and `completeText`, and
`fromAgentModelDriver` in `stitchkit/agent-runtime` bridges any `AgentModelDriver` or
`AgentModelDriverFactory` (`openRouterProvider`, `openaiProvider`, `anthropicProvider`,
`fromAiSdkModel`) straight into `AiGateway` without maintaining a parallel chat HTTP client.

## Five-line setup for a small app

Even a small application with one or two AI tasks starts on the three-layer model with zero
boilerplate — register the isolated OpenRouter leaf once in your composition root and hand domain
services only the capability call:

```ts
import { createAiGateway } from 'stitchkit/ai';
import { createOpenRouterAiProvider } from 'stitchkit/ai/openrouter';

const ai = createAiGateway({
  providers: [createOpenRouterAiProvider({ apiKey: () => process.env.OPENROUTER_API_KEY ?? '' })],
  routing: { tasks: { summary: { provider: 'openrouter', model: 'openai/gpt-4o-mini' } } },
});
const reply = await ai.generateText('summary', { prompt: 'Summarize this note.' });
```

## Quick start with OpenRouter, bridged drivers and a second provider

Register `createOpenRouterAiProvider` from `stitchkit/ai/openrouter` alongside bridged native
drivers (`fromAgentModelDriver`) or a dedicated speech vendor. Domain services receive only a narrow
task-bound capability port (`forTtsTask`, `forSttTask`, `forTextTask`) and never depend on provider
types.

```ts
import { createAiGateway, type AiProvider } from 'stitchkit/ai';
import { createOpenRouterAiProvider } from 'stitchkit/ai/openrouter';
import { fromAgentModelDriver } from 'stitchkit/agent-runtime';
import { anthropicProvider } from 'stitchkit/agent-runtime/anthropic';
import { openAiProvider } from 'stitchkit/agent-runtime/openai';

const openrouter = createOpenRouterAiProvider({
  // Pass apiKey directly, or inject credentials via SpendGateway's fetchFor('openrouter').
  apiKey: () => process.env.OPENROUTER_API_KEY ?? '',
  appName: 'my-app',
});

// Reuse existing native StitchKit text drivers with zero duplicate HTTP clients.
const openai = fromAgentModelDriver(openAiProvider({ apiKey: process.env.OPENAI_API_KEY ?? '' }));
const anthropic = fromAgentModelDriver(
  anthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY ?? '' }),
);

// Any custom provider implements only the capabilities it offers.
const localTts: AiProvider = {
  id: 'local-tts',
  label: 'Local TTS',
  capabilities: {
    tts: {
      async synthesize(request) {
        const bytes = await renderLocalAudio(request.input, request.voice, request.signal);
        return {
          provider: 'local-tts',
          model: request.model,
          audio: new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          contentType: 'audio/wav',
          cost: { status: 'free', usd: 0 },
        };
      },
    },
  },
};

const gateway = createAiGateway({
  providers: [openrouter, openai, anthropic, localTts],
  routing: {
    defaults: {
      tts: { provider: 'openrouter', model: 'openai/gpt-4o-mini-tts', params: { voice: 'alloy' } },
      stt: { provider: 'openrouter', model: 'openai/whisper-large-v3' },
      text: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
    },
    tasks: {
      // Independent route per task — switching one task never touches another.
      'desktop-voice': { provider: 'local-tts', model: 'kokoro-v1', params: { voice: 'af_sky' } },
      'chat-voice': { provider: 'openrouter', model: 'x-ai/grok-voice-tts-1.0', params: { voice: 'ara' } },
      'incoming-stt': { provider: 'openrouter', model: 'openai/whisper-large-v3', params: { language: 'en' } },
      'commit-message': { provider: 'openai', model: 'gpt-4.1-mini', params: { temperature: 0.2 } },
    },
  },
  onCall(record) {
    // Unified spend & audit hook across every provider and outcome.
    console.log(record.task, record.provider, record.status, record.cost);
  },
});

// Domain services only receive a narrow task port.
const desktopSpeaker = gateway.forTtsTask('desktop-voice');
const chatSpeaker = gateway.forTtsTask('chat-voice');
const transcriber = gateway.forSttTask('incoming-stt');
const writer = gateway.forTextTask('commit-message');

const desktopAudio = await desktopSpeaker.synthesize({ input: 'Build succeeded.' });
const chatAudio = await chatSpeaker.synthesize({ input: 'Build succeeded.' });
const transcript = await transcriber.transcribe({
  audio: { kind: 'file', data: voiceBytes, filename: 'note.ogg', mimeType: 'audio/ogg' },
});
const message = await writer.generate({ prompt: 'Summarize the staged diff.' });
```

## Route resolution and fail-closed refusals

`AiTaskRouter.resolveRoute(task, capability, override?)` resolves routes in strict order:

1. Per-call `override` (`options.route`), merging `params` only when targeting the same provider
   and model; switching `provider` or `model` starts from `override.params` so stale parameters
   never leak across models.
2. Saved task route (`routing.tasks[task]`).
3. Capability-level default (`routing.defaults[capability]`).

Resolution is strictly **fail-closed** with typed `AiGatewayError` codes and zero silent fallback
to another provider:

| Error code | Meaning |
|------------|---------|
| `ROUTE_NOT_FOUND` | Neither override, task route, nor capability default exists |
| `PROVIDER_NOT_FOUND` | The resolved route names an unregistered provider |
| `CAPABILITY_NOT_SUPPORTED` | The registered provider does not implement the requested capability |
| `INVALID_ROUTE_CONFIG` | Routing table or override fails `AiRoutingConfigSchema` / `AiTaskRouteSchema` |
| `INVALID_MODEL_PARAMS` | Route or call parameters violate schema or advertised model capabilities |
| `INVALID_REQUEST` | Invalid task id, empty text prompt/messages, or unsupported request field |
| `PROVIDER_ALREADY_REGISTERED` | Duplicate registration of an existing provider id |

## Metadata-driven parameter validation

When `validateModelParams: true` is enabled on `createAiGateway` or `createAiTaskRouter`, merged
route and call parameters are checked against the selected model's `AiModelInfo.capabilities`
(`supportedParameters`, `voiceInput`/`voices`, `responseFormats`, `speedRange`, `languages`) via
`resolveModelInfo` or `provider.listModels`. Validation reads catalog metadata only — never
string checks such as `model.includes(...)`.

## Honest cost tracking and `onCall`

Every capability result and every `AiCallRecord` delivered to `onCall` uses the discriminated
`AiCost` union:

- `{ status: 'reported', usd }` — exact charge returned by the provider;
- `{ status: 'free', usd: 0 }` — explicitly zero-cost execution (for example a local model);
- `{ status: 'pending', generationId? }` — provider returned a generation handle for asynchronous
  reconciliation (such as streamed OpenRouter speech);
- `{ status: 'unpriced', reason? }` — cost was not reported (or the call failed/aborted/was refused)
  and is never coerced to `0`.
