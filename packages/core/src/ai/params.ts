import { AiGatewayError } from './errors';
import type { AiModelInfo, AiParamValidationIssue, AiTaskId } from './schemas';

/**
 * Canonical parameter aliases mapping camelCase gateway param keys to the wire names typically
 * advertised in provider catalogs (such as OpenRouter `supported_parameters`).
 */
const PARAM_WIRE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  voice: ['voice'],
  instructions: ['instructions'],
  speed: ['speed'],
  responseFormat: ['responseFormat', 'response_format'],
  sampleRate: ['sampleRate', 'sample_rate'],
  bitRate: ['bitRate', 'bit_rate'],
  language: ['language'],
  prompt: ['prompt'],
  temperature: ['temperature'],
  timestampGranularities: ['timestampGranularities', 'timestamp_granularities'],
  diarize: ['diarize'],
  maxTokens: ['maxTokens', 'max_tokens', 'max_completion_tokens'],
  topP: ['topP', 'top_p'],
  stopSequences: ['stopSequences', 'stop'],
};

function matchesSupportedParameter(
  param: string,
  supportedSet: ReadonlySet<string>,
): boolean {
  const candidates = PARAM_WIRE_ALIASES[param] ?? [param];
  return candidates.some((candidate) => supportedSet.has(candidate.toLowerCase()));
}

/**
 * Validate route/call parameters strictly against the selected model's advertised
 * {@link AiModelInfo.capabilities} metadata — never by matching substrings of the model identifier.
 */
export function validateAiModelParams(
  model: AiModelInfo,
  params: Readonly<Record<string, unknown>>,
): readonly AiParamValidationIssue[] {
  const caps = model.capabilities;
  if (caps === undefined) return [];

  const issues: AiParamValidationIssue[] = [];

  if (caps.supportedParameters !== undefined && caps.supportedParameters.length > 0) {
    const supportedSet = new Set(
      caps.supportedParameters.map((entry) => entry.toLowerCase()),
    );
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || key === 'extra') continue;
      if (!matchesSupportedParameter(key, supportedSet)) {
        issues.push({
          param: key,
          reason: 'unsupported_parameter',
          message: `Model "${model.id}" on provider "${model.provider}" does not advertise parameter "${key}"`,
        });
      }
    }
  }

  if (params.voice !== undefined) {
    if (caps.voiceInput === 'none') {
      issues.push({
        param: 'voice',
        reason: 'voice_not_supported',
        message: `Model "${model.id}" on provider "${model.provider}" does not accept a voice parameter`,
      });
    } else if (
      caps.voiceInput === 'enum' &&
      caps.voices !== undefined &&
      caps.voices.length > 0 &&
      typeof params.voice === 'string' &&
      !caps.voices.includes(params.voice)
    ) {
      issues.push({
        param: 'voice',
        reason: 'invalid_voice',
        message: `Voice "${params.voice}" is not supported by model "${model.id}" on provider "${model.provider}"`,
      });
    }
  }

  if (
    typeof params.responseFormat === 'string' &&
    caps.responseFormats !== undefined &&
    caps.responseFormats.length > 0 &&
    !caps.responseFormats.some(
      (format) => format.toLowerCase() === String(params.responseFormat).toLowerCase(),
    )
  ) {
    issues.push({
      param: 'responseFormat',
      reason: 'unsupported_format',
      message: `Response format "${params.responseFormat}" is not supported by model "${model.id}" on provider "${model.provider}"`,
    });
  }

  if (
    typeof params.speed === 'number' &&
    caps.speedRange !== undefined &&
    (params.speed < caps.speedRange.min || params.speed > caps.speedRange.max)
  ) {
    issues.push({
      param: 'speed',
      reason: 'speed_out_of_range',
      message: `Speed ${params.speed} is outside [${caps.speedRange.min}, ${caps.speedRange.max}] for model "${model.id}" on provider "${model.provider}"`,
    });
  }

  if (
    typeof params.language === 'string' &&
    caps.languages !== undefined &&
    caps.languages.length > 0 &&
    !caps.languages.some(
      (language) => language.toLowerCase() === String(params.language).toLowerCase(),
    )
  ) {
    issues.push({
      param: 'language',
      reason: 'unsupported_language',
      message: `Language "${params.language}" is not advertised by model "${model.id}" on provider "${model.provider}"`,
    });
  }

  return issues;
}

/** Throw {@link AiGatewayError} (`INVALID_MODEL_PARAMS`) when any parameter violates model capabilities. */
export function assertAiModelParams(
  model: AiModelInfo,
  params: Readonly<Record<string, unknown>>,
  context: { readonly task?: AiTaskId } = {},
): void {
  const issues = validateAiModelParams(model, params);
  if (issues.length === 0) return;
  throw new AiGatewayError(
    `Invalid parameters for model "${model.id}" on provider "${model.provider}": ${issues.map((issue) => issue.message).join('; ')}`,
    {
      code: 'INVALID_MODEL_PARAMS',
      ...(context.task !== undefined && { task: context.task }),
      capability: model.capability,
      provider: model.provider,
      model: model.id,
      details: { issues },
    },
  );
}
