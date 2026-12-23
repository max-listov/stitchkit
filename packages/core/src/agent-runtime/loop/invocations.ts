import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { z } from 'zod';
import { linkAbortSignals } from '../../internal/abort-race';
import {
  type CompletionInvocationInput,
  CompletionInvocationInputSchema,
  InvocationCallerSchema,
  InvocationStartedSchema,
  ModelInvocationRecordSchema,
  type ModelInvocationTrace,
  ModelInvocationTraceSchema,
} from '../invocation-schema';
import type { AgentModelRegistry, AgentResolvedModel } from '../providers/models';
import type { AgentModelDriver } from '../providers/models-driver';
import { AgentProviderStreamCutError } from '../providers/provider-failure';
import type { AgentRun } from '../schemas';
import {
  type PurgeInvocationPayloadsInput,
  PurgeInvocationPayloadsInputSchema,
  type PurgeInvocationPayloadsResult,
} from '../schemas-invocation-payload';
import type { AgentRuntimeStore } from '../stores/store';
import { type InvocationAttemptWriter, wrapInvocationDriver } from './invocation-attempt';
import { createInvocationPayloads, invocationHash } from './invocation-payload';
import {
  InvocationReadInputSchema,
  readInvocationPayload,
  readInvocationRecords,
} from './invocation-read';
import { consumeStandaloneDriverStream } from './invocation-stream';
import { hasProviderOrigin, markProviderOrigin } from './provider-origin';

const executingProcess = {
  instanceId: randomUUID(),
  pid: process.pid,
  hostname: hostname(),
};

export type ModelInvocationAuthorizationInput =
  | {
      context: unknown;
      conversationId: string;
      action: 'complete' | 'agent' | 'read' | 'read-payload';
      trace?: ModelInvocationTrace;
    }
  | {
      context: unknown;
      conversationId?: string;
      action: 'purge-payloads';
      trace?: undefined;
    };

export interface ModelInvocationConfig {
  store: AgentRuntimeStore;
  models: AgentModelRegistry<string>;
  /** Keep outside the event database and its archives. AES-256-GCM, exactly 32 bytes. */
  payloadKey: Uint8Array;
  maxPayloadBytes?: number;
  /** Host authentication/authorization; never return identity copied from untrusted request fields. */
  authorize(
    input: ModelInvocationAuthorizationInput,
  ):
    | z.infer<typeof InvocationCallerSchema>
    | Promise<z.infer<typeof InvocationCallerSchema>>;
  onAttempt?: InvocationAttemptWriter['onAttempt'];
}

export interface AgentInvocationScope {
  wrap(
    model: AgentResolvedModel,
    step: number,
    override?: AgentModelDriver,
  ): AgentModelDriver;
  finish(status: 'succeeded' | 'failed' | 'cancelled'): Promise<void>;
}

export interface ModelInvocationLedger {
  complete(
    input: CompletionInvocationInput,
    context: unknown,
    signal?: AbortSignal,
  ): Promise<{
    invocationId: string;
    outcome: 'succeeded' | 'failed' | 'cancelled' | 'duplicate';
    text?: string;
    /**
     * The outcome stands, but a payload artifact (e.g. exceeding `maxPayloadBytes`)
     * or terminal receipt record could not be written: why.
     */
    receiptError?: unknown;
  }>;
  read(
    input: z.infer<typeof InvocationReadInputSchema>,
    context: unknown,
  ): ReturnType<typeof readInvocationRecords>;
  readPayload(
    input: { conversationId: string; artifactId: string },
    context: unknown,
  ): ReturnType<typeof readInvocationPayload>;
  /**
   * Purge encrypted `provider/payload` bodies older than `input.before` while keeping
   * receipts intact (`readPayload` returns `{ status: 'expired', ... }` afterwards).
   */
  purgePayloads(
    input: PurgeInvocationPayloadsInput,
    context: unknown,
  ): Promise<PurgeInvocationPayloadsResult>;
}

interface AgentBinding {
  store: AgentRuntimeStore;
  start(
    input: { run: AgentRun; trace: ModelInvocationTrace },
    context: unknown,
  ): Promise<AgentInvocationScope>;
}
const agentBindings = new WeakMap<ModelInvocationLedger, AgentBinding>();
export function beginAgentInvocation(
  ledger: ModelInvocationLedger,
  store: AgentRuntimeStore,
  input: { run: AgentRun; trace: ModelInvocationTrace },
  context: unknown,
) {
  const binding = agentBindings.get(ledger);
  if (!binding || binding.store !== store)
    throw new TypeError('Agent and invocations must share the same store');
  return binding.start(input, context);
}

/** The outcome, with the first receipt that could not be written beside it. */
function withReceipt<T extends object>(
  result: T,
  writer: InvocationAttemptWriter,
): T & { receiptError?: unknown } {
  const [receiptError] = writer.receiptErrors;
  return receiptError === undefined ? result : { ...result, receiptError };
}

/** Stream one plain completion attempt through the audited model driver port. */
async function collectCompletionText(
  driver: AgentModelDriver,
  writer: InvocationAttemptWriter,
  step: number,
  input: CompletionInvocationInput,
  abortSignal: AbortSignal,
): Promise<string> {
  const attemptAbort = new AbortController();
  const link = linkAbortSignals(abortSignal, attemptAbort.signal);
  try {
    const stream = await driver.stream(
      {
        instructions: [],
        messages: [{ role: 'user', content: input.prompt }],
        tools: [],
        settings: {
          ...(input.settings?.maxOutputTokens !== undefined && {
            maxOutputTokens: input.settings.maxOutputTokens,
          }),
          ...(input.settings?.temperature !== undefined && {
            temperature: input.settings.temperature,
          }),
          ...(input.settings?.topP !== undefined && {
            topP: input.settings.topP,
          }),
          ...(input.settings?.seed !== undefined && {
            seed: input.settings.seed,
          }),
        },
        correlation: {
          conversationId: writer.identity.conversationId,
          invocationId: writer.identity.invocationId,
          attemptId: randomUUID(),
          step,
        },
      },
      link.signal,
    );
    const consumed = await consumeStandaloneDriverStream({
      modelStream: stream,
      abortAttempt: () =>
        attemptAbort.abort(new Error('Completion released provider stream')),
      onCleanupFailure: (error) => {
        writer.receiptErrors.push(error);
      },
    });
    if (!consumed.finishPart) {
      throw markProviderOrigin(
        new AgentProviderStreamCutError('Provider stream ended without a finish event', {
          provider: driver.provider,
        }),
      );
    }
    if (consumed.finishPart.finishReason === 'error') {
      throw markProviderOrigin(new Error('Provider returned an error finish reason'));
    }
    return consumed.stepText;
  } finally {
    link.release();
  }
}

/** Each model in order until one answers; only a provider failure moves on. */
async function generateWithFallback(
  models: ModelInvocationConfig['models'],
  writer: InvocationAttemptWriter,
  input: CompletionInvocationInput,
  abortSignal: AbortSignal,
): Promise<string> {
  for (const [step, key] of input.models.entries()) {
    abortSignal.throwIfAborted();
    const selected = models.resolve(key);
    try {
      const driver = wrapInvocationDriver(writer, selected, step);
      return await collectCompletionText(driver, writer, step, input, abortSignal);
    } catch (error) {
      if (
        !hasProviderOrigin(error) ||
        abortSignal.aborted ||
        step === input.models.length - 1
      )
        throw error;
    }
  }
  throw new Error('No completion model attempt available');
}

function finishInvocation(
  writer: InvocationAttemptWriter,
  status: 'succeeded' | 'failed' | 'cancelled',
  failure?: { artifactId: string; payloadSha256: string },
) {
  return writer.append({
    ...writer.identity,
    type: 'invocation/finished',
    status,
    ...(failure && { failure }),
  });
}

async function runCompletion(
  config: ModelInvocationConfig,
  payloads: ReturnType<typeof createInvocationPayloads>,
  writer: InvocationAttemptWriter,
  input: CompletionInvocationInput,
  signal: AbortSignal | undefined,
) {
  const invocationId = writer.identity.invocationId;
  const deadline = AbortSignal.timeout(input.timeoutMs);
  const { signal: abortSignal, release } = linkAbortSignals(signal, deadline);
  let text: string;
  try {
    text = await generateWithFallback(config.models, writer, input, abortSignal);
  } catch (error) {
    const status: 'cancelled' | 'failed' = abortSignal.aborted ? 'cancelled' : 'failed';
    release();
    try {
      const artifact = await payloads.write(writer.identity, { error });
      await finishInvocation(writer, status, {
        artifactId: artifact.artifactId,
        payloadSha256: artifact.sha256,
      });
    } catch (receiptError) {
      writer.receiptErrors.push(receiptError);
      await finishInvocation(writer, status).catch((appendError: unknown) => {
        writer.receiptErrors.push(appendError);
      });
    }
    return withReceipt({ invocationId, outcome: status }, writer);
  }
  release();
  try {
    await finishInvocation(writer, 'succeeded');
  } catch (receiptError) {
    writer.receiptErrors.push(receiptError);
  }
  return withReceipt({ invocationId, outcome: 'succeeded' as const, text }, writer);
}

/** One canonical provider ledger for plain completions and agent tool loops. */
export function createModelInvocationLedger(
  config: ModelInvocationConfig,
): ModelInvocationLedger {
  const { store } = config;
  const appendOnce = store.appendEventOnce?.bind(store);
  if (!appendOnce)
    throw new TypeError('Model invocations require atomic store.appendEventOnce');
  const maxPayloadBytes = z
    .int()
    .min(1_024)
    .max(64 * 1024 * 1024)
    .parse(config.maxPayloadBytes ?? 4 * 1024 * 1024);
  const payloads = createInvocationPayloads(store, config.payloadKey, maxPayloadBytes);
  const authorize = async (input: ModelInvocationAuthorizationInput) =>
    InvocationCallerSchema.parse(await config.authorize(input));

  const start = async (input: {
    conversationId: string;
    key: string;
    trace: ModelInvocationTrace;
    mode: 'completion' | 'agent';
    context: unknown;
    requested: unknown;
    models: string[];
    runId?: string;
  }) => {
    const trace = ModelInvocationTraceSchema.parse(input.trace);
    const caller = await authorize({
      context: input.context,
      conversationId: input.conversationId,
      action: input.mode === 'completion' ? 'complete' : 'agent',
      trace,
    });
    const fingerprint = invocationHash({
      mode: input.mode,
      caller,
      trace,
      requested: input.requested,
    });
    const identity = {
      conversationId: input.conversationId,
      invocationId: randomUUID(),
      operationId: trace.operationId,
      ...(input.runId && { runId: input.runId }),
    };
    const started = InvocationStartedSchema.parse({
      ...identity,
      type: 'invocation/started',
      mode: input.mode,
      trace,
      caller,
      executingProcess,
      fingerprint,
      requested: { models: input.models, payloadSha256: invocationHash(input.requested) },
    });
    const admission = await appendOnce(
      {
        conversationId: input.conversationId,
        kind: 'invocation/started',
        payload: started,
      },
      input.key,
    );
    const previous = InvocationStartedSchema.parse(admission.event.payload);
    if (previous.fingerprint !== fingerprint)
      throw new Error('Invocation idempotency key conflicts with an existing request');
    const writer: InvocationAttemptWriter = {
      identity: { ...identity, invocationId: previous.invocationId },
      process: executingProcess,
      payloads,
      onAttempt: config.onAttempt,
      receiptErrors: [],
      async append(record) {
        const parsed = ModelInvocationRecordSchema.parse(record);
        await store.appendEvent({
          conversationId: input.conversationId,
          kind: parsed.type,
          payload: parsed,
        });
      },
    };
    return { writer, duplicate: admission.outcome === 'duplicate' };
  };

  const ledger: ModelInvocationLedger = {
    async complete(rawInput, context, signal) {
      const input = CompletionInvocationInputSchema.parse(rawInput);
      const { writer, duplicate } = await start({
        conversationId: input.conversationId,
        key: `completion:${input.idempotencyKey}`,
        trace: input.trace,
        mode: 'completion',
        context,
        requested: input,
        models: input.models,
      });
      if (duplicate)
        return { invocationId: writer.identity.invocationId, outcome: 'duplicate' };
      return runCompletion(config, payloads, writer, input, signal);
    },
    async read(rawInput, context) {
      const input = InvocationReadInputSchema.parse(rawInput);
      await authorize({ context, conversationId: input.conversationId, action: 'read' });
      return readInvocationRecords(store, input);
    },
    async readPayload(input, context) {
      await authorize({
        context,
        conversationId: input.conversationId,
        action: 'read-payload',
      });
      return readInvocationPayload(store, payloads, input);
    },
    async purgePayloads(rawInput, context) {
      const input = PurgeInvocationPayloadsInputSchema.parse(rawInput);
      await authorize({
        context,
        ...(input.conversationId !== undefined && {
          conversationId: input.conversationId,
        }),
        action: 'purge-payloads',
      });
      if (!store.purgeExpiredPayloads) {
        throw new TypeError(
          'Model invocation payload purge requires store.purgeExpiredPayloads',
        );
      }
      return store.purgeExpiredPayloads(input);
    },
  };
  agentBindings.set(ledger, {
    store,
    async start(input, context) {
      const { conversationId, id: runId } = input.run;
      const view = await store.loadRun({ conversationId, runId });
      if (
        view?.run.state !== 'running' ||
        view.run.ownerId !== input.run.ownerId ||
        view.run.fencingToken !== input.run.fencingToken
      ) {
        throw new Error('Invocation requires an owned running agent run');
      }
      const { writer } = await start({
        conversationId,
        runId,
        trace: input.trace,
        key: `agent:${runId}`,
        context,
        mode: 'agent',
        models: [],
        requested: { runId },
      });
      return {
        wrap: (selected, step, override) =>
          wrapInvocationDriver(writer, selected, step, override),
        finish: (status) => finishInvocation(writer, status),
      };
    },
  });
  return ledger;
}
