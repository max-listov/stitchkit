import type {
  AiAudioSource,
  AiCallOptions,
  AiSpeechResult,
  AiTextResult,
  AiTranscriptionResult,
} from './capabilities';
import type { ProviderRegistry } from './registry';
import type {
  AiCallRecord,
  AiCapability,
  AiModelId,
  AiModelInfo,
  AiProviderId,
  AiRouteParams,
  AiRouteSource,
  AiRoutingConfig,
  AiSpeechFormat,
  AiSpeechTurn,
  AiTaskId,
  AiTextMessage,
  AiTextResponseFormat,
} from './schemas';

/** Optional per-call route override applied ahead of saved task routes and capability defaults. */
export interface AiTaskRouteOverride {
  readonly provider?: AiProviderId;
  readonly model?: AiModelId;
  readonly params?: AiRouteParams;
}

/** Fully resolved route ready for dispatch on one registered provider. */
export interface ResolvedAiTaskRoute {
  readonly task: AiTaskId;
  readonly capability: AiCapability;
  readonly provider: AiProviderId;
  readonly model: AiModelId;
  readonly params: Readonly<Record<string, unknown>>;
  readonly source: Exclude<AiRouteSource, 'unresolved'>;
}

/** Per-invocation options shared by every routed task call. */
export interface AiTaskCallOptions extends AiCallOptions {
  /** Override the saved route or its parameters for this single call. */
  readonly route?: AiTaskRouteOverride;
}

/** Task-level TTS input — omits `model`, which is supplied by the resolved task route. */
export interface AiTaskSpeechInput {
  readonly input: string | readonly AiSpeechTurn[];
  readonly voice?: string;
  readonly instructions?: string;
  readonly responseFormat?: AiSpeechFormat;
  readonly sampleRate?: number;
  readonly bitRate?: number;
  readonly speed?: number;
  readonly language?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** Task-level STT input — omits `model`, which is supplied by the resolved task route. */
export interface AiTaskTranscriptionInput {
  readonly audio: AiAudioSource;
  readonly language?: string;
  readonly prompt?: string;
  readonly temperature?: number;
  readonly responseFormat?: 'json' | 'verbose_json';
  readonly timestampGranularities?: readonly ('segment' | 'word')[];
  readonly diarize?: boolean;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** Task-level text generation input — omits `model`, which is supplied by the resolved task route. */
export interface AiTaskTextInput {
  readonly prompt?: string;
  readonly messages?: readonly AiTextMessage[];
  readonly system?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly topP?: number;
  readonly stopSequences?: readonly string[];
  readonly responseFormat?: AiTextResponseFormat;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** Narrow task-bound TTS port for domain services that never see providers or routing tables. */
export interface AiTaskSpeechSynthesizer {
  readonly task: AiTaskId;
  synthesize(
    input: AiTaskSpeechInput,
    options?: AiTaskCallOptions,
  ): Promise<AiSpeechResult>;
}

/** Narrow task-bound STT port for domain services that never see providers or routing tables. */
export interface AiTaskAudioTranscriber {
  readonly task: AiTaskId;
  transcribe(
    input: AiTaskTranscriptionInput,
    options?: AiTaskCallOptions,
  ): Promise<AiTranscriptionResult>;
}

/** Narrow task-bound text generation port for domain services that never see providers or routing tables. */
export interface AiTaskTextGenerator {
  readonly task: AiTaskId;
  generate(input: AiTaskTextInput, options?: AiTaskCallOptions): Promise<AiTextResult>;
}

/** Optional model metadata resolver used for metadata-driven parameter validation. */
export type AiModelInfoResolver = (
  provider: AiProviderId,
  capability: AiCapability,
  model: AiModelId,
  options?: AiCallOptions,
) => AiModelInfo | undefined | Promise<AiModelInfo | undefined>;

/** Configuration for {@link createAiTaskRouter}. */
export interface AiTaskRouterConfig {
  readonly registry: ProviderRegistry;
  readonly routing?: AiRoutingConfig;
  /**
   * When `true`, validate merged route and call parameters against the selected model's advertised
   * capabilities (`resolveModelInfo` or `provider.listModels`) before dispatching the call.
   */
  readonly validateModelParams?: boolean;
  /** Custom metadata lookup used when `validateModelParams` is `true` (falls back to `provider.listModels`). */
  readonly resolveModelInfo?: AiModelInfoResolver;
  /** Default timeout in milliseconds applied to calls that do not specify their own `timeoutMs`. */
  readonly defaultTimeoutMs?: number;
  /** Unified spend/audit hook invoked after every routed call (succeeded, failed, aborted or refused). */
  readonly onCall?: (record: AiCallRecord) => void | Promise<void>;
}

/**
 * Layer 3 (Task Router): resolves `{ provider, model, params }` independently per task, checks
 * provider/capability availability fail-closed, validates parameters against model metadata, and
 * emits unified spend/audit records.
 */
export interface AiTaskRouter {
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
