import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type AgentModelDriver,
  type AgentModelStreamPart,
  AgentProviderError,
  AgentRetryExhaustedError,
  type CompleteStreamPart,
  completeObject,
  completeText,
  streamComplete,
} from '../src/entrypoints/agent-runtime';
import {
  openRouterProvider,
  openRouterSpendProvider,
} from '../src/entrypoints/agent-runtime/openrouter';
import {
  createSpendGateway,
  runWithSpendAttribution,
  type SpendAttempt,
  SpendGatewayError,
  type SpendLedgerStore,
  type SpendReceipt,
  type SpendRecord,
} from '../src/entrypoints/spend';
import { defineAgentTool } from '../src/entrypoints/tools';
import { instanceOf, shaped } from './support/narrow';

const API_ROOT = 'https://openrouter.example/api/v1';

function usage(input: number, output: number, cost?: number) {
  return {
    inputTokens: { value: input, provenance: 'provider-reported' as const },
    outputTokens: { value: output, provenance: 'provider-reported' as const },
    ...(cost !== undefined && {
      cost: { value: cost, provenance: 'provider-reported' as const },
    }),
  };
}

function createMemorySpendStore() {
  const byId = new Map<string, SpendRecord>();
  const settledWaiters = new Map<string, () => void>();
  const store: SpendLedgerStore = {
    async begin(attempt: SpendAttempt) {
      byId.set(attempt.attemptId, { attempt });
    },
    async settle(receipt: SpendReceipt) {
      const existing = byId.get(receipt.attemptId);
      if (existing) byId.set(receipt.attemptId, { ...existing, receipt });
      settledWaiters.get(receipt.attemptId)?.();
      settledWaiters.delete(receipt.attemptId);
    },
  };
  return {
    store,
    records: (): SpendRecord[] => [...byId.values()],
    async waitSettled(expectedCount: number, timeoutMs = 1_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const current = [...byId.values()];
        if (
          current.length >= expectedCount &&
          current.every((record) => record.receipt !== undefined)
        ) {
          return;
        }
        await Bun.sleep(5);
      }
    },
  };
}

function sseChunk(model: string, delta: Record<string, unknown>, finish: string | null) {
  return `data: ${JSON.stringify({
    id: 'gen-fallback',
    object: 'chat.completion.chunk',
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

function sseUsage(model: string) {
  return `data: ${JSON.stringify({
    id: 'gen-fallback',
    object: 'chat.completion.chunk',
    model,
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 4, cost: 0.00002 },
  })}\n\ndata: [DONE]\n\n`;
}

function fastSseResponse(model: string, text: string): Response {
  return new Response(
    `${sseChunk(model, { content: text }, null)}${sseChunk(model, {}, 'stop')}${sseUsage(model)}`,
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

describe('standalone completion fallback before first substantive part', () => {
  test('says what each discarded model failed with, and which one answered', async () => {
    const driver = (
      modelId: string,
      stream: AgentModelDriver['stream'],
    ): AgentModelDriver => ({ provider: 'synthetic', modelId, stream });
    const discarded: { modelId?: string; error: AgentProviderError }[] = [];
    const result = await completeText({
      driver: driver('first/busy', async () => {
        throw new AgentProviderError('Busy', {
          provider: 'synthetic',
          statusCode: 503,
          requestId: 'req-1',
        });
      }),
      fallback: {
        firstPartTimeoutMs: 30,
        drivers: [
          driver('second/slow', () => new Promise(() => undefined)),
          driver('third/fast:online', async () => ({
            parts: (async function* (): AsyncGenerator<AgentModelStreamPart> {
              yield { type: 'text-start', id: 't' };
              yield { type: 'text-delta', id: 't', delta: 'Here.' };
              yield { type: 'text-end', id: 't' };
              yield { type: 'finish', finishReason: 'stop', usage: usage(1, 1) };
            })(),
          })),
        ],
      },
      prompt: 'hello',
      onAttemptDiscarded: ({ model, error }) => {
        discarded.push({
          ...(model && { modelId: model.modelId }),
          error: instanceOf(error, AgentProviderError),
        });
      },
    });
    expect(discarded.map(({ modelId }) => modelId)).toEqual([
      'first/busy',
      'second/slow',
    ]);
    expect(discarded[0]?.error).toMatchObject({ statusCode: 503, requestId: 'req-1' });
    expect(discarded[0]?.error.deadline).toBeUndefined();
    expect(discarded[1]?.error.deadline).toBe('first-part');
    expect(result.steps.at(-1)?.model?.modelId).toBe('third/fast:online');
  });

  test('falls back when primary stalls past firstPartTimeoutMs and records both attempts in stitchkit/spend', async () => {
    const ledger = createMemorySpendStore();
    const sentModels: string[] = [];
    let primaryAborted = false;
    const gateway = createSpendGateway({
      store: ledger.store,
      providers: [
        openRouterSpendProvider({
          apiKey: () => 'fallback-test-key',
          baseUrl: API_ROOT,
        }),
      ],
      fetch: async (request) => {
        const body = shaped(
          await request.clone().json(),
          z.looseObject({ model: z.string() }),
        );
        sentModels.push(body.model);
        if (body.model === 'primary/slow') {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              // Keepalive comment + empty role/content preamble must NOT disarm firstPartTimeoutMs.
              controller.enqueue(encoder.encode(': OPENROUTER PROCESSING\n\n'));
              controller.enqueue(
                encoder.encode(
                  sseChunk(body.model, { role: 'assistant', content: '' }, null),
                ),
              );
              request.signal.addEventListener(
                'abort',
                () => {
                  primaryAborted = true;
                  controller.error(request.signal.reason);
                },
                { once: true },
              );
            },
          });
          return new Response(stream, {
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return fastSseResponse(body.model, 'Spare answered.');
      },
    });

    const provider = openRouterProvider({
      apiKey: 'replaced-by-gateway',
      baseUrl: API_ROOT,
      fetch: gateway.fetchFor('openrouter'),
    });
    const primary = provider.create('primary/slow');
    const spare = provider.create('spare/fast');

    const stream = runWithSpendAttribution({ purpose: 'fallback-proof' }, () =>
      streamComplete({
        driver: primary,
        fallback: { drivers: [spare], firstPartTimeoutMs: 40 },
        prompt: 'hello',
      }),
    );

    const seen: CompleteStreamPart[] = [];
    for await (const part of stream.parts) seen.push(part);
    const result = await stream.result;

    await ledger.waitSettled(2);
    expect(primaryAborted).toBe(true);
    expect(sentModels).toEqual(['primary/slow', 'spare/fast']);
    expect(result.text).toBe('Spare answered.');
    expect(result.steps[0]?.model).toEqual({
      provider: 'openrouter',
      modelId: 'spare/fast',
    });

    const resetPart = seen.find((part) => part.type === 'attempt-reset');
    expect(resetPart).toMatchObject({
      type: 'attempt-reset',
      attempt: 1,
      reason: 'timeout',
      model: { provider: 'openrouter', modelId: 'primary/slow' },
    });

    const records = ledger.records();
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.receipt?.outcome)).toEqual([
      'aborted',
      'succeeded',
    ]);
    expect(records[1]?.receipt?.facts.resolvedModel).toBe('spare/fast');
  });

  test('does not fall back or abort after the first substantive part arrives', async () => {
    let spareCalls = 0;
    const midStreamFailure = new AgentProviderError('socket reset mid-stream', {
      provider: 'test',
      failureReason: 'stream-cut',
    });

    const steadyDriver: AgentModelDriver = {
      provider: 'test',
      modelId: 'primary/steady',
      async stream() {
        return {
          parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
            yield { type: 'text-delta', id: 't1', delta: 'First ' };
            await Bun.sleep(80);
            yield { type: 'text-delta', id: 't1', delta: 'second.' };
            yield { type: 'finish', finishReason: 'stop', usage: usage(5, 3) };
          })(),
        };
      },
    };
    const spareDriver: AgentModelDriver = {
      provider: 'test',
      modelId: 'spare/unused',
      async stream() {
        spareCalls += 1;
        return {
          parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
            yield { type: 'text-delta', id: 't1', delta: 'Spare' };
            yield { type: 'finish', finishReason: 'stop', usage: usage(5, 1) };
          })(),
        };
      },
    };

    const steady = await completeText({
      driver: steadyDriver,
      fallback: { drivers: [spareDriver], firstPartTimeoutMs: 40 },
      prompt: 'steady',
    });
    expect(steady.text).toBe('First second.');
    expect(steady.steps[0]?.model).toEqual({
      provider: 'test',
      modelId: 'primary/steady',
    });
    expect(spareCalls).toBe(0);

    const brokenAfterStart: AgentModelDriver = {
      provider: 'test',
      modelId: 'primary/broken-mid',
      async stream() {
        return {
          parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
            yield { type: 'text-delta', id: 't1', delta: 'Started' };
            throw midStreamFailure;
          })(),
        };
      },
    };

    const brokenStream = streamComplete({
      driver: brokenAfterStart,
      fallback: { drivers: [spareDriver], firstPartTimeoutMs: 200 },
      prompt: 'break mid-stream',
    });
    const deltas: string[] = [];
    const iterError = await (async () => {
      try {
        for await (const part of brokenStream.parts) {
          if (part.type === 'text-delta') deltas.push(part.delta);
        }
        return null;
      } catch (error) {
        return error;
      }
    })();
    const resultError = await brokenStream.result.then(
      () => null,
      (error: unknown) => error,
    );
    expect(deltas).toEqual(['Started']);
    expect(iterError).toBe(midStreamFailure);
    expect(resultError).toBe(midStreamFailure);
    expect(spareCalls).toBe(0);
  });

  test('caller abort never invokes a spare driver', async () => {
    const caller = new AbortController();
    let primaryCalls = 0;
    let spareCalls = 0;
    const hangingPrimary: AgentModelDriver = {
      provider: 'test',
      modelId: 'primary/hang',
      async stream(_req, signal) {
        primaryCalls += 1;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    };
    const spare: AgentModelDriver = {
      provider: 'test',
      modelId: 'spare/never',
      async stream() {
        spareCalls += 1;
        throw new Error('must not run');
      },
    };

    setTimeout(() => caller.abort(new Error('user cancelled')), 15);
    const err = await completeText({
      driver: hangingPrimary,
      fallback: { drivers: [spare], firstPartTimeoutMs: 500 },
      signal: caller.signal,
      prompt: 'cancel me',
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(instanceOf(err, Error).message).toBe('user cancelled');
    expect(primaryCalls).toBe(1);
    expect(spareCalls).toBe(0);
  });

  test('SpendGatewayError refusal stops immediately and never invokes a spare driver', async () => {
    const ledger = createMemorySpendStore();
    const sentModels: string[] = [];
    const gateway = createSpendGateway({
      store: ledger.store,
      admit: () => {
        throw new Error('monthly spend ceiling reached');
      },
      providers: [
        openRouterSpendProvider({
          apiKey: () => 'refused-key',
          baseUrl: API_ROOT,
        }),
      ],
      fetch: async (request) => {
        const body = shaped(
          await request.clone().json(),
          z.looseObject({ model: z.string() }),
        );
        sentModels.push(body.model);
        return fastSseResponse(body.model, 'never');
      },
    });
    const provider = openRouterProvider({
      apiKey: 'replaced-by-gateway',
      baseUrl: API_ROOT,
      fetch: gateway.fetchFor('openrouter'),
    });

    const err = await runWithSpendAttribution({ purpose: 'ceiling-check' }, () =>
      completeText({
        driver: provider.create('capped/one'),
        fallback: { drivers: [provider.create('capped/two')] },
        prompt: 'hello',
      }),
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(err).toBeInstanceOf(Error);
    let foundSpendError = false;
    for (let cur: unknown = err; cur instanceof Error; cur = cur.cause) {
      if (cur instanceof SpendGatewayError) {
        foundSpendError = true;
        break;
      }
    }
    expect(foundSpendError).toBe(true);
    expect(sentModels).toEqual([]);
    expect(ledger.records().map((record) => record.receipt?.outcome)).toEqual([
      'refused',
    ]);
  });

  test('throws AgentRetryExhaustedError naming every failed model and enforces firstPartTimeoutMs on the last model', async () => {
    const first: AgentModelDriver = {
      provider: 'alpha',
      modelId: 'alpha/one',
      async stream() {
        throw new AgentProviderError('upstream 503', {
          provider: 'alpha',
          statusCode: 503,
        });
      },
    };
    const second: AgentModelDriver = {
      provider: 'beta',
      modelId: 'beta/two',
      async stream(_req, signal) {
        return {
          parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
            yield { type: 'ping' };
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
            });
          })(),
        };
      },
    };

    const err = await completeText({
      driver: first,
      fallback: { drivers: [second], firstPartTimeoutMs: 40 },
      prompt: 'fail all',
    }).then(
      () => null,
      (error: unknown) => error,
    );

    const exhausted = instanceOf(err, AgentRetryExhaustedError);
    expect(exhausted.attempts).toHaveLength(2);
    expect(exhausted.attempts[0]?.model).toEqual({
      provider: 'alpha',
      modelId: 'alpha/one',
    });
    expect(exhausted.attempts[0]?.failure.reason).toBe('server-error');
    expect(exhausted.attempts[1]?.model).toEqual({
      provider: 'beta',
      modelId: 'beta/two',
    });
    expect(exhausted.attempts[1]?.failure.reason).toBe('timeout');
  });

  test('exhausts retries of the primary before switching to the spare and keeps the winning model on later steps', async () => {
    const order: string[] = [];
    const primary: AgentModelDriver = {
      provider: 'test',
      modelId: 'primary/flaky',
      async stream() {
        order.push('primary');
        throw new AgentProviderError('rate limited', {
          provider: 'test',
          statusCode: 429,
        });
      },
    };
    let spareStep = 0;
    const spare: AgentModelDriver = {
      provider: 'test',
      modelId: 'spare/reliable',
      async stream() {
        order.push('spare');
        spareStep += 1;
        if (spareStep === 1) {
          return {
            parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
              yield {
                type: 'tool-call',
                toolCallId: 'c1',
                toolName: 'ping',
                input: '{}',
              };
              yield {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: usage(5, 2),
              };
            })(),
          };
        }
        return {
          parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
            yield { type: 'text-delta', id: 't1', delta: '{"ok":true}' };
            yield { type: 'finish', finishReason: 'stop', usage: usage(7, 4) };
          })(),
        };
      },
    };

    const result = await completeObject({
      driver: primary,
      fallback: { drivers: [spare] },
      retry: { maxAttempts: 2, delayMs: () => 1 },
      schema: z.strictObject({ ok: z.boolean() }),
      maxSteps: 3,
      tools: {
        ping: defineAgentTool({
          description: 'ping',
          input: z.strictObject({}),
          execute: async () => ({ pong: true }),
        }),
      },
      prompt: 'run tool then answer',
    });

    expect(result.object).toEqual({ ok: true });
    // Primary retried twice (maxAttempts: 2), then spare handled BOTH step 0 and step 1.
    expect(order).toEqual(['primary', 'primary', 'spare', 'spare']);
    expect(result.steps.map((step) => step.model)).toEqual([
      { provider: 'test', modelId: 'spare/reliable' },
      { provider: 'test', modelId: 'spare/reliable' },
    ]);
  });

  test('validates fallback.firstPartTimeoutMs as a positive timer duration', async () => {
    const dummy: AgentModelDriver = {
      provider: 'test',
      modelId: 'dummy',
      async stream() {
        return {
          parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
            yield { type: 'finish', finishReason: 'stop', usage: usage(1, 1) };
          })(),
        };
      },
    };
    await expect(
      completeText({
        driver: dummy,
        fallback: { firstPartTimeoutMs: 0 },
        prompt: 'invalid',
      }),
    ).rejects.toThrow(RangeError);
  });

  test('fails over when primary emits an in-band error part before any substantive output', async () => {
    const primary: AgentModelDriver = {
      provider: 'alpha',
      modelId: 'alpha/error-stream',
      async stream() {
        return {
          parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
            yield {
              type: 'response-metadata',
              id: 'req-1',
              modelId: 'alpha/error-stream',
            };
            yield {
              type: 'error',
              error: new AgentProviderError('overloaded stream', {
                provider: 'alpha',
                statusCode: 502,
              }),
            };
          })(),
        };
      },
    };
    const spare: AgentModelDriver = {
      provider: 'beta',
      modelId: 'beta/ok',
      async stream() {
        return {
          parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
            yield { type: 'text-delta', id: 't1', delta: 'Recovered from error part.' };
            yield { type: 'finish', finishReason: 'stop', usage: usage(4, 5) };
          })(),
        };
      },
    };

    const parts: CompleteStreamPart[] = [];
    const stream = streamComplete({
      driver: primary,
      fallback: { drivers: [spare] },
      prompt: 'hi',
    });
    for await (const part of stream.parts) parts.push(part);
    const result = await stream.result;
    expect(result.text).toBe('Recovered from error part.');
    expect(result.steps[0]?.model).toEqual({ provider: 'beta', modelId: 'beta/ok' });
    // Preamble metadata from the failed primary must never leak to consumers.
    expect(parts.some((p) => p.type === 'response-metadata' && p.id === 'req-1')).toBe(
      false,
    );
    expect(parts.find((p) => p.type === 'attempt-reset')).toMatchObject({
      type: 'attempt-reset',
      attempt: 1,
      model: { provider: 'alpha', modelId: 'alpha/error-stream' },
      reason: 'server-error',
    });
  });

  const down = (modelId: string): AgentModelDriver => ({
    provider: 'test',
    modelId,
    async stream() {
      throw new AgentProviderError(`${modelId} is down`, {
        provider: 'test',
        statusCode: 503,
      });
    },
  });
  const answering = (
    modelId: string,
    parts: readonly AgentModelStreamPart[],
  ): AgentModelDriver => ({
    provider: 'test',
    modelId,
    async stream() {
      return {
        parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
          yield* parts;
          yield { type: 'finish', finishReason: 'stop', usage: usage(1, 1) };
        })(),
      };
    },
  });
  const toolThenText = (modelId: string): AgentModelDriver => {
    let calls = 0;
    return {
      provider: 'test',
      modelId,
      async stream() {
        calls += 1;
        const first = calls === 1;
        return {
          parts: (async function* (): AsyncIterable<AgentModelStreamPart> {
            if (first) {
              yield {
                type: 'tool-call',
                toolCallId: 'c1',
                toolName: 'ping',
                input: '{}',
              };
            } else yield { type: 'text-delta', id: 't1', delta: modelId };
            yield {
              type: 'finish',
              finishReason: first ? 'tool-calls' : 'stop',
              usage: usage(1, 1),
            };
          })(),
        };
      },
    };
  };
  const tools = {
    ping: defineAgentTool({
      description: 'ping',
      input: z.strictObject({}),
      execute: async () => ({ pong: true }),
    }),
  };

  test('prepareStep is told the model that answered, not the one that failed', async () => {
    const told: string[] = [];
    const result = await completeText({
      driver: down('primary'),
      fallback: { drivers: [toolThenText('spare')] },
      tools,
      maxSteps: 3,
      prompt: 'hi',
      prepareStep: ({ driver }) => {
        told.push(driver.modelId);
        return { driver };
      },
    });
    expect(told).toEqual(['primary', 'spare']);
    expect(result.text).toBe('spare');
  });

  test('a model prepareStep chose for one step does not stay when nothing failed over', async () => {
    const chosen = toolThenText('chosen');
    const result = await completeText({
      driver: answering('primary', [{ type: 'text-delta', id: 't1', delta: 'primary' }]),
      fallback: { drivers: [down('spare')] },
      tools,
      maxSteps: 3,
      prompt: 'hi',
      prepareStep: ({ stepNumber }) =>
        stepNumber === 0 ? { driver: chosen } : undefined,
    });
    expect(result.steps.map((step) => step.model?.modelId)).toEqual([
      'chosen',
      'primary',
    ]);
  });

  test('a spare that breaks mid-answer still names why the first model failed', async () => {
    const error = await completeText({
      driver: down('primary'),
      fallback: {
        drivers: [
          answering('spare', [
            { type: 'text-delta', id: 't1', delta: 'Started' },
            {
              type: 'error',
              error: new AgentProviderError('cut', {
                provider: 'test',
                failureReason: 'stream-cut',
              }),
            },
          ]),
        ],
      },
      prompt: 'hi',
    }).catch((caught: unknown) => caught);
    expect(
      instanceOf(error, AgentRetryExhaustedError).attempts.map((attempt) => [
        attempt.model?.modelId,
        attempt.failure.reason,
      ]),
    ).toEqual([
      ['primary', 'server-error'],
      ['spare', 'stream-cut'],
    ]);
  });

  test('what comes before the answer is held whole, and pings pass at once', async () => {
    const seen: CompleteStreamPart[] = [];
    const starts = Array.from(
      { length: 100 },
      (_, at): AgentModelStreamPart => ({ type: 'text-start', id: `t${at}` }),
    );
    const stream = streamComplete({
      driver: answering('primary', [
        { type: 'ping' },
        ...starts,
        { type: 'text-delta', id: 't99', delta: 'Hello' },
      ]),
      fallback: { drivers: [down('spare')] },
      prompt: 'hi',
    });
    for await (const part of stream.parts) seen.push(part);
    expect(seen[0]?.type).toBe('ping');
    expect(seen.filter((part) => part.type === 'text-start')).toHaveLength(100);
  });
});
