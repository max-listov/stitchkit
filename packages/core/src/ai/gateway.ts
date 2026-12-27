import type {
  AiCallOptions,
  AiProvider,
  AiSpeechResult,
  AiTextResult,
  AiTranscriptionResult,
} from './capabilities';
import {
  createProviderRegistry,
  type ProviderModelFilter,
  type ProviderRegistry,
} from './registry';
import { createAiTaskRouter } from './router';
import type {
  AiModelInfoResolver,
  AiTaskAudioTranscriber,
  AiTaskCallOptions,
  AiTaskRouteOverride,
  AiTaskRouter,
  AiTaskSpeechInput,
  AiTaskSpeechSynthesizer,
  AiTaskTextGenerator,
  AiTaskTextInput,
  AiTaskTranscriptionInput,
  ResolvedAiTaskRoute,
} from './router-types';
import type {
  AiCallRecord,
  AiCapability,
  AiModelInfo,
  AiRoutingConfig,
  AiTaskId,
} from './schemas';

/** Configuration for {@link createAiGateway}. */
export interface AiGatewayConfig {
  /** Initial providers registered into the gateway's {@link ProviderRegistry}. */
  readonly providers?: readonly AiProvider[];
  /** Routing table mapping optional capability defaults and per-task `{ provider, model, params }`. */
  readonly routing?: AiRoutingConfig;
  /** When `true`, validate merged parameters against model capability metadata before dispatch. */
  readonly validateModelParams?: boolean;
  /** Optional model metadata resolver used when `validateModelParams` is `true`. */
  readonly resolveModelInfo?: AiModelInfoResolver;
  /** Default timeout in milliseconds applied when a call does not specify `timeoutMs`. */
  readonly defaultTimeoutMs?: number;
  /** Unified spend/audit callback invoked for every routed call outcome. */
  readonly onCall?: (record: AiCallRecord) => void | Promise<void>;
}

/**
 * Top-level AI Gateway composing Layer 1 ({@link ProviderRegistry}), Layer 2 (Capability ports),
 * and Layer 3 ({@link AiTaskRouter}).
 */
export interface AiGateway {
  readonly registry: ProviderRegistry;
  readonly router: AiTaskRouter;
  registerProvider(provider: AiProvider): void;
  listModels(
    filter?: ProviderModelFilter,
    options?: AiCallOptions,
  ): Promise<readonly AiModelInfo[]>;
  getRouting(): AiRoutingConfig;
  updateRouting(routing: AiRoutingConfig): void;
  resolveRoute(
    task: AiTaskId,
    capability: AiCapability,
    override?: AiTaskRouteOverride,
  ): ResolvedAiTaskRoute;
  synthesize(
    task: AiTaskId,
    input: AiTaskSpeechInput,
    options?: AiTaskCallOptions,
  ): Promise<AiSpeechResult>;
  transcribe(
    task: AiTaskId,
    input: AiTaskTranscriptionInput,
    options?: AiTaskCallOptions,
  ): Promise<AiTranscriptionResult>;
  generateText(
    task: AiTaskId,
    input: AiTaskTextInput,
    options?: AiTaskCallOptions,
  ): Promise<AiTextResult>;
  forTtsTask(task: AiTaskId): AiTaskSpeechSynthesizer;
  forSttTask(task: AiTaskId): AiTaskAudioTranscriber;
  forTextTask(task: AiTaskId): AiTaskTextGenerator;
}

/** Create a three-layer {@link AiGateway} (`Provider -> Capability -> Task Route`). */
export function createAiGateway(config: AiGatewayConfig = {}): AiGateway {
  const registry = createProviderRegistry(config.providers);
  const router = createAiTaskRouter({
    registry,
    ...(config.routing !== undefined && { routing: config.routing }),
    ...(config.validateModelParams !== undefined && {
      validateModelParams: config.validateModelParams,
    }),
    ...(config.resolveModelInfo !== undefined && {
      resolveModelInfo: config.resolveModelInfo,
    }),
    ...(config.defaultTimeoutMs !== undefined && {
      defaultTimeoutMs: config.defaultTimeoutMs,
    }),
    ...(config.onCall !== undefined && { onCall: config.onCall }),
  });

  return {
    registry,
    router,
    registerProvider: (provider) => registry.register(provider),
    listModels: (filter, options) => registry.listModels(filter, options),
    getRouting: () => router.getRouting(),
    updateRouting: (routing) => router.updateRouting(routing),
    resolveRoute: (task, capability, override) =>
      router.resolveRoute(task, capability, override),
    synthesize: (task, input, options) => router.synthesize(task, input, options),
    transcribe: (task, input, options) => router.transcribe(task, input, options),
    generateText: (task, input, options) => router.generateText(task, input, options),
    forTtsTask: (task) => router.forTtsTask(task),
    forSttTask: (task) => router.forSttTask(task),
    forTextTask: (task) => router.forTextTask(task),
  };
}
