---
title: "Agent application runtime"
description: Configure StitchKit's peer-free durable history, native AgentModelDriver step loop, three native providers, run coordination and managed-tool fencing.
type: architecture
status: active
created: 2026-08-22
updated: 2026-12-05
---

# Agent application runtime

> **Maturity: evolving.** This surface is still finding its shape and may be
> redefined in any minor release — always with a `### ⚠️ Breaking changes` entry
> and a migration section, never silently. If your application already owns the
> conversation loop, `mountAgentTools` from `stitchkit/tools` (or `mountAgent`
> from `stitchkit/tools/agent` for an AI SDK loop) is the direct path.

`stitchkit/agent-runtime` is the peer-free, server-only, opinionated layer above
`mountAgentTools`. Use it when the application wants StitchKit to own conversation
mechanics: durable acceptance, history projection, the native `AgentModelDriver`
step loop, checkpoints, keyed interruption, terminal commit and stable application
events.

If the application already owns that loop, import `mountAgentTools` from
`stitchkit/tools` (peer-free) or `mountAgent` from `stitchkit/tools/agent` (AI SDK
adapter). Neither `stitchkit/tools` nor `stitchkit/tools/agent` depends on this
entrypoint; this entrypoint uses the tool executor, pulls no MCP peer and no AI SDK
peer, and runs directly against three native providers (`openrouter`, `openai`,
`anthropic`) or any custom `AgentModelDriver`.

UI and shared DTO code must import canonical records and delivery validation from
`stitchkit/agent-runtime/browser`, not from the server runtime barrel:

```ts
import {
  AgentRunSchema,
  AgentRuntimeEventSchema,
  advanceAgentRuntimeEventCursor,
} from 'stitchkit/agent-runtime/browser'
```

This browser-safe entrypoint re-exports the same schemas and inferred types used
by the runtime. It intentionally excludes model construction, execution,
persistence, event sinks and every Node context dependency.

## Install

```sh
bun add stitchkit zod
```

`stitchkit/agent-runtime`, `stitchkit/agent-runtime/harness`,
`stitchkit/agent-runtime/testing`, `stitchkit/tools` (`mountAgentTools`,
`defineAgentTool`), and all three native providers
(`stitchkit/agent-runtime/openrouter`, `stitchkit/agent-runtime/openai`,
`stitchkit/agent-runtime/anthropic`) are completely peer-free beyond `zod`.

Install `ai` only when bridging an existing AI SDK (`LanguageModelV4` from `ai@7`) or `ToolSet`
through the thin optional-peer adapter `stitchkit/agent-runtime/ai-sdk`
(`fromAiSdkModel`, `fromAiSdkTools`) or mounting an AI SDK `ToolSet` through
`stitchkit/tools/agent` (`mountAgent`):

```sh
bun add ai@^7
```

## Minimal composition

The whole loop in one file: a protocol, a model, a prompt, contract tools and one turn. It runs
as written — `createScriptedModelDriver` from `stitchkit/agent-runtime/testing` stands in for
the provider, so `bun run agent.ts` needs no key and no network:

```ts
// agent.ts
import { z } from 'zod'
import { defineContract } from 'stitchkit'
import { AppError, implement } from 'stitchkit/server'
import {
  composeAgentPrompt,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
  defineModelRegistry,
} from 'stitchkit/agent-runtime'
import { createScriptedModelDriver } from 'stitchkit/agent-runtime/testing'
import { composeToolLifecycle, mountAgentTools, type ToolGate } from 'stitchkit/tools'

// The agent's tools are an ordinary contract; the endpoint `lookup` of `orders` is the tool `lookup_order`.
const orders = defineContract({ prefix: 'orders' }, {
  lookup: {
    method: 'GET',
    path: '/:id',
    desc: 'Look up an order by id',
    params: z.object({ id: z.string() }),
    output: z.object({ id: z.string(), status: z.string() }),
  },
})
const service = implement(orders, {
  lookup: (ctx) => ({ id: ctx.params.id, status: 'shipped' }),
})

// Who may call them: your auth rule as a tool gate (`createAuthHook` builds one too).
const authLifecycle: ToolGate = {
  beforeHandle: (ctx) => {
    if (typeof ctx.userId !== 'string') throw new AppError('UNAUTHORIZED')
  },
}

const protocol = defineAgentProtocol({
  context: z.object({ userId: z.string() }),
  inputMetadata: z.object({}),
})

// Two scripted model steps: call the tool, then answer.
const usage = (input: number, output: number) => ({
  inputTokens: { value: input, provenance: 'provider-reported' as const },
  outputTokens: { value: output, provenance: 'provider-reported' as const },
})
const scripted = createScriptedModelDriver({
  steps: [
    [
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup_order', input: '{"id":"42"}' },
      { type: 'finish', finishReason: 'tool-calls', usage: usage(20, 5) },
    ],
    [
      { type: 'text-delta', id: 'text-1', delta: 'Order 42 has shipped.' },
      { type: 'finish', finishReason: 'stop', usage: usage(40, 6) },
    ],
  ],
})

const models = defineModelRegistry({
  providers: {
    scripted: { create: () => scripted },
  },
  models: {
    fast: {
      provider: 'scripted',
      modelId: 'scripted-model',
      contextWindow: 128_000,
      capabilities: ['tools'],
    },
  },
})

const prompt = composeAgentPrompt<{ userId: string }>([
  {
    name: 'product',
    stability: 'stable',
    render: ({ context }) => `Help user ${context.userId}.`,
  },
])

const runtime = createAgentRuntime({
  protocol,
  store: createMemoryAgentRuntimeStore(),
  models: {
    preflight: () => {
      models.preflight('fast', ['tools'])   // throws when the model cannot serve the turn
    },
    resolve: () => models.resolve('fast', ['tools']),
  },
  prompt: ({ context, signal, model }) =>
    prompt({
      context,
      signal,
      budget: {
        contextWindow: model.descriptor.contextWindow,
        reservedOutput: 8_000,
        toolSchemas: { provenance: 'unavailable' },
        attachments: { value: 0, provenance: 'measured' },
        providerOverhead: { provenance: 'unavailable' },
      },
    }),
  tools: ({ context, toolFenceLifecycle }) =>
    mountAgentTools(service, {
      context,
      access: { gate: composeToolLifecycle(authLifecycle, toolFenceLifecycle) },
    }),
  runs: { inputPolicy: 'interrupt', coalescePending: true },
  loop: {
    idleTimeoutMs: 60_000,
    prepareStep: ({ context }) => ({
      activeTools: ['lookup_order'],
      instructions: `Current account: ${context.userId}`,
    }),
    stopPolicies: [
      {
        name: 'too-many-tool-steps',
        when: ({ steps }) => steps.filter((step) => step.toolCalls.length > 0).length >= 5,
      },
    ],
  },
})

const ticket = runtime.submit({
  conversationId: 'conversation-id',
  idempotencyKey: 'request-id',
  context: { userId: 'user-id' },
  parts: [{ type: 'text', text: 'Where is order 42?' }],
  recordIds: {
    inputMessageId: 'user-message-id',
    runId: 'run-id',
    assistantMessageId: 'assistant-message-id',
  },
})

await ticket.accepted
const terminal = await ticket.result
console.log(terminal.reason, terminal.message.parts)   // 'success', the tool call, its result, the answer
await runtime.close()
```

For a real model, register its provider under the same key and keep everything else:

```ts
import { defineModelRegistry } from 'stitchkit/agent-runtime'
import { openRouterProvider } from 'stitchkit/agent-runtime/openrouter'

const models = defineModelRegistry({
  providers: {
    openrouter: openRouterProvider({ apiKey: () => process.env.OPENROUTER_API_KEY ?? '' }),
  },
  models: {
    fast: {
      provider: 'openrouter',
      modelId: 'provider/model',   // a live tool-capable model id from the OpenRouter catalog
      contextWindow: 128_000,
      capabilities: ['tools'],
    },
  },
})
```

Both blocks are type-checked, and the first one run, by
`packages/core/tests/guide-first-path-snippets.test.ts`.

A stop policy's `when` receives the completed `AgentStepResult[]` steps so far together with the
same run context `prepareStep` gets — `context`, `run`, `signal`, `toolFenceLifecycle` and
`contextUsage` — typed by the runtime's `CONTEXT`. A rule that depends on its own run (a receipt
bound to the run's request, a per-tenant limit) reads it there; it needs no map of its own keyed
by `runId`. The first policy to return `true` ends the run as `policy_stop` with its `name` as
`policyName`.

### When a run ends `runtime_failure`

A run ends `runtime_failure` when the composition fails it — `tools`, `prompt` or a hook throws, a
checkpoint cannot be written — and `provider_failure` when the model call does. The result a
caller awaits says which, never why: `terminal.reason` and the failed message travel to clients,
and a raw cause can carry a provider's response body, a path or another user's data. The cause goes
to the operator channel, `observe`, and only to a sink that asks for it with `includeInternalCause`:

```ts
import { createAgentObservability, createAgentRuntime } from 'stitchkit/agent-runtime'

const observe = createAgentObservability({
  includeInternalCause: true,   // operator-only: keep this sink's output away from clients
  write: (event) => {
    if (event.type === 'run-terminal' && event.internalCause !== undefined) {
      console.error(`run ${event.runId} ended ${event.terminalReason}:`, event.internalCause)
    }
  },
})

const runtime = createAgentRuntime({
  ...composition,   // protocol, store, models, prompt and tools, as in the minimal composition
  observe,
})

const ticket = runtime.submit(input)
const terminal = await ticket.result
await observe.flush()   // the sink is bounded and asynchronous; flush before reading it or exiting
```

Without `observe`, nothing reports the cause. A composition missing `protocol`, `store`,
`models.resolve`, `prompt` or `tools` does not get that far: `createAgentRuntime` throws a
`TypeError` naming them. `packages/core/tests/agent-runtime-failure-cause.test.ts` holds both.

## Native model port, providers and driver composition

Every model call crosses one single-step port — `AgentModelDriver.stream(request, signal)` — with
no SDK retries and no tool execution inside the driver (ADR 0336). Any throw out of `stream()` or
while reading `parts` is provider-origin by construction; HTTP and stream failures surface as
`AgentProviderError` (guard with `isAgentProviderError`) or `AgentProviderStreamCutError`.
`AgentModelRequest.headers` merges per-request headers (such as `traceparent` or deadline headers)
without allowing `content-type: application/json` to be overwritten. `AgentModelToolSpec` also
reserves an additive `{ type: 'provider', id, name, config? }` union branch for provider-hosted
tools; drivers that do not implement a declared provider tool fail fast with `TypeError`.

Three peer-free native providers implement `AgentModelDriverFactory` over Web `fetch` and SSE,
all accepting either a static string or a dynamic `apiKey: () => string | Promise<string>` resolved
freshly per stream call and reporting server `response.timestamp` alongside `modelId`:

- **`stitchkit/agent-runtime/openrouter`** (`openRouterProvider`): OpenRouter Chat Completions SSE
  with camelCase `baseUrl` and `providerApiKeys`, `looseTools` (sending `strict: false` while
  preserving explicit per-tool `strict: true`), `reasoning.effort: 'max'`, `sessionPerConversation`
  derived from `request.correlation.conversationId` without requiring `invocations`,
  `reasoning_details` and Gemini `thought_signature` round-trip, ≤ 4 cache breakpoints, BYOK
  `costDetails` (`cost + upstream_inference_cost`), and `native_finish_reason` abnormal-stop guards.
- **`stitchkit/agent-runtime/openai`** (`openAiProvider`): OpenAI Responses API
  (`POST /v1/responses`) defaulting to stateless `store: false` with automatic
  `include: ['reasoning.encrypted_content']` round-trip, `role: 'developer'` instructions,
  `strict: false` default tool schemas, `item_id` (`fc_*`) vs `call_id` separation, `text.format`
  structured outputs, `cachePerConversation` (`prompt_cache_key`), `reasoning.effort` up to
  `'max'` and `reasoning.mode: 'standard' | 'pro'`, and fail-fast `TypeError` refusal of
  unsupported call settings. A per-step `providerOptions.openai.reasoning` replaces the whole
  default `reasoning` object, `mode` included.
- **`stitchkit/agent-runtime/anthropic`** (`anthropicProvider`): Anthropic Messages API
  (`POST /v1/messages`) with mandatory `maxOutputTokens` and
  `maxOutputTokens > thinking.budgetTokens` fail-fast validation, verbatim multi-block
  `thinking` + `signature` and `redacted_thinking` preservation, `computed` total `inputTokens`
  when cache counters are positive (ADR 0109), image splitting out of `is_error` tool results,
  ≤ 4 cache breakpoints with TTL-order checks, `output_config.format` JSON Schema (refusing
  schemaless `json-object`), and retryable `529 overloaded_error` classification.

On Claude 5 models thinking is on by default and its text comes back `omitted`: an empty thinking
block with a signature, which `anthropicProvider` returns to the next step unchanged. Ask for the
text with `thinking: { type: 'adaptive', display: 'summarized' }` (`'updates'` shows only progress
updates and sends its beta header for you). Claude Sonnet 5.5 turns up-front thinking off with
`{ type: 'between_tools' }`, which takes no other field. Manual `{ type: 'enabled', budgetTokens }`
is refused by the API on models after Claude Opus 4.6 and Claude Sonnet 4.6; it is the only mode
for which the driver refuses a forced `toolChoice` before the call. Which models accept forced
tool use, `disabled` or a given effort is the API's answer, not the driver's: Claude Opus 5.5,
Claude Sonnet 5.5 and Claude Fable 5.2 refuse forced tool use on every request.

Models with preserved thinking check that `system`, `tools` and every earlier message are unchanged
since each replayed thinking block was produced, and Claude Fable 5.2 refuses the request when they
are not. `blockBinding: { prefixMismatchBehavior: 'drop_block' }` on an `adaptive` or `enabled`
policy tells the API to drop such blocks instead (`'error'` always refuses); the driver sends the
`thinking-binding-controls-2026-08-01` beta with it. Use it to recover a conversation, not on every
request: see [Anthropic's prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks).

The runtime keeps its own part of that prefix unchanged: tool calls return in the order Claude
emitted them, tools found through a [deferred catalog](#bounded-deferred-tool-catalogs) are declared
outside the prefix, and turns kept after compaction or a history-budget eviction are sent without
the thinking the cut invalidated. What your application puts in `system` is yours to keep stable: a
dynamic prompt section, a state slot or `prepareStep.instructions` that changes between requests
invalidates earlier thinking. Send a new instruction as a `role: 'system'` message at the end of
`messages` instead, or set `blockBinding` for that conversation. The driver leaves such a message in
place, after the user turn it stands in or before. For a model that takes no system message
mid-conversation (Claude Sonnet 5, Claude Opus 4.7 and older), set `systemMessages: 'top-level'`.

A Chat Completions stream is complete only when it says so: `data: [DONE]`, or a usage chunk
after `finish_reason` — the ending [OpenRouter's streaming reference](https://openrouter.ai/docs/api_reference/streaming)
describes. An OpenAI-compatible server behind `openRouterProvider({ baseUrl })` that closes the
connection after `finish_reason` with neither cannot be told apart from a cut that lost the usage
chunk, so the step fails with a retryable `AgentProviderStreamCutError` instead of finishing with
unreported usage. Such a server has to send `data: [DONE]` (or usage, e.g. on
`stream_options.include_usage`); there is no option to accept the bare close.

For an existing AI SDK (`LanguageModelV4` from `ai@7`) model or `ToolSet`, import `fromAiSdkModel` and `fromAiSdkTools` from
`stitchkit/agent-runtime/ai-sdk`. Both adapt directly onto `AgentModelDriver` and `AgentToolSet`
(driving `model.doStream()` without importing `streamText` or `generateText`) and normalize legacy
deprecated tool outputs into canonical `{ type: 'file', data, mediaType }` parts.

Wrap any driver with `wrapModelDriver` or `composeModelDrivers` for admission holds, credit
reservations, request transforms, signal tightening (`transformSignal`, which links a tighter
`AbortSignal` without ever loosening the caller's signal), or per-part telemetry. `onClose` runs
once per stream on finish, error, early consumer break, or signal abort:

```ts
import { composeModelDrivers } from 'stitchkit/agent-runtime'
import { openAiProvider } from 'stitchkit/agent-runtime/openai'

const base = openAiProvider({ apiKey: env.OPENAI_API_KEY }).create('gpt-6.2-sol')
const guarded = composeModelDrivers(base, [admissionDecorator, telemetryDecorator])
```

### OpenRouter non-chat endpoints and shared transport

`stitchkit/agent-runtime/openrouter` also exports the canonical `OPENROUTER_API_BASE_URL`
(`https://openrouter.ai/api/v1`), `OpenRouterFetch`, generic non-chat transport helpers
(`openRouterRequestJson` and `openRouterRequestStream`), and typed modality clients — all
peer-free, Web Fetch-clean, redirect-safe (`redirect: 'error'` plus response-level refusal), and
compatible with `gateway.fetchFor('openrouter')` and custom `baseUrl` overrides. Chat, catalog,
spend and every non-chat client share one transport: one `baseUrl` rule (`https:`, or `http:` to a
loopback host only; no credentials, query or fragment; the API root, not an endpoint URL), one injected `fetch` option, and one error class,
`AgentProviderError` with `statusCode`, for every non-2xx answer:

- **Decision models (`POST /systemone`):** `openRouterSystemOne` sends `noul`, `choice`,
  `score` and image `box` questions over text or structured `state` (with image `assets`,
  `sessionId` and `user`) and returns calibrated probability answers, bounding boxes and
  per-question refusals plus `generationId` and `costUsd`.
- **Audio (`POST /audio/transcriptions` and `POST /audio/speech`):** `openRouterAudioTranscription`
  accepts `audio: { kind: 'base64' | 'url' | 'file' }` (JSON or automatic `FormData` multipart
  without manual `Content-Type`), `verbose_json`, `timestampGranularities`, and `diarize`;
  `openRouterAudioSpeech` streams synthesized audio bytes (`ReadableStream<Uint8Array>`), takes
  text or multi-speaker turns, and with `outputDelivery: 'url'` returns a signed download URL instead.
  The stream result's `format` says what the audio is (`codec`, `sampleRate`, `channels`, `bitRate`,
  read from `content-type` and the first bytes). `sampleRate` and `bitRate` (mp3) choose the output
  where the upstream takes them (`xai` mp3, 8000–48000 Hz), and every route is checked: audio at
  another rate throws `OpenRouterSpeechFormatError` (`reason: 'mismatch' | 'unverifiable'`) instead of
  arriving silently at the provider's default. Ask for less where less is enough —
  `sampleRate: 16000` for telephony, `48000` with `bitRate: 192000` for a voice someone listens to.
- **Images & Video (`POST /images` and `/videos`):** `openRouterGenerateImages` targets OpenRouter's
  Unified Image API (`b64_json` or signed `url`), while `openRouterSubmitVideo`,
  `openRouterGetVideo`, and `openRouterDownloadVideo` cover the async submit → poll → stream
  download lifecycle.
- **Embeddings & Rerank (`POST /embeddings`, `POST /rerank`):** `openRouterEmbeddings` and
  `openRouterRerank` provide typed RAG vector and rescoring calls.
- **Any other OpenRouter API v1 endpoint:** `openRouterRequestJson` (with optional Zod `schema`) and
  `openRouterRequestStream` (with open-phase `timeoutMs` disarmed once 2xx headers arrive) handle
  management or future endpoints (`/credits`, `/key`, `/responses`, `/images/models`, `/videos/models`)
  without custom wrappers.

`createOpenRouterClient` states the key, `baseUrl`, `fetch`, headers and attribution once and returns
every function above as a method of the same name (`audioTranscription`, `audioSpeech`, `systemOne`,
`generateImages`, `submitVideo`, `getVideo`, `downloadVideo`, `embeddings`, `rerank`, `requestJson`,
`requestStream`); a value passed to one call overrides the client's, except `headers` and
`providerApiKeys`, which merge key by key with the call's entries winning. An invalid `baseUrl` or
static `apiKey` is refused when the client is created. Every example below is
type-checked against the current exports by `packages/core/tests/openrouter-guide-snippets.test.ts`.

Speech to text — inline audio, or a URL the provider downloads:

```ts
import { createOpenRouterClient } from 'stitchkit/agent-runtime/openrouter';

const openRouter = createOpenRouterClient({
  apiKey: () => process.env.OPENROUTER_API_KEY ?? '',
  appName: 'Minutes',
});

const fromBytes = await openRouter.audioTranscription({
  model: 'openai/whisper-large-v3',
  audio: { kind: 'base64', data: 'UklGRiQA...', format: 'wav' },
  responseFormat: 'verbose_json',
  diarize: true,
});
for (const word of fromBytes.words ?? []) console.log(word.speaker, word.speakerLabel, word.word);

const fromUrl = await openRouter.audioTranscription({
  model: 'elevenlabs/scribe-v2',
  audio: { kind: 'url', url: 'https://example.com/meeting.mp3' },
});
console.log(fromUrl.text, fromUrl.costUsd);
```

Audio by URL depends on the model, and OpenRouter publishes which models accept it neither in the
endpoints API nor in its documentation. A model that cannot fetch a URL answers HTTP 400 "The
selected model does not support audio from a URL. Send the audio inline instead." before any charge;
the call rejects with `AgentProviderError` (`statusCode: 400`) carrying that message. Checked on
2026-11-30: `elevenlabs/scribe-v2` transcribed a URL, while `openai/whisper-large-v3-turbo`,
`deepgram/nova-3`, `mistralai/voxtral-mini-3b-2507` and `assemblyai/universal-3-5-pro` refused it —
send their audio as `base64` or `file`.

Text to speech — streamed bytes, or a signed URL OpenRouter keeps for 24 hours:

```ts
import { createOpenRouterClient } from 'stitchkit/agent-runtime/openrouter';

const openRouter = createOpenRouterClient({ apiKey: () => process.env.OPENROUTER_API_KEY ?? '' });

const streamed = await openRouter.audioSpeech({
  model: 'mistralai/voxtral-mini-tts-2603',
  input: 'Hello world',
  voice: 'en_paul_neutral',
  responseFormat: 'mp3',
});
const mp3 = new Uint8Array(await new Response(streamed.audio).arrayBuffer());

const stored = await openRouter.audioSpeech({
  model: 'google/gemini-3.8-flash-lite-tts',
  input: [
    { text: "How's it going today, Jane?", voice: 'Kore' },
    { text: 'Not too bad, how about you?', voice: 'Puck', instructions: 'tired, yawning' },
  ],
  responseFormat: 'wav',
  outputDelivery: 'url',
});
console.log(mp3.byteLength);
// Zero-data-retention makes OpenRouter stream even when a URL was asked for: read those bytes too.
if (stored.delivery === 'url') console.log(stored.url, new Date(stored.expiresAt * 1000));
else {
  const wav = new Uint8Array(await new Response(stored.audio).arrayBuffer());
  console.log(wav.byteLength, stored.contentType);
}
```

Video — submit, poll, download:

```ts
import { createOpenRouterClient } from 'stitchkit/agent-runtime/openrouter';

const openRouter = createOpenRouterClient({ apiKey: () => process.env.OPENROUTER_API_KEY ?? '' });

const job = await openRouter.submitVideo({
  model: 'google/veo-3.1',
  prompt: 'A paper boat drifting down a rain gutter',
  duration: 4,
});
let state = await openRouter.getVideo({ jobId: job.id });
while (state.jobStatus !== 'completed' && state.jobStatus !== 'failed') {
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  state = await openRouter.getVideo({ jobId: job.id });
}
if (state.jobStatus === 'completed') {
  const video = await openRouter.downloadVideo({ jobId: job.id });
  console.log(video.contentType, state.costUsd);
}
```

Any other endpoint — `requestJson` with a Zod `schema` types and validates the answer:

```ts
import { createOpenRouterClient } from 'stitchkit/agent-runtime/openrouter';
import { z } from 'zod';

const openRouter = createOpenRouterClient({ apiKey: () => process.env.OPENROUTER_API_KEY ?? '' });

const credits = await openRouter.requestJson({
  path: '/credits',
  schema: z.object({
    data: z.object({ total_credits: z.number(), total_usage: z.number() }),
  }),
});
console.log(credits.data.data.total_credits - credits.data.data.total_usage);
```

### OpenRouter catalog snapshots, pricing ceilings, and cache

`stitchkit/agent-runtime/openrouter` also provides a peer-free, Web Fetch-clean catalog layer for
discovering models, checking pricing ceilings, and keeping a cached catalog in sync across requests:

- `loadOpenRouterCatalogSnapshot` fetches `/models` (and optional per-model `/endpoints`) with
  unauthenticated public access or a static/dynamic `apiKey`, extracting `canonicalSlug`,
  `description`, `createdAt`, `aliasTarget`, `inputModalities`, `outputModalities`, `tokenizer`,
  `topProviderContextLength`, `maxCompletionTokens`, `reasoning`, per-unit/cache/conditional
  `pricingTiers`, and endpoint details (`maxPromptTokens`, `supportsToolChoice`, `latencyP50Ms`,
  `throughputP50`, `uptime1d`, `tag` — omitted when the upstream does not report them, never
  coerced to `0` or `false`).
- `resolveOpenRouterModelCeiling` returns the worst-case per-unit rates across base pricing and
  conditional tiers without understating unknown tiers; `summarizeOpenRouterEndpoints` aggregates
  distinct provider counts, median latency/throughput, and 1-day uptime.
- `findOpenRouterModel` looks up a model by exact `id` or `canonicalSlug`, and
  `listOpenRouterModels` filters snapshots by `tools`, `reasoning`, modalities, `minContextLength`,
  price bounds, `freeOnly`, and `author`.
- `createOpenRouterCatalogCache` wraps snapshot refreshes with single-flight coalescing, per-caller
  `AbortSignal` isolation, `freshMs` TTL, `retryBackoffMs` stale fallback, and an optional
  pluggable `OpenRouterCatalogStore` for durable hydration and persistence. `catalog.read()` returns
  a discriminated union (`status: 'current' | 'stale' | 'unavailable'`) so admission and billing
  callers can narrow on `res.status !== 'unavailable'` and observe stale or unavailable catalog
  state explicitly; the convenience helpers `getModel` and `listModels` map `'unavailable'` to
  `undefined` and `[]`.
- `loadOpenRouterSpeechCatalogSnapshot` and `createOpenRouterSpeechCatalogCache` apply the same
  public-read snapshot and single-flight cache contract to `/audio/speech/models` (no API key
  required), capturing enumerated vs free-form voices (`voices`, `voiceInput`), `responseFormats`,
  `streamFormats`, `speedRange`, `languages`, `providers`, and explicit-zero-only `isFree` without
  coercing absent or unknown prices to `0`. Query snapshots with `findOpenRouterSpeechModel` and
  `listOpenRouterSpeechModels`.

```ts
import {
  createOpenRouterCatalogCache,
  evaluateOpenRouterModelAdmission,
  findOpenRouterModel,
  listOpenRouterModels,
  resolveOpenRouterModelCeiling,
  summarizeOpenRouterEndpoints,
} from 'stitchkit/agent-runtime/openrouter'

const catalog = createOpenRouterCatalogCache({
  freshMs: 15 * 60_000,
  retryBackoffMs: 60_000,
  endpointsFor: ['anthropic/claude-sonnet-5.5'],
})

// Admission and billing paths use catalog.read() to observe 'current', 'stale', and 'unavailable'.
const res = await catalog.read()
if (res.status !== 'unavailable') {
  const admission = evaluateOpenRouterModelAdmission({
    snapshot: res.snapshot,
    modelId: 'anthropic/claude-sonnet-5.5',
    policy: { maxSnapshotAgeMs: 30 * 60_000, requiredParameters: ['tools'] },
  })
  const reasoningTools = listOpenRouterModels(res.snapshot, { tools: true, reasoning: true })
  const sonnet = findOpenRouterModel(res.snapshot, 'anthropic/claude-sonnet-5.5')
  const ceiling = sonnet ? resolveOpenRouterModelCeiling(sonnet) : undefined
  const endpoints = sonnet?.endpoints ? summarizeOpenRouterEndpoints(sonnet.endpoints) : undefined
  void [admission, reasoningTools, ceiling, endpoints]
}
```

## Peer-free tools and stateless completions

Build standalone peer-free tools with `defineAgentTool` or project contracts and runtime tools
with `mountAgentTools` from `stitchkit/tools` (including the single-argument
`mountAgentTools({ runtimeTools, access })` form when no HTTP service contracts are mounted). Both
return `AgentTool` / `AgentToolSet` carrying JSON Schema 2020-12 `inputSchema`, Zod `parseInput`,
optional `needsApproval`, `onInputAvailable`, and `toModelOutput` returning `AgentToolModelOutput`.
Without `toModelOutput`, a tool's output reaches the model, and every later turn that reads the run
back, as `JSON.stringify` writes it: a field left `undefined` drops its key and a `Date` becomes its
ISO string; a `toModelOutput` JSON value is read the same way. An output `JSON.stringify` cannot
write (a BigInt, a cycle, a throwing `toJSON`) fails the call with an `AgentToolError` naming the
tool and the field and saying the tool ran, so the model does not take it for a call that never
happened. That holds with `toModelOutput` too: a branch presents the result again from the
recorded output.

What `toModelOutput` showed the model is recorded beside the result (`tool-result.modelOutput`),
and a later turn sends that again rather than calling `toModelOutput` a second time: history is
what the model read, and it does not change when the function does. Three records are presented
anew, from the JSON form of the output — where a `Date` is its ISO string: one written before the
field existed, one whose model output held a `file` part, and a branched one. To present recorded
results differently on purpose, pass `resolveToolModelOutput` to the history projection.

When an operation needs one or a few model steps without a durable conversation store — structured
extraction, classification, a bounded tool loop, or standalone streaming — call `completeText`,
`streamComplete`, or `completeObject` from `stitchkit/agent-runtime`:

- Compile-time XOR enforces passing either `prompt` or `messages` (never both or neither).
- Pass `onPart` on `completeText` / `completeObject` or use `streamComplete` to consume
  `text-delta`, `reasoning-delta`, `tool-input-start`, `tool-call`, `tool-result` (preliminary and
  final), `tool-error`, `attempt-reset`, `finish-step`, and `finish` events over a bounded async
  iterable without a store. How `streamComplete` is read is stated, never guessed from when
  `parts` is first touched. By default (`parts: 'iterate'`) `parts` is single-use with a 64-part
  buffer that backpressures from the first part: iteration may start late — after other awaits —
  and the run pauses at the full buffer until it does, losing nothing. Awaiting `result` alone in
  this mode waits while the buffer is full, so a caller that wants only the result says so with
  `parts: 'ignore'`: no buffer is kept, `result` (and `onPart`) carry the run, and iterating
  `parts` throws a `TypeError`. `completeText` with `onPart` is the same result-only path.
- Standalone completions have no durable approval loop, so any tool with `needsApproval: true` (or
  a `needsApproval` predicate returning `true`) is preflighted across every validated call in the
  step and fails closed with `AgentToolApprovalError` (`reason: 'approval-unsupported'`) before any
  tool executes on that step; a predicate returning `false` lets the safe call proceed.
- Pass `beforeStepToolCalls` and tool-level `stepBarriers` (`maxToolCallsPerStep`,
  `toolDependencies`, `onPredecessorFailure`) on `completeText` / `streamComplete` /
  `completeObject` to enforce the same batch-refusal, cap, and dependency-ordering policies as
  `createAgentRuntime` (durable stream-only `stepBarriers` keys fail fast with a `TypeError`).
- Pass `retry` (`AgentRetryPolicy`) and optional `onAttemptDiscarded` for stateless retry. As in
  `createAgentRuntime`, the unit of a retry is the model call of one step: earlier steps and the
  tools they ran stand, and a call whose stream already carried a provider-executed tool call or
  a tool result is not repeated. Exhausting retries throws `AgentRetryExhaustedError` carrying every failed attempt, `lastError`,
  and accumulated billable `usage`. The wait before each retry is exactly what `delayMs` returns:
  the runtime reads no `Retry-After` itself, so a policy that should honour one returns
  `failure.retryAfterMs` (the provider's `Retry-After` or `retry-after-ms`, in milliseconds) and
  bounds the total with `maxRetryDurationMs` — a retry whose wait would cross it is not scheduled.
  The same policy serves `loop.retry`. Example:
  [`packages/core/examples/agent-runtime/retry-after-policy.ts`](../../packages/core/examples/agent-runtime/retry-after-policy.ts).
- Pass `fallback` (`AgentCompleteFallbackPolicy`: `{ drivers?, firstPartTimeoutMs? }`) on
  `completeText` / `streamComplete` / `completeObject` to go on with a spare `AgentModelDriver`
  when a model fails. How long that is possible depends on who has seen the answer:
  - **Nobody reads the parts** (`completeText` and `completeObject` without `onPart`): a spare takes
    over at any failure before the result, on any step, a stream that breaks in mid-answer
    included. `completeObject` also asks it when the object is cut short, filtered, empty, not JSON
    or does not fit the schema: `onAttemptDiscarded` then gets an `AgentStructuredOutputError` as
    `error` and `'unknown'` as `reason`. When the last model gives such an object, that error ends
    the call, with the `usage` of every attempt.
  - **Somebody reads them** (`streamComplete`, or `onPart`): only the first step, and only before the
    first substantive part (non-empty text/reasoning, tool call, file). Later failures stay with the
    model that spoke. `ping`, `response-metadata`, `text-start`, `reasoning-start` and empty deltas
    do not count. A `ping` reaches you at once, an empty delta is dropped, the rest is held until the
    answer starts, up to 64 parts: a model that sends more is taken as the one that answers.

  The spare goes on from the step that failed. Finished steps and the tools they ran stand, and a
  call whose provider-executed tool already acted is not repeated by any model. A model that failed
  is not asked again, later steps stay on the spare that answered, and `prepareStep` receives it as
  `driver`. `firstPartTimeoutMs` bounds every model including the last, on each step a spare could
  take over. Caller aborts and `SpendGatewayError` refusals never fail
  over. When combined with `retry`, each model exhausts its own retries before switching; an unusable
  object is not retried on the same model.
  Transitions emit `attempt-reset` with `model`, and `onAttemptDiscarded` gets the `error` too, for
  your log. An `AgentProviderError` that one of your deadlines caused names it in `deadline`:
  `'first-part'` or `'idle'`. `steps[n].model` of the result is the model that answered, by the
  `modelId` you gave its driver. Exhausting all candidates throws `AgentRetryExhaustedError` whose
  `attempts` record each failed `model`.
- Pass `switchOffTool` (`AgentToolSwitchOffPolicy`: `{ afterFailures, failureOf? }`) on
  `completeText` / `streamComplete` / `completeObject` or `loop.switchOffTool` on
  `createAgentRuntime` to switch off one repeatedly failing tool for the rest of the answer while
  letting all other tools continue. Consecutive identical failures are counted per tool: by default
  `AppError` / `AgentToolError` codes, invalid arguments and unknown tools grouped as
  `'invalid-tool-call'`, and `error.name` for other errors; `failureOf(part)` lets tools that
  return failures as normal results supply a failure key (returning `undefined` resets the streak
  on a `tool-result`). A tool's own success resets its counter; calls to other tools have no
  effect; a different error restarts the counter at 1. On the N-th failure a notice is appended to
  that tool result so the model learns immediately. The switched-off tool stays in the tool list
  sent to the model (preserving provider prompt cache), does not execute, and any later call returns
  `AgentToolSwitchedOffError` carrying `reason` and `failures`, which `stopPolicies` can inspect if
  the model keeps calling it.
- Pass `stopPolicies` (`AgentCompleteStopPolicy[]`) and `idleTimeoutMs` to bound multi-step loops
  and stalled streams (suspending the idle timer during local tool execution). A deadline that
  fires while your consumer holds a part — a full `streamComplete().parts` buffer nobody reads, a
  slow `onPart` — still ends the call with a `timeout` `AgentProviderError`, but one without
  provider origin: `retry` never calls the provider again for it. `idleTimeoutMs`
  defaults to 60 000, the runtime's default; `null` disables it.

```ts
import { z } from 'zod'
import { AgentStructuredOutputError, completeObject } from 'stitchkit/agent-runtime'
import { anthropicProvider } from 'stitchkit/agent-runtime/anthropic'
import { defineAgentTool } from 'stitchkit/tools'

const driver = anthropicProvider(
  { apiKey: env.ANTHROPIC_API_KEY },
  { defaultPolicy: { maxOutputTokens: 16_000 } },
).create('claude-sonnet-5-5')

const lookup = defineAgentTool({
  description: 'Fetch record summary',
  input: z.object({ id: z.string() }),
  execute: async ({ id }) => db.findSummary(id),
})

const { object, usage, steps } = await completeObject({
  driver,
  instructions: 'Return the normalized verdict.',
  prompt: 'Classify ticket T-42',
  tools: { lookup },
  schema: z.object({ severity: z.enum(['low', 'high']), summary: z.string() }),
})
```

`completeObject` projects the Zod schema through `toJsonSchema(schema, 'input')` (supporting
`.transform()` and `.default()`), strips strict-mode synthesized `null`s on optional non-nullable
fields before `schema.safeParse`, validates `schemaName` through `AgentModelResponseFormatSchema`,
and throws `AgentStructuredOutputError` (`reason: 'truncated' | 'tool-calls' | 'content-filter' |
'provider-error' | 'interrupted' | 'empty' | 'invalid-json' | 'schema-mismatch'`, with
`finishReason`, `rawText`, `steps`, and `usage`) when the response cannot satisfy the schema.

For durable runs, the native loop also exposes:

- `loop.maxDurationMs` — hard wall-clock run deadline (`number | null`) that never pauses during
  tool execution or resets on provider deltas, distinct from `loop.idleTimeoutMs`.
- `loop.beforeStepToolCalls` — a whole-step batch policy invoked once all tool calls of a step are
  parsed and validated, returning `{ refuse: Map<toolCallId, Error> }` for any call to reject.
- `loop.stepBarriers.onMaxReasoningChars: 'abort' | 'finish-length'` — `'abort'` (default) ends the
  run as `policy_stop`; `'finish-length'` cuts only the current step cleanly with
  `finishReason: 'length'` so `protocol.acceptTerminal` can run a recovery continuation.
- `loop.stepBarriers.onPredecessorFailure: 'refuse'` — fail-cascades dependent calls waiting on
  the same entity with `STEP_PREDECESSOR_FAILED` when an earlier call fails execution, fails input
  validation, is refused by `beforeStepToolCalls`, or returns a payload matching
  `isToolResultFailure(output)`.
- `loop.stepBarriers.stepText: 'after-tools'` with optional `stepTextOnInterrupt: 'drop' | 'flush'`
  and `filterStepText(text, { step, interrupted, finishReason, toolCalls, toolResults })` — holds
  premature step text when any tool fails (including `isToolResultFailure`) or requests approval,
  and lets callers flush or transform held text cleanly.
- `loop.toolApproval` per-tool rule maps infer each tool's typed `input` from `TOOLS[K]`.
- `protocol.acceptTerminal` returning `{ action: 'continue', message, instructions? }` — runs a
  bounded continuation step capped by `loop.maxContinuations` (default 3); use `carriedToolWork`
  to inspect whether earlier steps executed tools.
- `loop.onAttemptDiscarded` and `loop.onToolInputStart` — observe discarded retry attempts (with
  failure reason, `error` and billed usage) and streamed tool-input starts.

## Bounded deferred tool catalogs

Use `createDeferredAgentToolSurface` when a measured large catalog makes
sending every schema on every provider step expensive. The controller mounts
the complete executable surface in process, but initially advertises only its
search tool, explicit `alwaysOn` tools and bounded policy pins:

```ts
import { createDeferredAgentToolSurface } from 'stitchkit/agent-runtime'
import { composeToolLifecycle } from 'stitchkit/tools'

const deferred = createDeferredAgentToolSurface({
  surfaces: {
    member: { services: memberServices, runtimeTools, alwaysOn: ['ask_user'] },
    broadcast: { services: broadcastServices, runtimeTools },
  },
  selectSurface: ({ context }) => context.mode,
  pins: ({ context }) => context.skillTools,
  search: {
    name: 'tool_search',
    maxQueryBytes: 1_024,
    maxResults: 8,
    maxResultBytes: 8_192,
    select: ({ query, manifest }) => rankCatalog(query, manifest),
  },
  activation: {
    maxSelectedTools: 8,
    maxActiveTools: 16,
    maxSchemaBytes: 32_768,
  },
  observe: event => recordDeferredToolEvidence(event),
})

const runtime = createAgentRuntime({
  // protocol, store, models and prompt...
  tools: runContext => deferred.mount(runContext, {
    context: runContext.context,
    access: { gate: composeToolLifecycle(authLifecycle, runContext.toolFenceLifecycle) },
  }),
  loop: {
    prepareStep: deferred.prepareStep(applicationPrepareStep),
    repairToolCall: deferred.repairToolCall(applicationRepairToolCall),
  },
})
```

The built-in selector deterministically ranks exact name, prefix/token and
description matches. A custom async selector returns names only; unknown and
duplicate output is removed against the local canonical manifest. `select` only
ranks candidates and is not an access check: an inactive tool in the current
catalog can still be activated by exact name past `select`, so access is
governed by `surfaces` membership and the tool `lifecycle`. Search never
executes the selected operation and never returns its schema. A later provider
step receives the real selected tools by name, so their direct lifecycle,
fencing, hooks, errors and `present.agent` output remain unchanged.

Selection is a versioned receipt in the ordinary durable tool-result history.
Each step replays valid same-run receipts in chronological order, accumulating
selected tools in append-only insertion order and preserving `activeTools` order
on the provider wire (`[search, ...alwaysOn, ...pins, ...selected]`) so prompt
cache prefixes stay stable across steps. Re-searching or invoking an already
active tool refreshes its recency without moving its wire position; `NO_MATCH`
and `SELECTION_REFUSED` receipts keep existing selections active. When admitting
a new tool would exceed `maxSelectedTools`, `maxActiveTools`, or
`maxSchemaBytes`, previously admitted tools from earlier steps are evicted
deterministically by least-recently-used order (tie-break: earliest insertion).
Parallel searches in one step merge in call order without evicting each other.
On Anthropic a found tool is declared with `defer_loading` and the search result carries its
`tool_reference`, so finding one changes neither `tools` as the model sees it nor earlier thinking;
an evicted tool stops executing but its definition stays in the context with that result.
Recovery reconstructs the exact accumulated working set, while a different run
or finite surface cannot inherit it. Known inactive calls take a
recoverable `SEARCH_REQUIRED` search round; unknown names still fail. Inactive-call
repair is the hook `deferred.repairToolCall(applicationRepairToolCall?)` returns, passed as
`loop.repairToolCall` (runtime) or `repairToolCall` (`completeText` / `streamComplete`); the
application's hook runs first. Nothing is attached to the mounted tools, so spreading them or a
tool, or merging two surfaces' mounts, keeps repair exact: two surfaces compose as
`first.repairToolCall(second.repairToolCall())`, each repairing only its own catalog. The
runtime marks that round with `reason: 'inactive_call'` beside the exact tool
name. The field is the runtime's to write; a model that sets it anyway gets
the same `SEARCH_REQUIRED` answer with an exact name, and with a query in words
the field is ignored and the query is ranked as usual.

Every ceiling is required. `maxSchemaBytes` measures UTF-8 bytes over canonical
name, description and presentation schema. The options that shape how inputs are
advertised — `extend`, `flattenUnionInput`, `inputRecursionDepth`, `inputNestingDepth` — are set on
`createDeferredAgentToolSurface`, not on `mount`, so the manifest the selector
ranks and the ceilings measure is the one the model receives; a `mount` that
names one is refused. It is useful for before/after
comparison, but provider serialization and tokenization differ: use existing
provider-reported input usage and cost to decide whether the extra search round
is beneficial. Controller evidence intentionally omits query text, prompts,
arguments and application context, and reports `evictedTools` alongside active
and selected counts. → ADR 0129, ADR 0360, ADR 0361.

### Published headless harness and structured runner

`stitchkit/agent-runtime/harness` publishes the instruction-aware composition over
`createAgentRuntime`. `createHeadlessAgentHarness` accepts the existing protocol and store,
caller-provided model resolution, optional per-run rules and skills loading (`instructions`),
direct tools, and a prompt-budget callback. Missing required rules or invalid files fail with
`AgentInstructionError` (naming the path and reason) before any model request is issued.

`loadAgentInstructions` reads caller-declared absolute rule files and skill directories fresh
once per run (`rules` and `skills`, each `{ path, optional? }`, plus `limits`). Within a run the
loaded snapshot is fixed: `revision` digests the rules and catalog, while `rules`, `catalog`,
`skipped` (non-skill folders without `SKILL.md`), and `opened()` expose audit-safe metadata
without body text. Skills enter the prompt as name/description catalog entries; the `read_skill`
runtime tool opens `SKILL.md` first and then relative files inside that skill folder, returning
only a receipt (`path`, `sha256`, `bytes`, `revision`, `files`) while injecting the body into the
second (`step`) system message on the next step. `systemMessages()` places the cache breakpoint
(`cacheControl: { type: 'ephemeral' }` by default) between the stable rules/catalog block and the
step block so opening a skill never invalidates the cached prefix. `createHeadlessAgentHarness`
also persists opened skills in a durable conversation state slot and restores them through
`restore()` on subsequent runs—even after compaction removes the original `read_skill` tool call—
while reporting any deleted skills in `AgentHarnessProfileEvent.instructions.missing`. When
`instructions` is configured, the harness rebuilds the two system blocks before each subsequent
step so newly opened skills take effect immediately; as a result, an `instructions` override
returned by the application's `loop.prepareStep` applies to that single step rather than carrying
forward to later steps as it does on a bare `createAgentRuntime`. Continuation instructions
returned by `protocol.acceptTerminal` (`{ action: 'continue', instructions }`) are passed through
untouched on their step. See [ADR 0412](../decisions/0412-agent-instructions-load-per-run-and-survive-compaction.md).

Each run may resolve a different provider adapter without changing the harness. The
`profile-applied` observation records the actual `AgentModelDescriptor`, resource kind/name/
provenance and sorted direct tool names; it intentionally contains no resource text, prompts,
arguments or credentials. Observer failure never changes the canonical run outcome.

[`packages/core/examples/agent-runtime/headless-agent-runner.ts`](../../packages/core/examples/agent-runtime/headless-agent-runner.ts)
is a reference structured control loop for `submit`, `interrupt`, `snapshot` and bounded `close`.
It starts no process and chooses no framing, authentication or transport. Importing either example
has no side effect; an external supervisor owns process placement and restart.

| Concern | Public StitchKit composition | Boundary |
| --- | --- | --- |
| execution loop | `createAgentRuntime` | already available; do not copy a second loop |
| model choice | `defineModelRegistry` and `models.resolve` | provider credentials/discovery stay application-owned |
| resources | `createHeadlessAgentHarness` → `composeAgentPrompt` | paths, trust, precedence and watching stay application-owned |
| tools | `mountAgentTools` + `createAgentToolFenceLifecycle` | auth and domain effects stay application-owned |
| follow-up | `runs.inputPolicy: 'queue'` | durable FIFO after the current run |
| interrupt | `interrupt` or `interrupt-next` | `interrupt-next` terminates the active run and gives the new durable admission next priority |
| recovery | `runtime.recover` + `scanRecoverable` | replay safety and context reconstruction are explicit callbacks |
| reconnect | canonical snapshot + `advanceAgentMultiSessionCursor` | conversation/run-scoped gaps require resync |
| persistence | memory reference, public driver, or SQLite leaf | product rows/outbox remain outside the runtime store |
| executable lifecycle | structured runner example | framing, auth, process placement, restart and OS isolation stay host-owned |

`createAgentHarnessControlServer` adds transport-neutral correlated requests, shared observers and
concurrent `access: 'control'` attachments per conversation (while keeping `'observe'` attachments
read-only with `LEASE_REQUIRED`). `close()` on a connection detaches only that
client; it never closes the harness. A request the harness rejects answers `REQUEST_REJECTED`; its
cause goes to the config's `onError` (else `console.error`), never to the client. Normal `event` delivery stays serialized. A bounded slow
consumer is detached and receives `resync-required` through the required synchronous
`onOverflow` callback; that callback closes/aborts the underlying transport, which then reconnects
and requests a fresh snapshot. It never writes a second frame concurrently with a blocked
`deliver`. Browser code uses `createAgentControlView`,
`reduceAgentControlSnapshot` and `reduceAgentControlEvent`; the reducer owns no renderer and marks a
conversation `resyncRequired` after a transient sequence gap.

Configure `loop.toolApproval` for the runtime's native approval policy and
`loop.toolApprovalSecret` to bind exact requests with WebCrypto HMAC-SHA256 signatures. A request
is stored on the terminal assistant before any effect. `pendingApprovals()` derives unresolved
requests from canonical messages; `respondToApproval()` writes one tool-role approval response and
queues a successor. The native loop revalidates the signature/tool call/input once before any
retry attempts and before the original direct tool reaches its existing fence. Reconnect and SQLite
reopen require no promise registry. Remembered policy and a stronger cross-crash exactly-once
guarantee remain application concerns.

Approval requests suspend a call; they do not settle its result. History carries exact call and
approval identity across assistant/tool records, so an approved result can precede the next signed
request in a successor run. Automatic decisions follow the same chronology. Unknown/duplicate
responses and results with a different call or tool name are invalid; dropping an invalid active
approval input fails the run with a private diagnostic rather than starting a fresh model turn.

`stitchkit/agent-runtime/coding-tools` returns ordinary direct runtime tools named `read_file`,
`write_file`, `edit_file`, `list_directory`, `glob`, `search_files`, `run_command` and optional
`read_output`. Every call passes a required host authorization callback. An optional async/sync
`authorizePath({ path })` is the one operation-independent policy for direct file access and
discovery: direct read/write/edit refuses a denied path, while listing, glob and search omit it.
Denial is recursive on every surface — direct access asks about each named ancestor and the file,
outermost first, stopping at the first refusal; discovery rooted at `.` also asks about `.`.
Thus denying `credentials` denies everything
under it. The comparison is segment-wise, so it does not deny `credentials-backup`, and a path of
depth N costs N questions for direct access. Directory decisions happen before descent; file decisions and
`search_files.include` happen before opening content. Incompatible glob directory prefixes are
pruned before policy or directory opens. Requested paths use `/`: a backslash is
refused rather than normalised, because the workspace walk reads it as a separator and every
authorization callback would otherwise be asked about a different decomposition than the one opened. File paths are relative, bounded and contained after
descriptor-relative resolution: each ancestor is opened without following symlinks. Reads and edits
stay pinned through authorization; `write_file` plans before it and opens the parent after, because
the parent it creates does not exist yet. Reads revalidate the pinned file identity;
writes and patches revalidate the pinned parent identity; search and resource discovery descend
only through opened directories. Every filesystem tool selects its root capability before operation or path authorization and retains
that identity if a callback replaces the root path or configured alias. On Linux the ordinary
command launcher spawns the command with the pinned directory's `/proc` descriptor link as its cwd;
on macOS it inherits the pinned cwd through an isolated guard — one short-lived guard process per
command, tens of milliseconds, outside `shellTimeoutMs`, which counts from the command's start. The
application process never changes cwd. Where
contained descriptors are unavailable (Windows), `run_command` accepts a cwd whose realpath is
that same name under the root — a symlink segment refuses there too — and checks the directory's
identity again immediately before launch, after every host decision.
A custom sandbox launcher owns atomic cwd capture at its pathname handoff; the SDK refuses a
changed identity after policy/prepare and immediately before that handoff. A path that changed
during direct-access authorization refuses with `CONFLICT`.
A path spelled differently from the name stored on disk refuses before any policy reads it, so on a
case-insensitive volume a rule on `credentials` cannot be passed by asking for `CREDENTIALS`.
NUL bytes are refused before either host policy sees a path.
Reads and edits open file candidates without blocking on special files, then require a regular
file. A writerless FIFO therefore refuses instead of occupying a filesystem worker. `write_file`
supplies the exact missing-directory plan as `createsDirectories` to host authorization; the
descriptor walk may create only those entries. An ancestor that disappears after approval refuses
with `CONFLICT`, without expanding that plan. Linux traverses `/proc/self/fd`; macOS uses the package's
architecture-specific Node-API `openat` backend. Unsupported platforms, including FreeBSD until a
real backend is qualified, fail closed. The package needs no install-time compiler or script.
Other platforms fail these filesystem operations closed because Node exposes no equivalent
portable directory-handle-relative API. Writes/edits reject symlink targets, content is strict
UTF-8 and retained bytes are finite. Shell accepts a finite alias mapped by the host to an absolute executable plus an
argument array — never a shell command string — and uses only the explicitly supplied environment.
Arguments, output and time are bounded, while cancellation terminates the child. The configured
root and cwd are path boundaries, not a security sandbox: isolate the process when an executable
must not access the rest of the machine. Path admission does not constrain `run_command`; an
executable requires process isolation for that guarantee. → ADR 0172

`createAgentCodingTools` also accepts `writeHooks` (`beforeWrite` / `afterWrite`, one hook or an
array) that run under the per-path lock around `write_file` and non-dry-run `edit_file`. Throwing
from `beforeWrite` aborts the write before disk changes; returning `{ diagnostics }` from
`afterWrite` attaches plain-text feedback directly to the tool output. Compose
`createAgentFileCheckpoints({ store, recoveryRoot })` (via `checkpoints.writeHooks(identity, root)`)
for durable, crash-safe file undo over an application-owned `AgentFileCheckpointStore`, alongside
`createTypeScriptDiagnosticsHook()` for immediate post-write compiler diagnostics on `.ts`/`.tsx`
edits. File checkpoints explicitly disclose `coverage: 'write_file/edit_file'` (shell commands are
not tracked or reverted), refuse reverting files edited after the agent or staged in the Git index
by name, remove newly created files, and restore deleted files with their original permission bits.

An absolute path is still refused. When it is inside the canonical workspace root, the refusal
includes the exact workspace-relative `recoveryPath`; an absolute path outside the root has no
suggested replacement. Applying the suggestion still passes the same descriptor-relative
containment and symlink checks.

`edit_file` replaces one exact snippet. It inserts `newText` literally in both single and
`replaceAll` modes, including JavaScript replacement tokens such as `$$`, `$&`, `` $` `` and `$'`.
`oldText` is itself the freshness guard for the region it changes, so the digest is the optional `expectedSha256` and an edit is one call; pass the digest
`read_file` returned when you want the whole-file guarantee, and read the `sha256` it returns to
chain the next edit without re-reading. The read, the occurrence count and the construction of the
new content all happen inside one per-target lock, so two concurrent edits of different snippets in
one file cannot each build a file from the same base and have the second erase the first — the lock
is process-local, which covers many agents in one process and not two processes over one workspace.
It authorizes the exact replacement count, result digest and byte size, and deliberately does not
claim multi-file atomicity.

`write_file` creates missing parent directories inside the root and names them in
`createdDirectories`; the walk that finds them runs before authorization and reports them in the
authorization payload, so no directory is created before a host approves it.

**Every ordinary outcome is a refusal a model can act on** — a missing file is `NOT_FOUND`, an
existing file without `overwrite` is `CONFLICT`, an ambiguous snippet is `CONFLICT` carrying its
occurrence count, a path outside the root is `FORBIDDEN`, an unknown spilled-output reference is
`SPILL_REFERENCE_UNKNOWN` — each with a `hint` naming the next move.
Host-level causes stay scrubbed to `INTERNAL_SERVER_ERROR` and name nothing outside the workspace.
Every refusal code is a member of `STITCH_ERROR_STATUS`, so its status survives an envelope that
crosses a process boundary and is rebuilt from the wire.
→ ADR 0139

`list_directory` marks excluded directories rather than hiding them, and `glob` reports
`skippedDirectories` beside its matches: an empty result from a tree whose files all live under an
excluded directory is not "no files", and a model told only "nothing found" concludes the wrong
thing. `search_files` takes `regex`, `context` lines and an anchored `include` pattern matched
against the whole workspace-relative path. `*` does not cross `/`, so files in subdirectories need
`**/`; `scannedFiles` counts files admitted by both that filter and host authorization that reached
comparison. One finite glob automaton matches files and prunes incompatible directory prefixes;
`glob` also confines its walk to the requested path. A `hint` can explain include filtering or
pruning, without counting files below unopened directories.

Search processes one file at a time. List, glob and search share directory, entry, serialized-output,
timeout and cancellation budgets, including canonical spelling checks before path authorization.
`list_directory` caps raw enumeration at the smaller of `maxListEntries` and `maxSearchEntries`;
its coverage scope lists symlinks while glob/search skip them. Glob patterns are limited to 4,096
UTF-16 units. A scoped glob measures depth from its requested base directory. In addition to `maxSearchFiles` (10,000), `maxSearchDepth`
(32), `maxSearchResults` (100) and `maxReadBytes` (262,144), hosts can configure
`maxSearchDirectories` (1,000 directory-open attempts, root included), `maxSearchEntries`
(20,000 entries observed by bounded readers), `maxSearchBytes` (16,777,216 aggregate content
bytes, including rejected UTF-8), `maxSearchOutputBytes` (65,536 bytes for the entire serialized
UTF-8 JSON, minimum 1,024) and `searchTimeoutMs` (5,000). An input whose minimum coverage
envelope cannot fit the output ceiling refuses before filesystem access. Directory readers cap
enumeration before materialization and sorting; reaching an entry or result ceiling is
conservatively partial, without reading a lookahead entry or match.

`list_directory`, `glob` and `search_files` return `coverage.complete` and `coverage.reasons`
to distinguish full empty results from partial work. Glob `resultTruncated` conservatively marks
the result ceiling even when no extra match was read.
Coverage names the include/exclusion/symlink scope, directory and entry counters, actual content
bytes and elapsed milliseconds. Limits, cancellation, denial, unreadable files and oversized
lines are explicit reasons. `errors` names only a workspace-relative path, operation and safe code;
`errorsTruncated` and `deniedTruncated` report shortened diagnostics. Excluded directories and
symlinks are outside the declared search scope. The caller's signal and deadline reach host
authorization, file reads and traversal; CPU checkpoints and asynchronous races stop further work.
Late opened handles are closed, while already-running kernel calls may finish later. Directory
enumeration and glob matching have internal checkpoints; cancellation stops their producer loops.
Host policy and visitor exceptions propagate to error hooks with their original cause, rather
than becoming filesystem diagnostics. Diagnostic byte admission is linear and checks the deadline
even for an empty result.

Regex searches use JavaScript `RegExp` syntax without flags — groups, alternation, classes,
anchors, `\b`, quantifiers and `(?ims-ims:…)` modifiers — with bounded cost per line. A line
whose backtracking work (paths × longest path × line length × (number of groups + 1), every
repetition capped at the line length beyond the iterations it requires) stays within 2^24 steps runs on the native engine, so ordinary `.*` searches over code
lines keep native speed and the deadline is observed between lines; any other line runs on a
cached linear automaton, so `(a+)+$` on a long line costs the same as `a+` and the deadline is
observed inside the line. Backreferences and
lookaround refuse before I/O; lines over 8,192 UTF-8 bytes are skipped with incomplete coverage.
Literal queries allow up to 8,192 UTF-16 units and include patterns up to 4,096.

With an optional `AgentCodingArtifactStore`, shell output beyond the inline
preview continues into an opaque bounded artifact and `read_output` reads slices without
exposing a host path. Without a store, the previous finite output-limit behavior is unchanged.

`run_command` treats every invocation as finite. `shellTimeoutMs` bounds normal execution and
`shellTerminationGraceMs` bounds settlement after timeout, caller cancellation, output overflow or
parent exit. POSIX hosts launch a dedicated process group and kill every descendant remaining in
that group; a process that deliberately escapes the group is outside the guarantee. Node's
portable Windows child-process API cannot kill a complete descendant tree without invoking a
second host executable, so Windows kills the direct child, destroys retained pipes at the grace
deadline and makes no descendant-cleanup claim. A signal already aborted before execution returns
`cancelled` without spawning.

Coding commands compose the shared native execution owner. Artifact retention and UTF-8
previews remain coding-tool policy; normal leader exit still forcibly stops remaining POSIX
group members before draining. A structural sandbox launcher uses the same settlement owner
with a finite output queue. Sandbox shutdown waits for actual owned completion and surfaces
cleanup refusal rather than treating it as successful teardown.

One `loadAgentInstructions` call produces one immutable snapshot for its run: `SKILL.md` reads
always serve the snapshot's text and digest, while relative files inside a skill folder are read
fresh from disk with their exact `sha256` and cached for the rest of the run. Symlinks staying
inside the skill folder are permitted; symlinks escaping the folder, `..` traversal, and hidden
files are refused loudly with `AgentInstructionError` naming the offending path.

Runtime events preserve reasoning/text/tool lifecycle order. Durable admission,
checkpoint, run-state and terminal events carry stable identities; transient
deltas carry one runtime epoch and monotonic sequence. On a transient gap,
reload the canonical snapshot and resume from the durable record instead of
persisting deltas as a second history.

Prompt `contextWindow` budgeting is a pre-request decision over the assembled
context. `AgentRun.usage` is cumulative measured/provider-reported execution
evidence across attempts and compaction. They answer different questions and
must not be substituted for each other. TTFT and throughput require timestamps
from the actual provider stream plus a provider-reported or tokenizer-measured
token count; character counts cannot produce exact token or throughput figures.

`recordIds` is optional. Supply stable application record IDs when an accepted-response transport must
return durable placeholders before the run finishes. `ticket.admission` resolves after the store
acceptance CAS and reports the canonical committed `input`, assigned `run`, a typed `pending`
assistant projection, compatibility IDs and snapshot version.
Those assigned IDs can differ from the proposal when an input coalesces into an existing queued
successor. Reuse the same `inputMessageId` for retries carrying the same idempotency key; input
identity is caller-stable, while the receipt reports the run/assistant identities that assignment
may change. Await `admission` first on the immediate accepted-response path. `ticket.accepted`
remains the signal-only compatibility surface and additionally waits for admission publication.

The in-memory store is a reference adapter and has process-local durability
only. Production applications normally call `createAgentRuntimeStore()` and
provide one database transaction driver. Its `transaction` owns the retry of a
serialization conflict, wherever the database reports it: on a statement or on
`COMMIT`, which some clients surface in a different shape. Pass
`commitConflict: { arm }` to `runAgentStoreConformance` to prove it (a single-writer
engine declares `{ impossible: 'single-writer' }` instead):

```ts
const store = createAgentRuntimeStore({
  transaction: (work, options) =>
    options?.access === 'read'
      ? db.readTransaction(tx => work(tx))
      : db.writeTransaction(tx => work(tx)),
  head: {
    load: (tx, conversationId) => loadRuntimeHead(tx, conversationId),
    compareAndSwap: (tx, operation) => casRuntimeHead(tx, operation),
  },
  runs: {
    load: (tx, identity) => loadRun(tx, identity),
    loadByAssistantMessageId: (tx, identity) => loadRunByAssistant(tx, identity),
    loadMany: (tx, identities) => loadRuns(tx, identities),
    listActive: (tx, conversationId) => listActiveRuns(tx, conversationId),
    save: (tx, record) => saveRun(tx, record),
  },
  admissions: {
    load: (tx, identity) => loadAdmission(tx, identity),
    loadByInputMessageId: (tx, identity) => loadAdmissionByInput(tx, identity),
    create: (tx, receipt) => createAdmission(tx, receipt),
  },
  seeds: {
    load: (tx, identity) => loadSeedReceipt(tx, identity),
    create: (tx, receipt) => createSeedReceipt(tx, receipt),
  },
  history: {
    load: (tx, conversationId) => loadCanonicalMessages(tx, conversationId),
    hasMessage: (tx, identity) => hasAnyMessage(tx, identity), // compacted rows too
    apply: (tx, mutation) => applyCanonicalHistoryMutation(tx, mutation),
    restore: (tx, baseline) => restoreBaseline(tx, baseline), // optional
  },
  events: {
    append: (tx, event) => appendEvent(tx, event),
    list: (tx, page) => listEvents(tx, page),
    find: (tx, identity) => findEvent(tx, identity), // a unique index on the event id
  },
  archive: { export: exportCompanions, import: importCompanions }, // optional
  scanRecoverable: page => scanRecoverableRuns(page),
})

await runAgentStoreConformance({
  createStore: () => store,
  capabilities: { branch: true, planBranch: true, archive: true, historyRestore: true },
  commitConflict: { arm: () => db.failNextCommitWithSerializationError() },
})
```

`archive` and `history.restore` are the driver's optional members, and
`store.capabilities` (`{ archive, historyRestore, purge }`) says which this one
has. A store without `archive` refuses an archive carrying spills or companion
projections, and a branch source carrying spills; one without `history.restore`
refuses a compacted baseline. Each refusal is an
`AgentStoreUnsupportedCapabilityError` naming the `capability`, thrown before
anything is written — never a silent drop of spills or a compacted row brought
back as active history. The conformance kit compares the declared `capabilities`
with `store.capabilities` and proves each by behaviour.

Prompt budgeting keeps reservation deficits signed. If instructions,
`reservedOutput`, tool schemas, attachments and provider overhead already exceed
`contextWindow`, `composeAgentPrompt` returns `contextDecision: 'oversized'`
and a negative `availableHistoryTokens` even when history is empty. A `compact`
policy is returned only when removing history could actually make the prompt
fit. Exact equality (including a zero window with zero reservations/history)
fits; any unavailable component keeps the decision `unavailable`.

The same opaque `tx` reaches head, run, admission and history callbacks. The adapter maps rows
and supplies atomicity; StitchKit owns transition validation and revision
arithmetic. The executable reference is
[`examples/agent-store-prisma/adapter.ts`](../../examples/agent-store-prisma/adapter.ts).
`compareAndSwap` returns either `{ outcome: 'applied' }` or
`{ outcome: 'conflict', actualVersion }`. Decide that outcome by reading the
version, comparing it and then writing unconditionally — inside the transaction
the adapter supplies, that is atomic. A conditional upsert is the shorter thing
to write and it is wrong twice: `ON CONFLICT ... WHERE` guards the update branch
only, so the first write to a conversation applies whatever `expectedVersion` it
was given, and the affected-row count that would report the outcome is the
driver's, which need not be the rows the statement moved. The head contains only
schema version, conversation identity and monotonic version. Runs and admission receipts are normalized records;
recovery queries active run states directly instead of maintaining a second projection.
An admission receipt retains its canonical input, and a terminal run retains its canonical
assistant, so physical product-history compaction cannot break idempotent retries.

### Built-in SQLite persistence

Use the runtime-specific leaf; the neutral agent runtime never imports either
SQLite built-in:

```ts
// Bun
import { createBunSqliteAgentRuntimeStore } from 'stitchkit/agent-runtime/sqlite/bun'

const sqlite = createBunSqliteAgentRuntimeStore({ filename: './agent-runtime.sqlite' })
const runtime = createAgentRuntime({ ...config, store: sqlite.store })

await runtime.close()
await sqlite.close()
```

```ts
// Node 22.5+
import { createNodeSqliteAgentRuntimeStore } from 'stitchkit/agent-runtime/sqlite/node'

const sqlite = createNodeSqliteAgentRuntimeStore({ filename: './agent-runtime.sqlite' })
```

Initialization creates only `stitchkit_agent_runtime_*` tables and records
schema version 2 in `stitchkit_agent_runtime_meta`; it does not use
`PRAGMA user_version` or mutate application tables. An unknown schema version or
unversioned partial StitchKit schema is refused. The connection is owned by the
returned handle and closes only after accepted operations drain.

Each handle serializes its transactions. Separate connections use
`busy_timeout = 0`: a competing synchronous writer fails promptly with
SQLite's lock error, so an awaited transaction can resume and commit or roll
back. Retry that explicit error with an application-owned bounded policy; do
not configure a blocking busy timeout on the same JavaScript thread.

Aggregate reads and catalog pages use `BEGIN`, so a WAL writer may remain active
while the reader sees one committed snapshot. Mutations and purge use
`BEGIN IMMEDIATE`: they reserve the writer slot before reading state for CAS and
never attempt a deferred read-to-write upgrade. A custom driver may inspect the
additive `transaction` option `{ access: 'read' }`; ignoring it preserves the
previous write-safe behavior.

The adapter proves canonical durability across reopen and process restart. It
does not make external tool effects exactly once, join application projections
atomically or replace an application outbox. If a product row must commit with
an agent transition, implement `AgentRuntimeStoreDriver` over the application's
own transaction boundary instead.

Opening a version 1 store migrates it in one transaction, forward only — back
the file up first, a 0.85.x package refuses a migrated file. Existing
normalized state becomes one `runtime/baseline` event per conversation, dated
when the migration ran and carrying `asOf` for the last message it describes;
search and projections address that pre-migration history as one snapshot at
`seq 1`. New transitions continue the monotonic conversation sequence. Version
2 requires SQLite FTS5 because event search is an advertised capability, so a
build without FTS5 is a startup error (`requires FTS5 support`) rather than an
empty search result; check with
`SELECT sqlite_compileoption_used('ENABLE_FTS5')`.

The handle returned by `createBunSqliteAgentRuntimeStore` /
`createNodeSqliteAgentRuntimeStore` is `{ store, conversations, host, optimizeSearchIndex, close }`.
`host` is where the companions keep their rows — `createAgentProjectionStore`,
`createAgentSpillStore`, `createAgentChildManager`,
`createAgentScheduleService` and `createAgentEventSearch` take it (the child
manager and the projection store `{ store, host }`). `host.transaction(conversationId, work)`
is one write transaction of the store: it refuses a purged conversation, and
the companion's row and its event commit together or not at all.
`host.read(work)` is a read transaction. Companions exist on the SQLite and
Postgres stores; the memory store and a hand-written driver have none. The
event search uses FTS5 on SQLite and a `tsvector` index on Postgres. Purging a
conversation with events or redacting expired `provider/payload` rows runs one
bounded incremental FTS5 `'merge'` step in the same transaction so delete
tombstones do not accumulate across purges. Call `optimizeSearchIndex()` for a
full FTS5 `'optimize'` or `optimizeSearchIndex({ maxPages })` to advance
incremental merges in bounded steps until `{ done: true }`.

### On Postgres

`stitchkit/agent-runtime/postgres` is the same store on Postgres, over the
application's own client:

```ts
import { SQL } from 'bun'
import { createPostgresAgentRuntimeStore } from 'stitchkit/agent-runtime/postgres'

const sql = new SQL(process.env.DATABASE_URL)
const { store, conversations, host } = createPostgresAgentRuntimeStore<SQL>({
  transaction: (work) => sql.begin((tx) => work(tx)),
  query: (tx, text, parameters) => tx.unsafe(text, [...parameters]),
})
```

With Prisma, `transaction: (work) => prisma.$transaction(work)` and
`query: (tx, text, parameters) => tx.$queryRawUnsafe(text, ...parameters)`.

The store owns its transactions, unlike the sync store, which writes inside
the application's transaction so a change commits with the application's own
rows. Every write runs SERIALIZABLE, and a serialization conflict — on any
statement, or on `COMMIT` — is cured only by running the whole unit again,
which only the code that opened the transaction can do. So `transaction` must
open a fresh transaction on every call, and the store's isolation statement is
the first in it; a transaction the application already used is refused in
words. Retrying is the driver's duty: `withStoreRetries` around a store call
does not replace it.

### In application-owned tables

When an application already stores conversations in its own message table
(with foreign keys, UI projections or triggers) and cannot switch to the
framework-owned Postgres tables without migrating data, build the driver over
the application's own tables with `createTableAgentRuntimeStore`,
`createTableAgentHistory` and `createAgentStoreTransactionRunner` from
`stitchkit/agent-runtime` (plus `isRetryablePostgresConflict` from
`stitchkit/agent-runtime/postgres`):

- **`createAgentStoreTransactionRunner`** wraps any client's transaction opener
  (`prisma.$transaction`, `sql.begin`, Drizzle) with bounded jittered conflict
  retries (`maxAttempts`, `firstPauseMs`, `lastPauseMs`, `isRetryable`,
  `onRetriesExhausted`) and an optional per-conversation write lock
  (`lockConversation`, such as `pg_advisory_xact_lock` under `READ COMMITTED`)
  deduplicated once per `(transaction, conversationId)` and skipped on
  `{ access: 'read' }` snapshots.
- **`createTableAgentHistory`** owns mutation validation, reverse-order seed
  prepending, idempotent settled inserts ahead of an anchor (`'shift-prefix-down'`
  for autoincrement `seq` columns or `'shift-suffix-up'` for nullable position
  columns), compaction range verification and optional compacted-row lookup
  (`hasCompactedMessage`) for tables that delete compacted rows.
- **`createTableAgentRuntimeStore` / `createTableAgentRuntimeStoreDriver`**
  wire `head`, `runs`, `admissions`, `seeds`, `events`, `history` and cursor
  recovery with schema validation, duplicate event detection, automatic
  conversion of concurrent sequence collisions into retryable
  `AgentStoreSeqConflictError`, optional text-column codecs
  (`base64UrlAgentRecordIdCodec`, `base64UrlAgentPayloadCodec`,
  `jsonStringAgentPayloadCodec`) and `deriveAgentMessageStatus`.
- **`runAgentStoreConformance`** in `stitchkit/agent-runtime/testing` now also
  verifies concurrent writers targeting the same conversation (zero lost
  inputs, aligned run/history order and contiguous event sequences) alongside
  commit-conflict retry, fencing, compaction and recovery.

The schema is versioned and created on first use under an advisory lock, so
processes starting at once agree on it; a schema of another version or with
tables missing is refused, not repaired. When migrations own the schema, pass
`createTables: false` and put `postgresAgentRuntimeStoreDdl(prefix)` in one;
the version is still checked. `prefix` (default `stitchkit_agent_runtime`)
keeps two stores in one database apart. Identifiers and timestamps are stored
as written, byte for byte, so an archive exported from Postgres imports into
SQLite and back unchanged.

`conversations.messages` pages the model's history: what compaction removed is
not in it, which is the point of compaction. A person reading back their own
conversation needs the other view, and asks for it explicitly:

```ts
const page = await conversations.messages({
  conversationId,
  limit: 50,
  direction: 'after',
  includeCompacted: true,
})
const removed = new Set(page.compacted)
```

`items` stays one sequence in the order it happened, and `compacted` names the
ids inside it that the model no longer sees — the boundary is a mark on the
conversation, not a second list. A compaction summary sits at the position of
the last message it replaced, so the block reads through and the summary
arrives after it, where it was written; in the model's history, where every
replaced message is gone, it occupies the block's place either way. Without
the flag the page is exactly what it was, `compacted`
empty. The v1 → v2 migration baseline records the same thing: the whole
sequence, with `compacted` naming what had been folded away. A file migrated
by 0.86.0 has a baseline built from the active history only — the messages
themselves are still in the store and this read reaches them, but that one
event cannot be rewritten after the fact.

### Retried provider streams

With `loop.retry` set, a provider call that fails is repeated — the call of that
step, with the request it was prepared with; earlier steps and the tools they ran
stand, and `prepareStep` is not run again. A call whose stream already carried a
provider-executed tool call or a tool result is not repeated. Subscribers see
`attempt-reset` before the repeated call's first delta and drop what the failed
call streamed; the durable draft is checkpointed after that output is cut; an
input injected into the step stays in the repeated request; and the failed call's
reported usage stays in the run's spend. `completeText` / `streamComplete` /
`completeObject` repeat the same unit: both entries run one loop of model steps. Transient events —
deltas, reasoning, `attempt-reset` — are numbered from 1 per run, counting only
what was published, so a cursor sees no gap on an ordinary stream.

### Branch or restore with a new identity

Use `store.branchConversation()` to create an independent conversation. `importConversation()`
restores the original identity and is not a fork. The built-in memory and SQLite stores and
`createAgentRuntimeStore()` expose branching; a hand-written `AgentRuntimeStore` can advertise this
optional capability. The host authorizes the caller's source/archive access and destination
creation before calling this trusted store boundary.

```ts
const copy = await sqlite.store.branchConversation({
  requestKey: 'branch-request-1',
  destinationConversationId: 'new-conversation',
  source: { kind: 'conversation', conversationId: 'original', throughRunId: 'finished-run' },
  // Required when selected history has spills: an explicit policy for this destination.
  artifactAuthorization: { operation: 'read', path: 'approved-destination-workspace' },
  // File parts your application stores: the reference you granted the destination.
  applicationFiles: [
    { reference: 'uploads/original/photo.png', destinationReference: 'uploads/new-conversation/photo.png' },
  ],
  // Your own data under names the runtime reads as references; `retain` keeps a record of the past.
  applicationKeys: [{ key: 'messageId' }, { key: 'runId', sourceIdentity: 'retain' }],
})

const restored = await sqlite.store.branchConversation({
  requestKey: 'restore-request-1',
  destinationConversationId: 'restored-as-new',
  source: { kind: 'archive', bytes: archiveBytes },
})
```

`throughRunId` selects its exact terminal/abandon event. Omit it to include the settled tip and
compaction recorded after the last run. The selected prefix must contain no queued or acquired
runs. A later active source run does not prevent branching an earlier settled prefix. A migrated
baseline has no earlier per-run event boundary; it can be copied at its settled tip.

The result is `{ outcome: 'created' | 'duplicate', receipt }`. Keep the receipt: it binds source
and destination identity, source kind, exact `sourceSeq`/`sourceVersion`, `sourceDigest`, request
fingerprint and creation time. A retry with the same destination/key and selector returns the
original receipt even after the source advances or the destination continues. Changing the
request conflicts; no existing destination is overwritten. Archive fingerprints bind the supplied
bytes. The source digest binds the selected canonical events, artifacts and reconstructed snapshot.
Run update timestamps reconstructed from events use their recorded `occurredAt`. Abandon transitions
retain the full failed assistant in the same event; a legacy archive must retain that exact assistant
in its runtime snapshot, otherwise copying refuses instead of inventing historical content or time.

A file part's `reference` belongs to whoever stored it. A spill of the archive is rekeyed with the
spills. Any other file part — an upload your input carried, a file `persistGeneratedFile` saved —
lives in your store, where the runtime can neither copy it nor grant access to it. Grant the
destination conversation access in your store first, then declare each pair in `applicationFiles`:
the branch writes your `destinationReference` and never the source address. A file part neither
spilled nor declared refuses the whole branch with `Branch contains a foreign or missing file
reference` (code `application-file-undeclared`), as does a declared reference that is also a spill or a repeated `reference` or
`destinationReference`. Declare every attachment of the supplied history, including turns after
`throughRunId`: the complete archive is validated before the prefix is chosen. The declaration is
part of the request fingerprint, so a retry with the same pairs returns the receipt and different
pairs conflict. If the branch refuses, remove the grants you made for it.

Message metadata, the input and output of your own tools and provider options are your JSON, and
the branch does not rewrite them. A key in them named like a runtime reference — `reference`,
`conversationId`, `runId`, `messageId`, `callId`, `toolCallId`, `approvalId`, `operationId`,
`artifactId` — refuses the branch, because a runtime reference there could be neither rekeyed nor
safely carried. When such a name is your data, declare it once in `applicationKeys`, and say what
a value naming the source conversation means:

- `{ key: 'messageId' }` — `sourceIdentity: 'refuse'`, the default. The value is data that never
  names the source, such as a Telegram `messageId` or a CRM `reference`; one that names the source
  conversation, anything it defines or a declared application file refuses the branch.
- `{ key: 'runId', sourceIdentity: 'retain' }` — the value may be a record of the past: the run
  that took an input, the IDs a read of your own data returned. It crosses byte for byte — the
  provider journal shows the model the same string — and never becomes a reference of the
  destination. Only the source conversation, its runs and its messages may be named so; a value
  naming a spill, an application file, a tool call or any other runtime identity still refuses,
  because what it grants crosses by its own contract.

A refusal names the key's path inside the payload (`at intake.runId`), never its value. A key is
one of the names above, declared once; the order of `applicationKeys` and `applicationFiles` is not
part of the request. A retained ID is visible to the destination's model: a tool of yours that
accepts such an ID checks it against the conversation calling the tool, as the runtime's own
tools do by taking the conversation from the run that calls them.

#### Every refusal at once, and a plan before the call

A branch reads the whole source before it answers. Everything a declaration or an authorization
lifts — an undeclared key, a source identity under a key, an undeclared attachment, spills without
`artifactAuthorization`, an event kind this runtime does not know — is collected, and the branch
refuses once with `AgentConversationBranchRefusedError`, a `TypeError` whose `refusals` lists them
all (up to 100; `omittedRefusals` counts the rest). Each refusal has a `code` and its address in
the source: the event `seq` and `eventKind`, the `messageId`, the `toolName` and the key's `path`,
never a value; an attachment refusal names the `reference` to declare. A source the branch cannot
read as what it claims to be stops it at once as one more refusal with code `integrity`, after
what was collected before it.

`store.planConversationBranch(input)` takes the same input, writes nothing and returns
`{ ready, refusals, omittedRefusals, applicationFiles, undeclaredKeys, fingerprint,
sourceArchiveDigest }`: the same list the branch would throw, every attachment reference of the
source that is not a spill — the access to grant before the call — and the keys to declare. Plan,
grant, declare, then branch; `sourceArchiveDigest` tells you whether the source you planned is the
one you branch.

```ts
const plan = await sqlite.store.planConversationBranch(request)
if (!plan.ready) {
  for (const refusal of plan.refusals)
    log(refusal.code, refusal.seq, refusal.eventKind, refusal.toolName, refusal.path ?? refusal.reference)
}
await grantAccess(plan.applicationFiles, request.destinationConversationId)
```

Identities are all defined before any value is judged, so a value naming a schedule, a child or
an idempotency key refuses the same whether the source recorded the identity before or after it.

Those declarations are for your data only. What the runtime's own capabilities wrote into the
conversation crosses by its type, with nothing to declare:

- **Model invocation ledger** (`invocations`). Its records cross as inert receipts: they keep naming
  the conversation and run that made the call, with who called, the trace, the executing process
  (host name and pid), models, usage and hashes. No ledger reader counts them as invocations of the
  branch. The encrypted payload body is not copied; the receipt keeps the artifact's id, size and
  hash, so `readPayload` on the source conversation still finds it. A branch cut at a run with
  `throughRunId` can hold that run's started record without its finished one: the ledger finishes an
  agent invocation after the run's terminal.
- **Deferred tool search.** A selection receipt follows the run it was written in, whatever you
  named the search tool. One that names no run of this conversation is your data.
- **Event search tools.** What `session_search`, `session_trace` and `session_event` were asked and
  answered is a record of what the model read and crosses as it was, including a call the tool
  refused, except that encrypted invocation payload bodies in it are removed. Addresses in it keep
  naming the source; the runtime reads spills, invocation payloads and events only through the
  conversation asking, so in the branch they resolve to nothing. A tool of yours that accepts such
  an address checks it against the conversation calling the tool.

A value that only resembles one of these — a receipt with a field of your own, another shape under
the same tool name — is your data and is judged by `applicationKeys`.

The provider journal is the record of what a model was actually sent, and a branch copies it as
evidence, unrewritten. File bytes are recorded by hash; an address your `resolveFile` returned —
a URL, a signed link — is recorded as that string and stays in the branch's journal. If such an
address must not reach the destination, resolve files to bytes.

No provider or tool runs during copying. The next ordinary runtime `submit` continues the copied
history. All engine identities and typed references are new, including repeated references to one
spill. Compacted content stays in the event history and SQLite inactive rows; the model reads the
same active summaries. A hash-only checkpoint is historical digest evidence, marked
`sourceSha256`; a later full terminal record must settle its content.

Recorded provider options and canonical reasoning/tool-call provider metadata are retained.
Provider message hashes and request references remain consistent after rekey. Metadata is
data, subject to the opaque JSON reference guard: an undocumented runtime reference key
refuses instead of carrying a source identity into the destination. Unknown message fields
and malformed request/message digests also refuse before any destination writes.

A branch grants no source authority. Terminal run owners/fences and approval signatures are
removed. State, schedules, children, retries, sandbox, approval rejection and durability facts are
retained as inert `runtime/branch-observation` records; they cannot repopulate operational state
or pending effects. Spills discard source authorization and require the explicit fresh
`artifactAuthorization`; normal destination read authorization still applies. No cached projection,
schedule row or child relation is cloned. Ordinary companion projections in the export have
`{ name, version, uptoSeq, value, updatedAt }` envelopes. Branch validates their envelopes,
unique names and checkpoints within the supplied journal, then discards their values. They are
derived application caches, including ones containing source references; their values are never
replayed as state or copied as authority. Rebuild destination projections with
`createAgentProjectionStore().advance(...)` over the destination ledger. An exact earlier
boundary never inherits a later cache value.

The store validates the complete archive before writing: contiguous events, a matching runtime
snapshot, known typed forms, reference closure, and spill bytes/digests. Unsupported provider
envelopes, encrypted invocation payloads, unknown event versions, malformed projection envelopes,
missing artifacts and undocumented reference fields in opaque JSON refuse atomically. They need
an owner-defined transfer codec; never recursively rewrite internal JSON in the application.
Third-party drivers must provide atomic write transactions and archive support for spills;
`history.restore` is required for migrated baselines with inactive rows.

### Event ledger, projections and durable capabilities

`AgentRuntimeStore` exposes bounded `readEvents`, declared `appendEvent`, canonical
`exportConversation` and empty-target `importConversation`. Runtime transitions, exact provider
requests and completed provider response identities enter the same append-only ledger. A
`provider/response` payload binds `response: { id, provider? }` to its `runId`, retry `attempt` and
`stepNumber`; `step-finished.response` projects the same object to the operator sink. The optional
upstream name comes from the `AgentModelDriver` `finish.responseProvider` field (emitted directly by
`openRouterProvider`, or supplied via `FromAiSdkModelOptions.resolveResponseProvider` for AI SDK
models) so the runtime carries the fact without learning any gateway's metadata key. The normalized
head/run/message tables remain the fast operational projection.

For `runtime/transition` payload inspection, use `AgentStoreTransitionRecordSchema` and its
inferred `AgentStoreTransitionRecord` type. A checkpoint record may hold either the full assistant
message or `{ id, status: 'streaming', sha256?, sourceSha256?, parts: number, bytes: number }`;
exactly one digest is present. Numeric `parts` counts parts; it is not an array of message parts.
`sourceSha256` preserves a branch's historical source digest. These hash-only records are
observations, not executable checkpoint inputs. `AgentStoreTransitionSchema` describes full
store mutations. Shape inspection does not replace branch's complete replay/reference validation.
Schema v4 archives written by 0.109.4 use the same journal representation.

Use `defineAgentProjection` with `createAgentProjectionStore` for a
deterministic versioned fold. Every value reports `uptoSeq`, so a caller can
distinguish current data from a projection that still has events to consume.
Changing the projection version folds from sequence one.

The built-ins are `agentSummaryProjection`, `agentUsageProjection` and
`agentOutlineProjection`; focused card, state-slot and schedule projections are
also available. `list(projection)` reads all materialized conversation rows in
one SQLite query instead of reopening their event logs.

Durable state is declared once and injected on every provider request:

```ts
const goal = defineStateSlot({
  name: 'goal',
  schema: z.object({ objective: z.string(), status: z.string() }),
})

const slots = createAgentStateSlotStore({ store: sqlite.store, definitions: [goal] })
await slots.set({
  conversationId,
  name: 'goal',
  value: { objective: 'finish migration', status: 'active' },
  actor: 'human',
})

const runtime = createAgentRuntime({ ...config, store: sqlite.store, stateSlots: [goal] })
```

Every built-in tool factory below takes the run context `tools()` receives and acts
for that run's conversation; a context no runtime issued is refused, so the tools
are built per run:

```ts
createAgentRuntime({
  ...config,
  tools: (run) =>
    mountAgentTools({
      access: { gate: run.toolFenceLifecycle },
      runtimeTools: createAgentStateTools({ state, run }),
    }),
})
```

`createAgentStateTools({ state, run })` binds `create_goal`, `update_goal`,
`get_goal` and `todo_write` to the conversation of the run it is given. Human changes call the same slot store with
`actor: 'human'`; they remain structured `state/set` facts rather than forged
chat messages.

`createAgentSpillStore` persists oversized output separately and records
its locator, hash, lifecycle and the tool call whose output it holds in the ledger. `read_output` and
`search_output` re-run both locator authorization and the originating tool
authorization before reading bytes. A reference the store does not hold is a
refusal like any other — `SPILL_REFERENCE_UNKNOWN` / 404, naming the reference
and pointing at the one the spilling command returned. The lookup is scoped by
conversation, so a reference belonging to another conversation is absent rather
than forbidden, and the refusal cannot tell a model that it exists elsewhere. The store's `conversationId`
and `runId` are the host's to name, as `root` is for the coding tools: the store also serves work outside a
run (retention `cleanup`, reading a branched copy), and the model never names a conversation, only a
reference. Inside a runtime, create it in `tools()` from the run context it receives —
`conversationId: runContext.run.conversationId, runId: runContext.run.id`. `createAgentEventSearch` returns the
exact conversation and event sequence; cross-conversation results are denied
unless `authorizeConversation` approves each target.
On the Postgres store the search keeps a `tsvector` (`simple`) per event in a
table of its own and indexes new events when a search needs them, never inside
`appendEvent`, so an event of any size is stored. It matches as SQLite does —
every word, in any order; a hyphenated word is found by its parts on both —
with two differences named in ADR 0315: diacritics are kept unless
`postgres: { diacritics: 'unaccent' }` (FTS5 removes them; `unaccent` needs the
extension and refuses without it), and the ranking and snippets come from
`ts_rank_cd` and `ts_headline` rather than `bm25` and `snippet`. `maxIndexedChars` (65 536) bounds the text indexed per
event; `maxSyncEvents` (10 000) bounds the indexing one search does — a search
further behind indexes that many and refuses with how far, and the next
continues.
`createAgentEventSearchTools({ run, search, store })` supplies `session_search`,
`session_trace` and `session_event` over the same bounded APIs, for the
conversation of the run it is given.

For credential-free failure tests, import `createFaultProviderServer` and
`createReplayAgentProvider` from `stitchkit/agent-runtime/testing`. Runtime
`loop.retry` applies an explicit `AgentRetryPolicy`: each decision is recorded
as `retry/scheduled`, each repeated call as `retry/started`, and a tool that has
run is never automatically replayed. Its `maxAttempts` is a
positive safe integer, refused otherwise when the runtime is created and when
`recordAgentRetryDecision` is given the policy (`TypeError`): `Infinity` would
retry a paid failure without end, `NaN` or `0` would silently mean never. The
Postgres store's `maxAttempts` follows the same rule.

`createAgentScheduleService` persists `at`, `after` and `every` input. It
requires `maxActivePerConversation` — the schedules one conversation may hold at
once, counted in the transaction that inserts — and `minIntervalMs`, the shortest
repeat; a request past either refuses with the limit in the message. Repeating
schedules require an explicit IANA time zone. Dispatch uses a stable
`schedule:<id>:<occurrence>` idempotency key, and restart lateness is recorded.
Resolve after durable admission; return `{ status: 'retry', reason }` for a
transient refusal or `{ status: 'terminal', reason }` to stop the entire schedule in
`failed` state. Only those two shapes are failures: any other returned value — a
queue length, a receipt — means the callback returned, so it delivered. Throws retry
too. `maxAttempts` (default 1000, about sixteen hours at the retry ceiling) bounds
one occurrence: a one-off schedule then becomes `failed`, a recurring one gives up
that occurrence (`schedule/failed` with `skipped: true` and the `nextAt` it moves
to) and keeps its cadence. A failure reason is kept to 1000 characters. Backoff is 1, 2, 4, 8, 16, 32, then 60 seconds,
capped at 60 seconds and persisted across restart. `retryAt`, `attempts` and `lastError`
show retry diagnostics; success resets them. `nextAt` and `lateByMs` retain the original
occurrence time. Recurring schedules fire once after an idle stretch and advance to the
next future slot on their original cadence.

Dispatch receives an `AbortSignal`, has a 30-second deadline and holds a unique
60-second lease. A late or cancelled attempt cannot settle or emit firing events.
Honor the signal and durably deduplicate the key: a crash after admission but before
settlement can replay delivery. This is at-least-once, not exactly-once.
Due selection is indexed, limited to 32 parallel deliveries per tick; one hung batch
can delay newly due work by at most its deadline. The service keeps one nearest-due
timer plus per-attempt deadline timers. Storage failures use a bounded recovery timer;
idle ticks do not write. SQLite v4 migration preserves due times and claims; stop older
scheduler processes before migration. See [ADR 0202](../decisions/0202-schedule-retries-preserve-occurrence-identity.md).
`createAgentScheduleTools({ service, run })` exposes the exact `schedule_after`,
`schedule_at`, `schedule_every`, `schedule_list` and `schedule_cancel` surface, bound to the
conversation of the run it is given: the model's input carries no conversation address, and
the service's limits are the only ones.

`createAgentChildManager` seeds a child from the parent's ledger through
an exact sequence, stores the graph, clamps requested limits to the parent
remainder `remainingBudget` returns (required; a dimension the model leaves out
takes it, a budget that names no limit or a spent dimension refuses), refuses a
child past `maxActiveChildren` (required; counted by the managing process, so two processes managing
one store each hold their own count) and stops budget overruns at the next step boundary as
`policy_stop`. That enforcement runs inside the child's own runtime: the host that spawns it gives the child
`loop.stopPolicies: [agentChildBudgetStopPolicy({ manager, childConversationId })]`, which
calls `recordStepUsage` at every step boundary using the resolved model's own `normalizeUsage` hook (the same path as `onStepSpend`, with no separate `cost` callback); `recordStepUsage` alone measures and decides,
and reports `enforced: false` when the deciding process holds no handle to stop; a budget stop the
host confirms records the child `stopped`, so it no longer holds a place under `maxActiveChildren`. Given to `createAgentRuntime` as `children`, the manager stops the parent's children after the parent's terminal is durable — interrupted, cancelled, timed out or shut down; a successful, policy-stopped, superseded or failed parent leaves them to the conversation (ADR 0175 carries the table); without `children` nothing cascades; an unreachable child is recorded
as `lost`, not misreported as a provider failure. Every stop — the cascade, `interruptChild`, the
cleanup of a spawn whose record failed — is asked of the host within one bound, and stops that meet on
one child while its host is answering share that one request; a stop it does not
confirm records `lost` with its `reason` (`stop-timeout`, `stop-failed`, `unreachable`). A spawn is
visible to the parent's stop from its first line: stopped before the host is asked to start the child,
`spawnChild` rejects and no child exists; stopped after, the child is stopped as soon as its handle is
held, and `spawnChild` returns the state that stop recorded. `waitChild` — and so the `subagent` tool —
resolves once a stop has recorded how the child ended, without waiting for a host that never reports. An
answer or a message that outlived the bound may still reach the host: until it settles, a second one is
refused rather than delivered twice, and one the host takes late is recorded when it lands. A message and a blocking answer are asked of
the host within the same bound: one it does not answer rejects, a blocking request stays pending to
answer again, and each parent's blocking requests queue on their own, so a silent host holds no other
parent's. A child
that finished while being stopped keeps `finished` and its result: a child leaves `spawned` or
`running` once, and each conversation journals one terminal state for it. `listChildBlocking`
returns `{ pending, unavailable }`: a live child that does not say in time what it has pending, or
whose answer fails, is listed in `unavailable`, not read as having nothing pending.
`createAgentChildTools({ manager, run })` adds `subagent`, `subagent_fork`,
`list_agents`, `send_message` and `interrupt_agent` for the parent conversation of the run it is given;
the model's input names no parent, and a child of another parent is refused. Final output stays
behind its bounded result locator.

### Per-step spend hook

`createAgentRuntime({ onStepSpend, onStepSpendError, stepSpendTimeoutMs })` delivers one validated
`AgentStepSpend & AgentRuntimeRunContext<CONTEXT>` fact for every billed model step
(`phase: 'step'`), billed retried attempt (`phase: 'abandoned-attempt'`), and compaction call
(`phase: 'compaction'`), after the `provider/response` ledger entry (which now persists `usage` in
the non-audited ledger too) is written. Step facts and `observe` `step-finished` events both carry
`finishReason`, `rawFinishReason`, `toolCallCount`, `costDetails` (`promptCostUsd`, `outputCostUsd`,
`isByok`), split `timings` (`ttftMs`, `responseTimeMs`, `toolExecutionMs`, `stepTimeMs`, plus
optional `chunkIntervalsMs` percentiles when a step streams two or more output deltas), and
`response.{id, provider, modelId, timestamp}`. The same fact feeds run totals.

`onStepSpend` is awaited up to `stepSpendTimeoutMs` (default `5_000` ms): the run does not start its
next step, or retry a discarded attempt, until the hook settles, so a slow hook adds its time to
every step. Because the provider call is already billed, a throw or timeout never fails the run; it
is isolated and reported to `onStepSpendError` and on the corresponding `step-finished`
observability event (`spendHookError: { code: 'hook_error' | 'hook_timeout', cause? }`, with `cause`
redacted unless `includeInternalCause: true`). `onStepSpendError` is awaited up to the same
`stepSpendTimeoutMs`; if it throws or times out as well, the event carries `reportFailed: true`:
it is then the only report of the failure.

The core intentionally carries no domain billing enum (`payment` / `subscription` / `key`)
([ADR 0002](../decisions/0002-generic-core.md),
[ADR 0110](../decisions/0110-a-reconciled-cost-belongs-to-the-application.md)): each
fact reports `provider: { key, upstream? }`, `usage.cost.provenance` (`provider-reported` vs
`unavailable`, never fabricated as `0`), and scope via `context` and `trace?.project`, so
applications attach their own workspace or payment-method rules to provider keys inside
`onStepSpend`.

## Durable order

`acceptInputAndAssignRun` is one atomic operation. It is followed by ownership
acquisition, revision-checked assistant checkpoints and one terminal CAS. The
process-local coordinator releases its lane only after terminal commit.

A queued admission is durable immediately, even if its predecessor is still awaiting ownership
or its first checkpoint. Snapshots expose causal turn order rather than physical append order:
the predecessor's assigned input(s) and assistant come before the successor input(s). Execution
uses the same run boundary, so neither `prompt({ snapshot })` nor default/custom history
projection can see inputs assigned to a later run. `inject` remains the explicit path that moves
a successor input into the run already in flight.

```text
input + queued run → running → execution settled → terminal CAS → successor
```

## What happens to a run when new input arrives

`runs.inputPolicy` decides. It takes five values, or a function returning one:

| policy | the run in flight | what it already produced |
|--------|-------------------|--------------------------|
| `queue` (default) | finishes first | kept |
| `inject` | continues, and answers the new input too | kept, and built on |
| `interrupt` | ends | kept, and marked as cut off |
| `interrupt-next` | ends; this input runs before ordinary queued work | kept, and marked as cut off |
| `supersede` | ends | discarded from the prompt, kept in the record |

`interrupt-next` is the explicit priority path for an urgent input. If A is
running, ordinary B is queued, and urgent C arrives, the coordinator aborts A,
waits for A to settle and then runs C before B. B keeps its durable identity and
eventually runs. Urgent inputs remain FIFO among themselves. They do not
coalesce into an ordinary pending run: that would erase the priority boundary.

`interrupt` and `supersede` differ in exactly one thing, and the question that
picks between them is **not** "was the run interrupted" but **"did anyone see
what it produced"**:

- The user pressed **stop**. The partial answer was streamed to their screen and
  they read it. It belongs in the conversation — dropping it makes the history
  lie to the model about what the human has seen. That is `interrupt`.
- A newer message **superseded** the run. Whether the partial reached anyone
  depends on the delivery surface: a token stream shows it as it is produced, a
  surface that sends nothing until the run is done never showed it at all. When
  it reached nobody, it is not part of the conversation. That is `supersede`.

**StitchKit cannot answer that question for you** — delivery belongs to the
transport, and the runtime sees an abort, not a screen. Hence a declared policy
(→ ADR 0108), and hence `inputPolicy` accepting a function, so one application
can hold two surfaces with different rules without the core learning which is
which:

```ts
runs: {
  inputPolicy: (input) =>
    protocol.parseContext(input.context).surface === 'operator' ? 'queue' : 'supersede',
}
```

`input.context` is the **raw** context here — admission runs before the runtime
parses it, so the callback narrows it itself with the protocol it already has.

A superseded run ends with `terminalReason: 'superseded'`, run state
`'superseded'` and an assistant message of status `'superseded'`. **The record
is kept** — excluded from the projection, not deleted — so an operator can see
what was thrown away, and run identity, admission receipts and the terminal CAS
keep the row they depend on. Compaction leaves it alone for the same reason: a
turn whose answer is never spoken is not a turn that may be summarised into one,
because that would both feed the discarded text to the summariser and drop the
record in `replacedMessageIds`.

It is also outside the token budget. `selectAgentHistory` removes it with reason
`'superseded'` and does not count it, so an abandoned fragment cannot push a
real turn out of a context it never occupies.

### How an interrupted turn reaches the model

An interrupted turn is projected, and says so:

```text
{ role: 'assistant', content: [
    { type: 'text', text: 'We are the team, where would you like' },
    { type: 'text', text: '[interrupted: this turn was cut off before it finished]' },
]}
```

`history.interruptedAssistant` chooses the form, and the difference between the
first two is structural rather than cosmetic. **An assistant turn in provider
history is a commitment**: the model reads its own previous turn as something it
said and stays consistent with it. A system line is context.

| value | form | right when |
|-------|------|-----------|
| `assistant-marked` (default) | assistant turn plus a marker | the human read the text |
| `system-note` | `[interrupted] partial response: …` as a system line | the fragment reached nobody |
| `omit` | not projected at all | you want it gone from the request |

There is deliberately no value that reproduces what the projection used to do,
which was to send the partial as an ordinary assistant turn and drop its
`control` marker on the way. That was the defect, not a behaviour to stay
compatible with.

`projectAgentHistoryDetailed` reports what reached the provider, including part
types that no projected content stands for:

```ts
const { decisions } = await projectAgentHistoryDetailed(snapshot.messages)
// → { messageId: 'assistant-2', action: 'projected', reason: 'projected',
//      omittedParts: ['source', 'provider'] }
// → { messageId: 'assistant-1', action: 'omitted', reason: 'superseded' }
```

`runtime.stop(key, 'supersede')` is the same decision taken by hand: the
process-local escape hatch chooses the reason, so a caller that knows the answer
was never delivered can discard it without a newer input arriving.

### An input that joins a run in flight

`inject` is right when the new input **refines** rather than redirects, and the
steps already taken are still worth something: *"summarise this thread… actually,
in bullet points"* should not throw away the reading the first message paid for.

What happens:

1. The input is admitted exactly like any other — a committed user message and a
   **queued run**, durable before anything else happens.
2. At the running loop's next step boundary, that input joins its prompt. Only
   that input: an unrelated queued submission is never carried in.
3. When the run finishes, its terminal commit — **one transaction** — records
   the input as one the run answered and settles the queued successor with
   `terminalReason: 'absorbed'` and `absorbedIntoRunId` naming the run that
   answered it. Every ticket for that successor resolves to the same answer.

Nothing durable happens between 1 and 3, and that is the design (→ ADR 0113).
A run that crashes, is closed, or is interrupted after taking an input on
commits no absorption at all, so what is left behind is an ordinary queued
successor — the state every other policy already produces and recovery already
handles. **There is no ordering in which an accepted input becomes
unanswerable.** Only a run that *completes* may absorb; an interrupted one took
the input into its prompt and then stopped, and does not get to say it answered
it.

An absorbed run has **no assistant message of its own** — it produced none, and
writing an empty one would be a record claiming otherwise. Its answer is
reachable through `absorbedIntoRunId`, and the store follows that pointer itself
when a submission arrives on the absorbed run's idempotency key, so a retry
after a restart returns the answer rather than an empty terminal record.

It does publish one more `run-state` event, carrying `'superseded'`. It never
enters the run executor, so that event is the only thing that tells a delivery
surface following its `runId` that it is no longer queued.

With `coalescePending`, one successor can carry several inputs, and an
absorption covers a successor **whole or not at all** — a partial one would
leave a terminal run with inputs nobody answered. Inputs that coalesce before
the absorbing run's last step boundary join the same absorption. One that
arrives after it cancels the absorption: the successor then answers all of its
inputs itself, and the absorbing run has answered one of them too. A duplicate
answer, never a missing one.

(0.63.0 shipped a version of this that committed the absorption at the step
boundary, before the answer existed, and it was withdrawn in 0.65.0. ADR 0113
records what that ordering broke.)

With `runs.coalescePending: true`, a conversation has at most one queued
successor. Every later accepted input is atomically appended to that successor;
its `AgentRun.inputMessageIds` records the whole batch and every input ticket
resolves to the same terminal run. Coalescing never mutates the active run.

Conversations that `runs.key` puts on one key run one after another and share
nothing else: coalescing, injection and the quiet window join only messages of the
same conversation.

With `runs.quietWindow(input)` returning `{ quietMs, maxMs }` (`AgentQuietWindow`),
each incoming message is still written durably to the store immediately (`queued`),
so a process restart while the window is open never loses input and `recover()`
runs without waiting. Only execution start waits until `min(firstAt + maxMs, now + quietMs)`
measured from `submit()` entry (a run that waited out its window in queue starts
immediately). Any follow-up human message for the same conversation joins that run
through `coalesceIntoRunId` independently of `coalescePending` and `inputPolicy`
(including `interrupt`, `interrupt-next`, `supersede`, and `inject`, without
self-absorbing via injection); returning `undefined` on a follow-up message joins
and closes the window immediately. A `role: 'tool'` message never joins and closes
the window. `stop()` ends a waiting run at once as interrupted. `close()` does not
start it and rejects its ticket: the run stays `queued`, and `recover()` of the next
process answers it.

`AbortSignal.aborted` is only a cooperation request. A successor does not begin
while the predecessor still owns managed callbacks. A hung predecessor blocks
the lane in the first version.

Shutdown is two-phase, and both budgets carry the names they carry everywhere
else in StitchKit:

```ts
const closed = await runtime.close({ gracePeriodMs: 30_000, forceTimeoutMs: 5_000 })
if (!closed.settled) {
  console.warn(`exiting with ${closed.remaining} run(s) still in flight`)
}
```

`close` first rejects new process-local admissions and gives active runs
`gracePeriodMs` to finish on their own. Only after that budget expires does it
abort them with reason `shutdown`; `forceTimeoutMs` then bounds the settlement
wait for a non-cooperative model or tool, measured from the abort — the two
budgets add up rather than overlapping.

**`close()` reports what it achieved rather than promising an outcome it cannot
reach.** The result is `{ settled, timedOut, remaining }`: `settled` when every
in-flight run finished, `timedOut` with a `remaining` count when the force
budget expired first. There is no combination of budgets that is both bounded
and guaranteed to leave nothing in flight — that is the trade the budgets exist
to make, and the result is where you read which side of it you got:

| budgets | behaviour | can return with a run in flight |
|---------|-----------|---------------------------------|
| neither | aborts immediately, waits for settlement | no — unbounded wait |
| `gracePeriodMs` only | waits, aborts, then waits for settlement | no — unbounded wait |
| `forceTimeoutMs` only | aborts immediately, waits at most that long | **yes** — `timedOut` |
| both | waits, aborts, waits at most that long | **yes** — `timedOut` |

A caller that wants the old shape still writes `await runtime.close(…)` and
ignores the result. A caller deciding whether to exit the process reads it.
Durably queued records rejected from the local queue remain recoverable through
`scanRecoverable`; close never marks them terminal on its own.

Use `await runtime.interrupt({ conversationId, runId })` when the interruption
must be durable: it first commits `interrupt_requested`, then aborts the local
coordinator signal. If provider completion races that revision change, the terminal path reloads
the canonical snapshot. An already-terminal winner settles the ticket directly; a still-owned
`interrupt_requested` run is committed as `interrupted`, and unrelated aggregate-head conflicts
remain retriable while the run is active with the same owner and fencing token. A stale owner or
fencing token remains a conflict. Only the execution that applies the terminal mutation publishes the
**delivery** `terminal` event — a loser settles from canonical state without republishing the turn,
and its `AgentRuntimeResult.metrics` is `undefined`. The **operator** `run-terminal` event is not
gated that way: a losing execution still ran, and still spent whatever it spent, so it reports its
own usage. The two channels answer to different readers — delivering a turn twice is a user's
problem, and omitting a run's cost is an operator's.
`runtime.stop(key)` is the process-local signal-only escape hatch.

When an operator has positive evidence that another process owning one known
run is gone, close that run through the runtime boundary rather than updating
an adapter table or JSON payload directly:

```ts
await runtime.abandon({
  conversationId,
  runId,
  expectedRevision: run.revision,
  staleOwner: true,
})
```

The revision protects against stale operator evidence. The mutation updates the
canonical run and failed assistant atomically, removes the run from recovery
indexes, and publishes the resulting `run-state`. A run that moved since it was
read returns a conflict; `staleOwner: true` is mandatory evidence, not a default.

The same evidence holds inside one process when a store failure outlives the
run's own handling. A store call around execution that throws is retried for
about half a second, then decided by where the run stood. Retries bound a call
that fails, not one that hangs, so give the store its own timeouts:

| Failure | Outcome of `result` |
|---|---|
| reading or acquiring the run, retries spent, or a lost reply to the acquisition | resolves with reason `abandoned`, the cause on the operator's `run-terminal` |
| the first assistant draft | resolves with reason `runtime_failure`, like a checkpoint later in the turn |
| a conflict on a run another executor holds | rejects with the conflict; the record stays that executor's |
| a conflict on a run still queued, behind another run | rejects with `AgentRunUnsettledError`; `recover()` or `resume` picks it up |
| the terminal commit, or closing the run, retries spent | rejects with `AgentRunUnsettledError` |

`AgentRunUnsettledError.run` is the record as last read, and the store may be ahead
of it. Nothing in this process executes that run, and later turns of its
conversation wait behind it. `recover()` skips a `running` run with a live owner, so
a long-running process closes it itself once the store answers. Read the record
first: with no owner or with `error.ownerId` it is this runtime's, and any other
owner is executing it.

```ts
const settled = await ticket.result.catch(async (error) => {
  if (!(error instanceof AgentRunUnsettledError)) throw error
  const { conversationId, id: runId } = error.run
  const current = await store.loadRun({ conversationId, runId })
  if (current && [undefined, error.ownerId].includes(current.run.ownerId)) {
    await runtime.abandon({
      conversationId,
      runId,
      expectedRevision: current.run.revision,
      staleOwner: true,
    })
  }
  throw error
})
```

A `queued` run lost to a run ahead of it, and `runtime.resume()` can run it instead
once that one ends.

## Store operations

`AgentRuntimeStore` remains the runtime-facing aggregate. Application adapters
implement the smaller `AgentRuntimeStoreDriver` rather than these eleven members:

- `acceptInputAndAssignRun`
- `acquireRun`
- `checkpointRunAssistant`
- `requestRunInterrupt`
- `recoverRun`
- `commitRunTerminal`
- `replaceCompactedRange`
- `loadSnapshot` — the whole conversation; see **Reading a conversation** below
- `loadRun` — one run by id, with the answer it produced if it has ended
- `listActiveRuns` — the runs of one conversation that have not ended
- `scanRecoverable` — one **bounded page** of recoverable runs; `recover()`
  calls this and nothing else, so an adapter that implements the interface has
  everything recovery needs

### Writing history no run owns

`seedConversationInput` writes messages no run owns, exactly once per `seedKey`; the key is
recorded beside the history, so compaction or replacement of the messages never brings them
back. It places them by `placement`:

- absent or `'lead'` — committed user instructions ahead of the whole conversation;
- `'after-settled'` — an exchange that already happened without a model (a confirmed voice
  command and its receipt): committed `user` and completed `assistant` messages. They land after
  the settled history and ahead of the first message of any run still active, so an active run's
  input and answer stay adjacent and the next run reads the exchange before the input queued
  behind it. With no active run they are the tail.

```ts
await store.seedConversationInput({
  conversationId,
  seedKey: `voice:${commandId}`,
  placement: 'after-settled',
  inputs: [ownerMessage, receiptMessage],
})
```

The pair is ordinary history: it is in `loadSnapshot`, compaction may summarize it, and the next
provider request carries it. No model is called and no run is created.

### Reading a conversation

Two shapes of read, and the difference matters as a conversation grows.

**Bounded.** `loadRun` and `listActiveRuns` read run records and the
conversation head. Neither touches history, so neither grows with the length of
the conversation. `loadRun` is how you resolve the `runId` that
`submit().admission` hands back — it returns the run, the version it was read
at, and, once the run is terminal, the answer it produced.

**Unbounded.** `loadSnapshot` returns every message and every run, and so does
every mutation result: the store's reducer validates its invariants against the
whole conversation, and the runtime builds the next prompt from the snapshot the
mutation returns. Ask for it when you need the conversation — composing a
prompt, or compacting — and not to look one run up.

So the cost of a run scales with the length of its conversation, not with the
length of the turn. **Configure compaction** (see below) for anything
long-running: it is the only thing in the framework that makes a conversation
smaller, and without it a year-old assistant thread is read in full on every
turn. This is a known limit, held deliberately rather than by omission — paged
history would have to change what a snapshot *is*, and the store's invariants
with it, and that is a decision on its own (→ ADR 0112).

Every mutation carries an expected run revision or snapshot version. Input
assignment additionally carries an idempotency identity. A conflict is a
control outcome; stale data is never silently overwritten.

Acquisition increments an optional monotonic `fencingToken`. The managed runtime carries it through
checkpoint/terminal CAS and tool context, so a distributed adapter can reject an old owner even if
an owner label is reused. Lease expiry and renewal remain application-owned.

On startup, `runtime.recover({ resolveContext })` consumes bounded lightweight
pages, then restores each conversation's durable execution order before any run
acquires. Persisted `executionSequence` orders work that started; queued
`interrupt-next` work precedes ordinary queued work with FIFO preserved inside
each class. Scan identifiers, equal timestamps and page boundaries therefore
never become queue order. Its safe default resumes queued runs and reports acquired or
`interrupt_requested` runs as skipped. A policy may requeue acquired work only
with explicit replay-safe evidence, or abandon it only with stale-owner
evidence. Each attempted run returns its own outcome/error; a `resumed` or
`requeued` outcome also exposes the terminal `result` promise. The outcome is
reported only after durable acquisition, so a lost acquisition is `failed`
rather than a successful-looking handoff. `pageSize`, `maxRuns`, and `signal`
bound the pass. `runtime.resume(...)` remains available for one known queued
record; its `accepted` promise likewise means that the recovered run acquired
durable ownership, while `result` carries terminal completion.

Canonical records currently write `schemaVersion: 1`. A durable adapter owns
read-time migration of older rows: migrate to the current shape at its storage
boundary, validate with the exported schema, and write only the current
version. Core deliberately does not guess an application's database migration
or silently accept an unknown future version.

### Purging a conversation

```ts
import { purgeAgentConversation } from 'stitchkit/agent-runtime';

const result = await purgeAgentConversation(store, {
  conversationId,
  expectedVersion: snapshot.version, // optional stale-intent protection
});
```

The optional `AgentRuntimeStore.purgeConversation` capability is implemented by the memory and
initialized Bun/Node SQLite stores. The helper returns `unsupported` for stores without it; it
never pretends deletion succeeded. Other outcomes are `purged`, `already_purged`,
`active` (with `runIds`), or `conflict` (with `actualVersion`). Storage failures reject.

Purge refuses queued, running and interrupt-requested runs. It does not interrupt, force-abandon
or wait for a provider. Authorize the destructive request in the host, close its conversation
ingress/attachments, then settle runs through normal interruption or explicitly justified recovery.
Retry purge after they are terminal. An optional expected version must match the current snapshot;
a version conflict requires a fresh deletion decision, not blind retry with a new version.

Successful purge atomically removes messages (including compacted inactive rows), all runs and
retained terminal assistants, admissions/idempotency receipts, conversation heads and their owned
indexes. It retains only a permanent conversation-ID tombstone. Purging an unknown ID reserves it
as well, so a submit paused before admission cannot create it later. Repeating the call returns
`already_purged`, regardless of the original expected version. A lost response is safely retried
with the same ID; **new chats require a new ID**.

Every later runtime mutation rejects with `AgentConversationPurgedError`, including fresh and
duplicate admissions, checkpoints, recovery and compaction. Existing controller attachments grant no
exception. Existing reads return empty snapshots, absent runs and empty message pages; purged
conversations disappear from the SQLite catalog and recovery scans. Snapshots retain their
existing empty `version: 0` shape; use the purge result, not an empty snapshot, as deletion evidence.

SQLite commits the tombstone and all deletions in one `BEGIN IMMEDIATE` transaction. Failure before
commit rolls everything back; reopen/recovery cannot restore committed deleted records. Same-thread
connection contention rejects promptly without effects; retry after the competing operation settles.
Initialization adds the tombstone table and write guards to schema v1 transactionally, without
changing application tables or `user_version`. Guards also fence older writers. `initialize: false`
on an original v1 database does not add purge capability; open an initialized writer first.

Consumer-owned model selections, projections, attachment files, delivery/outbox records and event
logs remain outside this boundary. Retain an authorized cleanup intent plus any needed opaque file
references in consumer storage, purge first, then retry idempotent consumer cleanup. Invalidate local
caches/subscriptions so an old delivered event cannot repopulate a UI. The library never traverses
paths, revokes remote artifacts or claims a cross-store transaction. Nor does logical purge securely
wipe database free pages, WAL or backups. Memory tombstones last only for that store instance.

Custom normalized drivers may opt in through `AgentConversationPurgeDriver` on `driver.conversations`.
Their transaction must serialize `isPurged`, head/active-run checks, `remove`, and **all** mutations
for the same ID, including absent-ID admission. An optimistic head CAS alone is insufficient. `remove`
must delete every owned payload/index and preserve the tombstone; errors must roll back the entire
transaction. Drivers without this guarantee must leave the capability absent. See ADR 0138.

## Events and reconnect

A subscriber that switches over `event.type` handles one transient event
beyond deltas and reasoning: `attempt-reset`, published when `loop.retry`
repeats a failed call, meaning what that call streamed is withdrawn. Its
`withdrawn: { text, reasoning }` counts the characters of transient text and
reasoning the cut call published — the tail of what the run streamed — so a
subscriber drops that many from the end and keeps the rest (earlier steps, which
stand). Counting from the end also holds for a subscriber that joined mid-run
and holds only part of the run's deltas; an event without `withdrawn`
withdraws everything the run streamed. It is published after the retry's
backoff, together with the durable `retry/started`, so a run stopped during the
pause records neither. `reduceAgentControlEvent` does that; a hand-written reducer must,
or it keeps the failed attempt's partial text on screen.

`publish` receives event classes with different guarantees:

- `admission` follows a successful acceptance CAS and carries the same complete
  projection as `ticket.admission`;

- `assistant-delta` is transient and ordered by
  `(runId, runtimeEpoch, sequence)`;
- `reasoning-start`, `reasoning-delta` and `reasoning-end` are transient and
  ordered by the same identity; delta carries only the current text fragment,
  while provider metadata stays inside a validated canonical envelope;
- `assistant-checkpoint` follows a successful checkpoint CAS;
- `run-state` follows durable queue/acquire/interrupt transitions;
- `run-operation` follows a successful operation CAS. Its `operation` is the
  durable `AgentRun.lastOperation`: `model-request` or `compaction`, with
  `started`, `first-output`, `completed`, `failed` or `cancelled` phase and the
  original timestamps. Concrete models use SDK call identity in an awaited model
  middleware; global provider IDs use a runtime-generated identity during awaited
  step preparation. Both durably admit the request before entering `doStream`, so a failed
  write prevents the provider call. This does not claim HTTP transmission is
  measured. First output is a
  non-empty text/reasoning/tool-argument delta or complete tool call; metadata,
  usage, files and sources do not count;
- `tool-status` is durable lifecycle presentation with JSON-safe input on
  start and output on completion: it follows the checkpoint that holds the call
  (or its result) and carries that checkpoint's `eventId` and `snapshotVersion`. A mounted typed failure carries the same safe
  `{ error, retryable, details?, _hint? }` envelope as the durable result; an unknown
  internal cause remains generic and stays in local observability only;
- `tool-progress` is transient: what a running tool handler reported through
  `ctx.reportProgress` — `message`, `progress` and `total`, the fields an MCP host
  receives — with the call's `callId` and `toolName`. It never enters the
  model's input or the durable history. A message longer than
  `AGENT_TOOL_PROGRESS_MESSAGE_MAX` (280) is cut, reports of one call closer
  than 250 ms apart are dropped, and a report after the call's terminal
  `tool-status` or after its attempt was abandoned is dropped; the terminal
  status carries the final word. `reduceAgentControlEvent` keeps the last
  report of each running call in `transientByRun[runId].tools[callId]` and
  removes it on that call's `completed`, `failed` or `interrupted`. The runtime
  hands its reporter to a call through the SDK tool context, beside its step
  ledger; a tool that declares its own `contextSchema` keeps that contract and
  reports nowhere;
- `terminal` follows the winning terminal CAS.

`loop.checkpointEveryEvents` batches ordinary stream parts (default `20`) and
does not batch live event delivery. Tool call/result/error/denial, approval
request/response and step-finish boundaries force an assistant checkpoint and
reset that batch. The checkpoint is awaited after the managed loop observes the
normalized boundary. It does **not** promise persistence before a tool side
effect: tool fencing supplies the real ownership checks around execution, while
cross-crash effect idempotency stays application-owned. The following model
step waits for the previous step-finish checkpoint before its own durable
request admission and provider invocation. → ADR 0174.

`compaction` names invocation of the configured callback, including a
`not_needed` context-budget check; it does not by itself say that history was
summarized. Operation timestamps are retained wall-clock observations and may
move backwards after a clock correction. Do not subtract them for duration;
phase order comes from durable snapshot versions/event order.

These are post-commit notifications, not a transactional outbox: a process can
crash between the database commit and `publish`. Reconnect should load canonical
state. Exactly-once external delivery remains an application-owned outbox.

### External channel ingress and delivery

The executable
[`external-channel-harness.ts`](../../packages/core/examples/agent-runtime/external-channel-harness.ts)
is the reference composition for webhooks, polling transports and local-device
adapters. Its generic boundary injects a runtime, durable store and delivery
adapter; the optional
[`external-channel-grammy.ts`](../../packages/core/examples/agent-runtime/external-channel-grammy.ts)
attaches the same ingress function to grammY polling or webhook lifecycle
without putting provider types in the agent runtime.

Inbound update identity, principal resolution, conversation mapping and reply
target are application policy. Persist and deduplicate the update before
`runtime.submit`, use the stored idempotency key on crash recovery, then persist
the admitted `runId`. A duplicate arriving after restart resolves to that same
mapping instead of creating another model turn.

For output, choose `terminal-only` or `streaming` explicitly. Stable durable
`eventId` values and transient `(runtimeEpoch, sequence)` identities become
outbox keys; the application store assigns causal ordinals. A bounded channel
is only a process-local wakeup and never the durable authority. Before sending,
persist one of these states:

| State | Recovery action |
| --- | --- |
| `not-dispatched` | may dispatch once |
| `possibly-dispatched` | reconcile with the adapter or remain unresolved |
| `acknowledged` | deduplicate; delivery is complete |

The agent `terminal` event and the adapter's delivery receipt are intentionally
different records. A successful run does not prove that a reply reached its
channel, and a delivery failure never rewrites the canonical agent result.
Shutdown stops ingress, drains accepted process-local work and leaves ambiguous
outbox records visible for a later reconciliation pass. StitchKit does not own
a channel database, durable broker, provider payload schema or application
identity policy.

Durable event IDs are derived from run, event type and snapshot version. Use
`advanceAgentRuntimeEventCursor` to classify delivery.

**`gap` is reported for transient events only**, where `sequence` is a per-run
counter the runtime really does increment once per event. Durable events carry
the *conversation's* version, which advances on every mutation including the many
that publish nothing — checkpoints, compaction, an acceptance that has not
started — so two consecutive durable events are routinely several versions apart
and adjacency says nothing. A durable loss is not detectable from the cursor;
reload on reconnect, which is what a bounded fire-and-forget sink asks of you
anyway. `createAgentRuntimeEventSink` adds a bounded failure-isolated lifecycle and typed
projection/redaction hook. `onPublishError` records direct publisher failures without changing the
already committed run.

A named custom stop condition terminalizes with `policy_stop`; its `policyName`
is persisted on the run and included in the terminal event/result. `max-steps`
is the reserved built-in policy name. `loop.prepareStep` (and `prepareStep` on
`completeText` / `streamComplete` / `completeObject`) is the controlled step
boundary for changing active tools, driver, instructions or messages. It cannot
replace the managed tool set or bypass its lifecycle fence.

Override lifetimes in `prepareStep` follow two explicit rules:

- **`instructions` is sticky across the remaining steps of the run** (a provider
  retry repeats the failed call with the instructions it was prepared with). Later steps receive the carried value in `instructions` alongside
  the unchanged `initialInstructions`, so a step can explicitly revert with
  `{ instructions: initialInstructions }`. One-shot `protocol.acceptTerminal`
  continuation instructions apply only to that continuation step and do not
  overwrite carried `prepareStep` instructions.
- **`driver` applies to that single step only** (matching `activeTools`,
  `toolChoice`, `responseFormat`, `cacheControl`, `headers`, `providerOptions`
  and call settings). Omitting `driver` on the next step reverts to the run's
  resolved default driver (or `input.driver` in `completeText`), and
  `prepareStep` always receives that default driver in `driver`.

Context can grow between steps as tool results and deferred schemas enter the
provider prompt. When application budgeting can prove that the next assembled
step exceeds the selected model window, refuse it by type before that provider
call:

```ts
prepareStep: (step) => {
  if (wouldExceedSelectedModelWindow(step)) {
    throw new AgentContextOverflowError('Prepared step exceeds the selected model window')
  }
  return chooseProductStepOptions(step)
}
```

That deliberate refusal ends the run as `context_overflow` on the durable
record, delivery terminal and operator event. StitchKit does not inspect error
messages — it recognises failures by identity, not by text. A store refusing an
owned mutation ends the run `storage_conflict`; `protocol.acceptTerminal`
refusing a finished message ends it `output_rejected`; a check the SDK runs on
what this runtime handed it ends it `runtime_failure`. Every error the runtime
cannot identify as its own remains `provider_failure`, and operator-only
observability retains its original cause in all of them.

Completion validity belongs to the protocol and is checked before the terminal
CAS. Protocols that require a visible answer opt in explicitly:

```ts
const protocol = defineAgentProtocol({
  context: ContextSchema,
  inputMetadata: InputMetadataSchema,
  terminalAcceptance: 'require-output',
})
```

The built-in rule accepts non-blank text, generated files, structured provider
parts, and a named tool-only `policy_stop`. The default is `allow-empty` for
protocols where an empty acknowledgement is meaningful. Pass a callback when
the product has a narrower definition; it receives the candidate message,
terminal reason and optional policy name, and runs before persistence. A false
result fails the candidate instead of rewriting an already committed success.

`loop.idleTimeoutMs` measures provider silence. It starts immediately before the
provider call, resets on stream activity, and pauses while local tools execute.
Resource preparation, child waits and approval waiting do not spend this budget.
The host gives tools their own deadlines. A stalled provider still aborts with
durable reason `timeout`; caller interruption and shutdown reach tools directly.

Reconnect loads the durable snapshot. Missing transient deltas do not mean the
canonical result was lost. Exactly-once external delivery requires the
application's transactional outbox or stable-ID deduplication.

## Managed tools

Durable `step` bodies return lossless JSON: finite numbers (excluding negative zero),
strings, booleans, null, dense arrays and plain data objects. Return `null` explicitly
for effect-only bodies and convert Date values to strings. Unsupported values are
refused after the body, so external effects still require idempotency. First results
and replay are detached snapshots; mutating a returned object cannot rewrite a record.
The optional [sandbox coding profile](sandbox.md#coding-tool-integration) reuses the
same tool mounting, authorization and output handling for namespace-backed commands.

Always compose `toolFenceLifecycle` into `mountAgentTools`. It checks ownership
before a managed side effect and again before accepting its result. Fence loss
uses an internal control signal: it stops the old loop and is not sent to the
model as a tool error.

`mountAgentTools` throws `AgentToolError` for failed runner outcomes. AgentRuntime
persists them with `outcome: 'error'`, publishes the same safe envelope, and replays
them as an error result on later turns. Classification comes from the execution
channel, never from inspecting output fields: a valid successful result such as
`{ error: 'domain value' }` remains successful. Typed `AppError` codes and safe
details may reach the model; arbitrary thrown causes are retained for local hooks
and reduced to `INTERNAL_SERVER_ERROR` outside.

The framework cannot undo an already-started non-cooperative external effect.
Pass the stable call/run idempotency identity into business mutations when the
effect must be replay-safe.

## History, provider metadata and files

`projectAgentHistory` converts canonical engine records into provider-valid
`AgentModelMessage[]` and pairs tool calls/results in persisted causal order. Adjacent
parallel calls stay in one assistant round and their adjacent results stay in
one tool round; a dependent call after those results starts a new assistant
round, and trailing final text remains after the last tool result. Provider-required metadata is kept
in a versioned opaque envelope and omitted from product delivery by default.
`projectAgentHistoryDetailed` additionally returns one inspectable decision per canonical record;
leading assistant records, crash drafts and unmatched tool chronology are never silently passed to
the provider.

`selectAgentHistory` is the non-destructive context-window selector. It removes only whole oldest
complete turns, protects system/summary, incomplete and configured recent turns, and reports every
keep/remove reason with measured/estimated/unavailable token provenance. When it removes a turn, the
kept complete turns lose the Claude thinking signed over it. An oversized protected turn
returns `oversized`; unavailable accounting returns `unavailable` without invented arithmetic.

`ComposedAgentPrompt.instructions` accepts `AgentInstructions` (a string, one
`AgentModelSystemMessage`, or an ordered array of `AgentModelSystemMessage`).
Use `adaptInstructions` when a provider needs cache control or provider options on
the system message:

```ts
prompt({
  context,
  signal,
  adaptInstructions: (content) => ({
    role: 'system',
    content,
    cacheControl: { type: 'ephemeral' },
  }),
})
```

Attachments and generated files remain application-owned. The runtime only
stores a reference returned by `persistGeneratedFile`; it never silently puts
base64 blobs into the neutral history store.

To send a stored attachment back to a multimodal model, configure
`history.resolveFile`. It maps the neutral file reference to tagged
`AgentModelFileData` (`{ type: 'data' | 'url' | 'reference' | 'text', ... }`). Without a resolver the
`unresolvedFile` policy applies, and it is **`omit`** by default: the file part
simply does not reach the provider. Choose `text` for a describing placeholder —
the filename or media type, never the storage reference, because that string is
an address inside your infrastructure and this content travels upstream — or
`error` to fail loudly. The `error` message does name the reference: it is
thrown into your process, where you are owed the whole story.

## Compaction

`structuredCompaction` summarizes complete provider-valid turn groups outside
the store lock, then calls `replaceCompactedRange` against the exact snapshot
version. A concurrent input produces `conflict`; the stale summary is not
applied. Summary records use the dedicated `summary` role and project to a
provider system message. The consumer supplies the structured summary schema
and prompt. Pass `previousSummary` for a direct call, or configure
`readPreviousSummary` for runtime-managed compaction, to merge and atomically
replace a leading summary on the next compaction. Claude thinking in kept turns was signed over the
messages the summary replaced, so the projection leaves it out of turns created no later than the
summary's `createdAt`: set that to the time of the compaction.
Set `maxAttempts` to allow bounded conflict recovery. Every retry reloads the snapshot, reselects the
eligible range and recomputes the summary; the stale summary is never retried. Inside
`createAgentRuntime`, `history.compact` runs after `models.resolve` and receives the resolved
`model` descriptor (including `contextWindow`), `tools`, and `context`. `structuredCompaction`'s
`summarize` callback may return either the parsed summary directly or `{ summary, usage }` so
`structuredCompaction` accumulates `usage` across `maxAttempts` CAS retries and hands it directly to
run totals and `onStepSpend`.

### Shared compaction policy (`createCompactionPolicy`)

When an application needs both automatic threshold compaction inside `createAgentRuntime` and
explicit manual or idle compaction on the same rules, use `createCompactionPolicy` (built directly
on top of `structuredCompaction`):

- **One cascade across modes:** `mode: 'threshold'` (default, assignable directly to
  `history.compact`) walks `keepRecentTurns` (default `[2, 1, 0]`) until the measured size fits
  below `threshold`, so a single huge finished turn that fills the window still compacts while an
  unanswered question stays verbatim; `mode: 'manual'` and `mode: 'idle'` walk
  `manualKeepRecentTurns` (default `[1, 0]`) after checking `minNonSummaryMessages` (default `2`).
- **Application-owned estimator and limits:** `measure(messages, ctx)` and
  `threshold(snapshot, ctx)` stay in the application (tokenizer, prompt overhead, model window).
  When `enabled` resolves to `false`, `threshold` mode never compacts and throws
  `AgentContextOverflowError` only past `overflowThreshold`, `manual` mode refuses immediately,
  and `idle` mode skips quietly. In `idle` mode, active runs (`queued`, `running`,
  `interrupt_requested`) and eligible slices below `minGain` are skipped without calling the model.
- **Disclosed tool-result bounding:** `boundCompactionToolResults(messages, { maxChars, previewChars })`
  (applied automatically into `boundedMessages` unless `toolResultBounds: false`) replaces huge
  `tool-result` outputs with `{ omitted: true, totalChars, preview }` so the summarizer sees both
  the call fact and the omitted length without overflowing its window.
- **Incomplete summaries and per-call spend:** returning `{ summary, usage, finishReason }` with
  `finishReason !== 'stop'` delivers the call's spend to `onUsage` and throws
  `AgentCompactionIncompleteError` before writing, leaving canonical history untouched. Every
  summarization call across cascade steps and CAS retries is reported to `onUsage`, collected in
  `result.calls`, and summed in `result.usage` (preserving `unavailable` cost whenever any call
  lacked a measured cost).

### Recovering a prefix after a failed turn

The default evidence policy omits failed assistants. A failed turn therefore stops the
compactable prefix, including completed turns after it. A terminal failure is not an
unanswered tool call, but opting its partial evidence into a summary is an explicit host
decision. Use the existing `evidencePolicy: { failedAssistant: 'assistant-marked' }` on
`structuredCompaction` (or `selectCompactableHistory`) when that evidence is wanted.
The same policy belongs on the summarizer's history projection and on any corresponding
token-budget selection. Stored statuses remain unchanged.

The summarizer receives **raw** `eligibleMessages`, not provider messages and not an
automatic failure marker. Project them with the same policy before sending them to a
model, and preserve failed outcomes in the application's structured summary and prompt:

```ts
const evidencePolicy: AgentHistoryEvidencePolicy = {
  failedAssistant: 'assistant-marked',
}

// Inside structuredCompaction({ evidencePolicy, ... }).summarize:
const projected = await projectAgentHistoryDetailed(eligibleMessages, {
  evidencePolicy,
  incompleteToolTurn: 'error',
})
const failedMessageIds = eligibleMessages
  .filter(message => message.role === 'assistant' && message.status === 'failed')
  .map(message => message.id)
// Pass projected.messages, projected.system and failedMessageIds to the host's
// summarizer. Its schema/prompt must retain failures and uncertain effects as
// such, merge previousSummary, and never describe partial output as success.
```

An opted-in failed assistant projects an explicit non-success marker even when it has
no text or only control parts. A dangling call, unresolved approval, invalid result
chronology or a user input with no assistant remains a barrier under either policy.
Raw whole-turn completeness does not guarantee that every record can be projected:
for example, a call and its result split across records may be rejected by the projector.
`incompleteToolTurn: 'error'` makes that rejection stop summarization; the original history
stays canonical. A host with such records must use a status-aware summarizer that explicitly
represents every relevant record, or retain the range. Do not silently summarize an omitted
exchange, filter the failed record out of the replacement range, rewrite its status or skip
over an incomplete turn. The replacement remains one contiguous prefix under snapshot CAS.

Provider chronology and external effect authority answer different questions (ADR 0269).
A matching `tool-result` with `outcome: 'error'` and an application code such as `UNKNOWN`
closes the provider exchange; it does **not** prove the external effect failed or succeeded.
Compaction changes the model-history projection, not the canonical event journal or the
retained terminal admission receipt. The `durability/effect` intent, accepted proof and
uncertain outcome remain available after compaction and archive restore. A reconstructed
`createLocalStepDurability` using the original `(conversationId, runId, effectName)` returns
the accepted proof, reconciles a bare intent, or returns `uncertain` without calling `run`
again. It does not deduplicate a new run or a newly named effect. Standalone effect callers
still own the exclusive execution lease; sharing a ledger is not an atomic claim.
An application-owned receipt outside that journal retains its own recovery rules and must
not be discarded because a history turn became compactable.

### Compacting without the store

The *selection* inside compaction needs no store, no version and no runtime, so
it is published on its own as `selectCompactableHistory` — for an application
that drives the model itself and keeps its own history (→ ADR 0142):

```ts
import { selectCompactableHistory } from 'stitchkit/agent-runtime'

const { leadingSummary, compactable, retained } = selectCompactableHistory({
  messages,
  keepRecentTurns: 3,
})
if (compactable.length > 0) {
  const summary = await summarize(compactable, leadingSummary)
  messages = [summary, ...retained]     // replace the old summary, never stack one
}
```

`compactable` is the oldest **whole complete** turns and `retained` is
everything the model must still hear; together they are the input, in order. A
turn holding a tool call whose result never arrived is never eligible, and
neither is anything after it: half a turn hands the provider a call with no
result, which most of them refuse outright.

`keepRecentTurns: 0` keeps no complete turn, for a conversation whose last turn
alone fills the window. An unanswered question stays in any case.

`structuredCompaction` calls this same function, so the published selection and
the runtime's cannot drift into two behaviours. What it adds is the part that
does need the store — writing the result back under a version check.

Deciding *when* to compact is yours: `AgentRuntimeRunContext.contextUsage`
carries the last step's prompt size beside the model's window, and dividing them
is one line where the threshold is decided. The core does not own that ratio, on
purpose — see ADR 0142 for what it publishes and what it declines to.

## Observability

`createAgentObservability` emits a separate operator-only `AgentRunEvent`. It
reuses the same bounded sink lifecycle as request/tool observability without
sending new event kinds to existing request sinks. Product events omit provider
causes. Operator `internalCause` is also redacted by default; an operator-only sink must explicitly
set `includeInternalCause` and own its retention policy.

### What a run says it spent

Usage values carry `provider-reported`, `computed`, `estimated` or `unavailable`
provenance, **per field**. Cost additionally carries an ISO currency code;
OpenRouter-reported cost is normalized as USD.

Read the provenance before the number (→ ADR 0109):

- **`provider-reported`** — the provider handed us exactly this. On
  `step-finished`, that is what a step's figures are.
- **`computed`** — a total, added up over steps. **Every figure on a terminal
  event is this**, tokens included: the run sums step usage across steps rather
  than reporting one provider-stated total for the whole run. It is not a figure
  to bill against unchanged.
- **`unavailable`** — nobody reported it. Not zero.

Two rules follow from that last one, and they differ by field on purpose:

- **A token total with an unreported step is a floor**, labelled `computed`. A
  token count is a diagnostic, and a floor is a useful one.
- **A cost with an unreported step is `unavailable`, not a floor.** Money is what
  people bill against, and "at least $1.00" reported as `$1.00` is the same class
  of lie this whole section exists to remove. One step that did not report its
  cost makes the run's cost unknown — not smaller. It also stays unknown: later
  steps reporting normally cannot revive it.

**A terminal event always carries `usage`.** A run that ended before the provider
reported anything — superseded, interrupted, timed out, shut down, failed —
carries every field `unavailable`. That is deliberately different from a run that
spent nothing, and an omitted object could not tell you which one you had.

Two costs in different currencies do not add: the sum reports `unavailable`
rather than picking a label. The core records a currency and never converts one.

`step-finished.response` identifies the provider response for that one step. The terminal event
does not copy the last response: response identity remains per-step, while every terminal usage
figure remains a `computed` aggregate.

**A run's figure is durable, and that is where to read it when a channel loses
it.** `AgentRun.usage` is written at every checkpoint and again with the terminal
record, so a crashed process leaves behind what it had already spent and a
dropped event is not a lost number:

```ts
const snapshot = await store.loadSnapshot(conversationId)
const spent = snapshot.runs.find((run) => run.id === runId)?.usage
```

Two gaps are open and are stated rather than left to be discovered:

- **Both event sinks are bounded and drop under load**, by arrival order — the
  event carrying the money is exactly as droppable as the one carrying nothing.
  The run record is the recovery, and this paragraph is the only place that says
  so.
- **`AgentRuntimeResult.metrics` is `undefined` when this executor did not win
  the terminal race.** Read `result.run.usage` — the durable figure — rather than
  `result.metrics`, which is the channel that can go missing.
- **Compaction spend is invisible unless you report it.** `config.history.compact`
  calls a model inside the turn and produces no step and no event of its own.
  Return `usage` from `AgentCompactionResult` and it joins the run's figure;
  omit it and the run under-reports by whatever summarising cost.

What stitchkit does **not** keep is a ledger: one figure, on the run that
produced it, never aggregated and never reconciled against a provider invoice
(→ ADR 0110).

### Reconciling with the provider's own accounting

Whether a provider bills for a call that was aborted mid-flight cannot be known
inside the process: the authoritative number arrives later, from the provider's
accounting. **stitchkit does not accept it back** (→ ADR 0110) — a terminal run
is an absorbing state, and a write that reached it through the conversation
aggregate could conflict a concurrent compaction into discarding a summary it had
just paid a model to produce.

The join is yours, and `runId` is the key:

```ts
// when the run terminates — write what the runtime observed
await ledger.record({
  runId: terminal.run.id,
  conversationId: terminal.run.conversationId,
  // The durable figure, not `terminal.metrics` — that one is absent whenever
  // this executor did not win the terminal race.
  costUsd: terminal.run.usage?.cost?.value ?? null,        // null when `unavailable`
  provenance: terminal.run.usage?.cost?.provenance ?? 'unavailable',
})

// later — the provider's accounting names the same generation
await ledger.reconcile({ runId, costUsd: billed, provenance: 'provider-reported' })
```

Record the row even when the figure is `unavailable`: that row is the evidence
that a run happened and cost something nobody has counted yet, and it is what the
provider's later figure attaches to. A run with no row is a run you cannot
reconcile.

The sink deduplicates stable event IDs by default. Cross-crash exactly-once still requires a durable
outbox.

## Deterministic race and adapter proof

`stitchkit/agent-runtime/testing` exports `createAgentRaceBarrier`, `createAgentRaceDriver`,
`createAgentRaceTrace` and `runAgentStoreConformance` — agent testing tools live beside the agent
runtime, and `stitchkit/testing` imports none of it. Barriers have bounded teardown, traces assert exact partial order, and the
helpers are exercised from packed Bun and Node consumers. `runAgentStoreConformance` runs duplicate,
coalescing, collision, stale checkpoint, replay safety, terminal race, absorption, bounded reads,
causal queued-history order, durable interrupt priority, compaction and recovery invariants against
any fresh durable adapter.

It picks its conversation identities itself and passes them to `createStore(context)` **before the
first mutation**, so an adapter whose runtime rows reference an application-owned conversation row
can provision those parents; the optional `cleanup(context)` removes them again, and runs once
whether the scenario passed or failed. A factory that owns no fixture state ignores the argument and
keeps working unchanged.

## Plain completions and shared invocation receipts

Use `createModelInvocationLedger` from `stitchkit/agent-runtime` when a direct text
completion and an agent must share causal provider evidence. It uses the existing
runtime store, not a second database. The completion path sends exactly one user
prompt, no framework instructions and no tools. It never starts an agent loop.

```ts
import { createModelInvocationLedger } from 'stitchkit/agent-runtime';

const invocations = createModelInvocationLedger({
  store, // the same AgentRuntimeStore object passed to createAgentRuntime
  models, // an existing defineModelRegistry result
  payloadKey, // 32 bytes from the host's secret store; retain separately from archives
  authorize: async ({ context, conversationId, action, trace }) => {
    const session = await authenticate(context);
    await authorizeConversation(session, conversationId, action, trace);
    return { subject: session.subject }; // verified identity, never a body field
  },
});

const completion = await invocations.complete({
  conversationId: 'evaluation-42',
  idempotencyKey: 'summary-case-3',
  trace: {
    operationId: 'summary-42', purpose: 'summarize', project: 'example',
    parent: { traceId: 'trace-42' }, experiment: 'evaluation', case: 'case-3',
  },
  prompt: 'Summarize these supplied facts.',
  models: ['primary', 'fallback'], // registry keys; repeat a key for an explicit retry
  settings: { maxOutputTokens: 500 },
  timeoutMs: 30_000,
}, authenticatedContext);

// Add to the existing createAgentRuntime configuration:
const receiptConfig = {
  ledger: invocations,
  trace: ({ run }) => ({
    operationId: run.id, purpose: 'assistant-turn', project: 'example',
  }),
};
// createAgentRuntime({ ...existingConfig, invocations: receiptConfig });

const page = await invocations.read({
  conversationId: 'evaluation-42', limit: 100,
}, authenticatedContext);
// Continue with fromSeq: page.nextSeq while it is defined.
```

`complete` returns `invocationId`, `outcome` and, on success, `text`. `duplicate`
returns the existing ID without provider execution or replaying plaintext. Changed
input, trace or caller under the same key is a conflict. Model attempts are explicit
and bounded to eight; SDK retries are disabled. Only provider failures trigger the
next attempt. Abort, audit refusal and configuration errors do not. An admitted call
whose process died stays claimed: inspect the receipt before choosing a new key.

The agent retains its existing prompt, tools and loop. Both modes produce
`invocation/started`, `provider/request`, `provider/response` and
`invocation/finished` records through `read`. Each attempt has its own ID; response
usage is counted once and keeps `unavailable` distinct from measured zero. Requested
registry selection, sent adapter identity and effective provider identity are
separate. Effective identity is null when not reported. A gateway's hidden retries
are not visible as additional attempts.

`currentModelInvocationAttempt()` returns the causal context inside a provider's
`fetch` callback or streamed read. Use it to join a host transport audit to
`operationId`, `invocationId`, `attemptId`, optional `runId` and `step`.
`onAttempt` is an awaited admission hook; a rejected hook prevents the provider call.
SDK payload hashes are not represented as hashes of HTTP wire bytes.

Prompts and output are AES-256-GCM payload artifacts. `read` returns references and
hashes; `readPayload({ conversationId, artifactId }, context)` separately authorizes
`read-payload` and checks authentication tags and hashes. `payloadKey` must be 32
bytes and is copied at construction. Keep it outside the event store/backups; retain
the appropriate key when restoring an archive. `maxPayloadBytes` defaults to 4 MiB
(range 1 KiB–64 MiB). Streaming output evidence keeps parts up to half of it; past
that the evidence carries `truncated: { parts, sha256 }` over the whole stream, and
the answer itself is never cut. A receipt that cannot be written never changes an
outcome: `complete()` returns it with `receiptError` beside it, and a succeeded
answer keeps its `text`. Request headers
are excluded. Protect existing agent history independently: enabling receipts does
not encrypt its ordinary conversation records.

The built-in memory and SQLite stores implement `appendEventOnce`. Custom stores
must implement its once-only check and append atomically, returning the original
event on a duplicate key scoped by conversation and kind. A factory without this
capability refuses receipt setup. The driver-backed implementation finds the keyed
event by its identity through the driver's `events.find` — one index probe
in SQLite — so admission costs the same on a long conversation as on a new one.
`store.findEventOnce({ conversationId, kind, key })` reads the same event back.
Invocation payload artifacts are keyed by their artifact id the same way.

### Migration from direct provider completions

**Who must act:** applications opting into shared completion/agent receipts.
Replace direct unlogged model calls with `invocations.complete` (or `completeText` /
`completeObject` when no durable receipt ledger is needed), configure host
authorization and a retained payload key, and pass the same ledger in the agent's
`invocations` option. Use the returned invocation ID and the paginated `read` method
for receipt queries; do not import runtime internals.
