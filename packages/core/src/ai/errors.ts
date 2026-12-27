import { z } from 'zod';
import type { AiCapability, AiModelId, AiProviderId, AiTaskId } from './schemas';

/** Machine-readable refusal and failure codes raised by the AI Gateway layer. */
export const AI_GATEWAY_ERROR_CODES = [
  'ROUTE_NOT_FOUND',
  'PROVIDER_NOT_FOUND',
  'PROVIDER_ALREADY_REGISTERED',
  'CAPABILITY_NOT_SUPPORTED',
  'INVALID_ROUTE_CONFIG',
  'INVALID_MODEL_PARAMS',
  'INVALID_REQUEST',
] as const;

/** Zod schema validating an {@link AiGatewayError} code. */
export const AiGatewayErrorCodeSchema = z.enum(AI_GATEWAY_ERROR_CODES);
/** Typed error code inferred from {@link AiGatewayErrorCodeSchema}. */
export type AiGatewayErrorCode = z.infer<typeof AiGatewayErrorCodeSchema>;

/** Context attached to an {@link AiGatewayError}. */
export interface AiGatewayErrorDetails {
  readonly code: AiGatewayErrorCode;
  readonly task?: AiTaskId;
  readonly capability?: AiCapability;
  readonly provider?: AiProviderId;
  readonly model?: AiModelId;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

/**
 * Typed fail-closed error thrown by {@link ProviderRegistry}, {@link AiTaskRouter} and
 * {@link AiGateway} when routing, registration, capability lookup or parameter validation fails.
 */
export class AiGatewayError extends Error {
  readonly code: AiGatewayErrorCode;
  readonly task?: AiTaskId;
  readonly capability?: AiCapability;
  readonly provider?: AiProviderId;
  readonly model?: AiModelId;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(message: string, info: AiGatewayErrorDetails) {
    super(message, info.cause !== undefined ? { cause: info.cause } : undefined);
    this.name = 'AiGatewayError';
    this.code = info.code;
    if (info.task !== undefined) this.task = info.task;
    if (info.capability !== undefined) this.capability = info.capability;
    if (info.provider !== undefined) this.provider = info.provider;
    if (info.model !== undefined) this.model = info.model;
    if (info.details !== undefined) this.details = info.details;
  }
}

/** Type guard checking whether `value` is an {@link AiGatewayError}. */
export function isAiGatewayError(value: unknown): value is AiGatewayError {
  return value instanceof AiGatewayError;
}
