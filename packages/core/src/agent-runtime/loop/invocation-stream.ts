import type { AgentModelStream, AgentModelStreamPart } from '../providers/models-driver';
import { ownedProviderStream } from './owned-provider-stream';
import {
  hasProviderOrigin,
  markProviderOrigin,
  markProviderParts,
} from './provider-origin';
import { handleStreamPart } from './provider-stream-parts';
import {
  type ConsumedStepStream,
  createStreamAccumulator,
  parseProviderToolInput,
} from './provider-stream-segments';
import type { CompleteStreamPart } from './run-complete-types';

export interface StandaloneStreamResult extends ConsumedStepStream {
  readonly errorPart?: unknown;
}

/**
 * Consume one standalone `AgentModelStream` (shared by `completeText`, `completeObject`,
 * `streamComplete`, and `createModelInvocationLedger.complete`) using the exact same
 * ordered segment accumulator as the full durable runtime loop (I8).
 */
export async function consumeStandaloneDriverStream(input: {
  readonly modelStream: AgentModelStream;
  readonly abortAttempt: () => void;
  readonly onCleanupFailure?: (error: unknown) => void;
  readonly onChunk?: () => void;
  /** Sees every provider part before it is consumed (a retry asks whether a tool was called). */
  readonly onProviderPart?: (part: AgentModelStreamPart) => void;
  readonly onPart?: (part: CompleteStreamPart) => void | Promise<void>;
  readonly captureErrorUsage?: boolean;
  /**
   * The call's signal. With `captureErrorUsage`, a provider read that fails after the in-band
   * error while this is not aborted (a reset socket after `finish`) keeps the in-band failure
   * and the usage its `finish` reported, instead of replacing both with the read's error.
   */
  readonly signal?: AbortSignal;
}): Promise<StandaloneStreamResult> {
  const acc = createStreamAccumulator(input.modelStream.response);
  const noopEmit = async (): Promise<void> => undefined;
  let errorPart: unknown;
  let sawError = false;

  try {
    for await (const part of ownedProviderStream({
      stream: markProviderParts(input.modelStream.parts),
      abort: input.abortAttempt,
      onCleanupFailure: input.onCleanupFailure ?? (() => undefined),
      ...(input.signal !== undefined && { signal: input.signal }),
    })) {
      input.onChunk?.();
      input.onProviderPart?.(part);
      if (sawError) {
        if (part.type === 'finish') {
          await handleStreamPart(acc, part, noopEmit, async () => false);
        }
        continue;
      }
      if (part.type === 'error') {
        if (input.captureErrorUsage) {
          sawError = true;
          errorPart = part.error;
          acc.result.sawErrorPart = true;
          continue;
        }
        throw markProviderOrigin(part.error);
      }
      if (part.type === 'tool-call') {
        if (part.providerExecuted === true) {
          await input.onPart?.({ ...part, input: parseProviderToolInput(part.input) });
        }
      } else if (part.type !== 'finish') {
        await input.onPart?.(part);
      }
      await handleStreamPart(acc, part, noopEmit, async () => false);
    }
  } catch (error) {
    if (!sawError || input.signal?.aborted || !hasProviderOrigin(error)) throw error;
  }
  return sawError ? { ...acc.result, errorPart } : acc.result;
}
