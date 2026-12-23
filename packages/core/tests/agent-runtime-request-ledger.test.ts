import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import { createBunSqliteAgentRuntimeStore } from '../src/agent-runtime/stores/sqlite-bun';
import {
  createAgentObservability,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { fromAiSdkModel } from '../src/entrypoints/agent-runtime/ai-sdk';
import { defineAgentTool } from '../src/entrypoints/tools';
import type { ModelStreamPart } from './support/model-stream-part';
import { shaped } from './support/narrow';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

/** Two steps: a tool call, then an answer. */
function twoStepModel() {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      call += 1;
      const chunks: ModelStreamPart[] =
        call % 2 === 1
          ? [
              {
                type: 'tool-call',
                toolCallId: `call-${call}`,
                toolName: 'echo',
                input: '{}',
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage,
              },
            ]
          : [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'done' },
              { type: 'text-end', id: 't' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: undefined },
                usage,
              },
            ];
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
}

describe('the request ledger', () => {
  test('keeps provider response identity in observability and memory/SQLite ledgers', async () => {
    for (const kind of ['memory', 'sqlite']) {
      const filename = join(tmpdir(), `stitchkit-response-${crypto.randomUUID()}.sqlite`);
      const sqlite =
        kind === 'sqlite' ? createBunSqliteAgentRuntimeStore({ filename }) : undefined;
      const store = sqlite?.store ?? createMemoryAgentRuntimeStore();
      const observed: unknown[] = [];
      const observability = createAgentObservability({
        write: (event) => {
          observed.push(event);
        },
      });
      const runtime = createAgentRuntime({
        protocol: defineAgentProtocol({
          context: z.object({}),
          inputMetadata: z.object({}),
        }),
        store,
        models: {
          resolve: () => ({
            descriptor: {
              provider: 'test',
              modelId: 'identity-model',
              contextWindow: 8_000,
              capabilities: [],
            },
            // The upstream name is the ADAPTER's to read: the neutral runtime
            // carries what its model resolves and never learns one gateway's
            // metadata key. `openRouterProvider` supplies this in production,
            // and its own reading of `openrouter.provider` is pinned beside it.
            driver: fromAiSdkModel(
              new MockLanguageModelV4({
                doStream: async () => ({
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'response-metadata',
                        id: 'gen-1',
                        modelId: 'identity-model',
                        timestamp: new Date(0),
                      },
                      { type: 'text-start', id: 't' },
                      { type: 'text-delta', id: 't', delta: 'done' },
                      { type: 'text-end', id: 't' },
                      {
                        type: 'finish',
                        finishReason: { unified: 'stop', raw: undefined },
                        usage,
                        providerMetadata: {
                          openrouter: { provider: 'DeepInfra', ignored: true },
                        },
                      },
                    ],
                  }),
                }),
              }),
              {
                resolveResponseProvider: ({ providerMetadata }) => {
                  const metadata = shaped(
                    providerMetadata,
                    z
                      .looseObject({
                        openrouter: z
                          .looseObject({ provider: z.unknown().optional() })
                          .optional(),
                      })
                      .optional(),
                  );
                  const name = metadata?.openrouter?.provider;
                  return typeof name === 'string' ? name : undefined;
                },
              },
            ),
          }),
        },
        prompt: () => ({
          instructions: 'x',
          sections: [],
          instructionTokens: { provenance: 'unavailable' },
          contextDecision: 'unavailable',
        }),
        tools: () => ({}),
        observe: observability,
      });
      expect(
        (
          await runtime.submit({
            conversationId: `identity-${kind}`,
            idempotencyKey: 'identity-input',
            context: {},
            parts: [{ type: 'text', text: 'go' }],
          }).result
        ).reason,
      ).toBe('success');
      await observability.flush();
      expect(observed).toContainEqual(
        expect.objectContaining({
          type: 'step-finished',
          response: {
            id: 'gen-1',
            provider: 'DeepInfra',
            modelId: 'identity-model',
            timestamp: '1970-01-01T00:00:00.000Z',
          },
        }),
      );
      await runtime.close();
      await observability.close();

      const expectedUsage = {
        inputTokens: { value: 1, provenance: 'provider-reported' },
        outputTokens: { value: 1, provenance: 'provider-reported' },
        reasoningTokens: { provenance: 'unavailable' },
        cacheReadTokens: { provenance: 'unavailable' },
        cacheWriteTokens: { provenance: 'unavailable' },
        cost: { provenance: 'unavailable' },
      };
      if (sqlite) {
        await sqlite.close();
        const reopened = createBunSqliteAgentRuntimeStore({
          filename,
          initialize: false,
        });
        const responses = (
          await reopened.store.readEvents({
            conversationId: `identity-${kind}`,
            limit: 100,
          })
        ).items.filter((event) => event.kind === 'provider/response');
        expect(responses.map((event) => event.payload)).toEqual([
          {
            runId: expect.any(String),
            attempt: 1,
            stepNumber: 0,
            response: {
              id: 'gen-1',
              provider: 'DeepInfra',
              modelId: 'identity-model',
              timestamp: '1970-01-01T00:00:00.000Z',
            },
            usage: expectedUsage,
          },
        ]);
        await reopened.close();
        await rm(filename, { force: true });
      } else {
        const responses = (
          await store.readEvents({ conversationId: `identity-${kind}`, limit: 100 })
        ).items.filter((event) => event.kind === 'provider/response');
        expect(responses.map((event) => event.payload)).toEqual([
          {
            runId: expect.any(String),
            attempt: 1,
            stepNumber: 0,
            response: {
              id: 'gen-1',
              provider: 'DeepInfra',
              modelId: 'identity-model',
              timestamp: '1970-01-01T00:00:00.000Z',
            },
            usage: expectedUsage,
          },
        ]);
      }
    }
  });

  /**
   * Every step used to write every message of its history; two runs of a
   * conversation wrote the whole history four times. A body is now written
   * once, and each request names its bodies by hash.
   */
  test('writes each message body once across steps and runs, and every request is checkable', async () => {
    const store = createMemoryAgentRuntimeStore();
    const runtime = createAgentRuntime({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
      }),
      store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'test',
            modelId: 'two-step',
            contextWindow: 8_000,
            capabilities: [],
          },
          driver: fromAiSdkModel(twoStepModel()),
        }),
      },
      prompt: () => ({
        instructions: 'x',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: () => ({
        echo: defineAgentTool({
          description: 'e',
          input: z.object({}),
          execute: async () => 'ok',
        }),
      }),
      loop: { maxSteps: 4 },
    });
    for (const key of ['one', 'two']) {
      const result = await runtime.submit({
        conversationId: 'ledger',
        idempotencyKey: key,
        context: {},
        parts: [{ type: 'text', text: `ask ${key}` }],
      }).result;
      expect(result.reason).toBe('success');
    }
    const events = (await store.readEvents({ conversationId: 'ledger', limit: 1_000 }))
      .items;
    const bodies = events.filter((event) => event.kind === 'provider/message');
    const requests = events.filter((event) => event.kind === 'provider/request');
    // Two runs × two steps.
    expect(requests).toHaveLength(4);
    // Distinct bodies only: the shas across all requests, deduplicated, equal the bodies written.
    const shas = new Set(
      requests.flatMap(
        (event) =>
          shaped(event.payload, z.looseObject({ messageShas: z.array(z.string()) }))
            .messageShas,
      ),
    );
    expect(
      bodies
        .map(
          (event) => shaped(event.payload, z.looseObject({ sha256: z.string() })).sha256,
        )
        .sort(),
    ).toEqual([...shas].sort());
    // Written once each, and fewer than the sum over requests.
    expect(bodies).toHaveLength(shas.size);
    expect(shas.size).toBeLessThan(
      requests.reduce(
        (n, event) =>
          n +
          shaped(event.payload, z.looseObject({ messageShas: z.array(z.string()) }))
            .messageShas.length,
        0,
      ),
    );
    // Every request's body hash is reproducible from its parts.
    for (const event of requests) {
      const payload = shaped(
        event.payload,
        z.looseObject({
          instructionsSha256: z.string(),
          messageShas: z.array(z.string()),
          bodySha256: z.string(),
          attempt: z.number(),
          stepNumber: z.number(),
        }),
      );
      const expected = createHash('sha256')
        .update(payload.instructionsSha256)
        .update(payload.messageShas.join(','))
        .digest('hex');
      expect(payload.bodySha256).toBe(expected);
      expect(payload.attempt).toBe(1);
    }
    expect(
      requests.map(
        (event) =>
          shaped(event.payload, z.looseObject({ stepNumber: z.number() })).stepNumber,
      ),
    ).toEqual([0, 1, 0, 1]);
    // Checkpoint transitions carry a hash of the draft, not the draft.
    const checkpoints = events.filter(
      (event) =>
        event.kind === 'runtime/transition' &&
        shaped(event.payload, z.looseObject({ type: z.string().optional() })).type ===
          'checkpoint',
    );
    expect(checkpoints.length).toBeGreaterThan(0);
    for (const event of checkpoints) {
      const assistant = shaped(
        event.payload,
        z.looseObject({
          input: z.looseObject({ assistant: z.record(z.string(), z.unknown()) }),
        }),
      ).input.assistant;
      expect(Object.keys(assistant).sort()).toEqual([
        'bytes',
        'id',
        'parts',
        'sha256',
        'status',
      ]);
    }
    await runtime.close();
  });

  test('a binary part is recorded by hash and size, not as bytes', async () => {
    const store = createMemoryAgentRuntimeStore();
    const runtime = createAgentRuntime({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
      }),
      store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'test',
            modelId: 'm',
            contextWindow: 8_000,
            capabilities: [],
          },
          driver: fromAiSdkModel(
            new MockLanguageModelV4({
              doStream: async () => ({
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 't' },
                    { type: 'text-delta', id: 't', delta: 'seen' },
                    { type: 'text-end', id: 't' },
                    {
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: undefined },
                      usage,
                    },
                  ],
                }),
              }),
            }),
          ),
        }),
      },
      prompt: () => ({
        instructions: 'x',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: () => ({}),
      history: {
        project: () => [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              {
                type: 'file',
                data: { type: 'data', data: new Uint8Array(4_096) },
                mediaType: 'application/octet-stream',
              },
            ],
          },
        ],
      },
    });
    await runtime.submit({
      conversationId: 'binary',
      idempotencyKey: 'b-1',
      context: {},
      parts: [{ type: 'text', text: 'look' }],
    }).result;
    const bodies = (
      await store.readEvents({ conversationId: 'binary', limit: 100 })
    ).items.filter((event) => event.kind === 'provider/message');
    const text = JSON.stringify(bodies.map((event) => event.payload));
    expect(text).toContain('"binary":true');
    expect(text).toContain('"bytes":4096');
    expect(text.length).toBeLessThan(2_000);
    await runtime.close();
  });

  test('a prepareStep instruction override is what the record hashes', async () => {
    const store = createMemoryAgentRuntimeStore();
    const runtime = createAgentRuntime({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
      }),
      store,
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'test',
            modelId: 'm',
            contextWindow: 8_000,
            capabilities: [],
          },
          driver: fromAiSdkModel(
            new MockLanguageModelV4({
              doStream: async () => ({
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-start', id: 't' },
                    { type: 'text-delta', id: 't', delta: 'ok' },
                    { type: 'text-end', id: 't' },
                    {
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: undefined },
                      usage,
                    },
                  ],
                }),
              }),
            }),
          ),
        }),
      },
      prompt: () => ({
        instructions: 'composed',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: () => ({}),
      loop: { prepareStep: () => ({ instructions: 'overridden by prepareStep' }) },
    });
    await runtime.submit({
      conversationId: 'override',
      idempotencyKey: 'o-1',
      context: {},
      parts: [{ type: 'text', text: 'go' }],
    }).result;
    const request = (
      await store.readEvents({ conversationId: 'override', limit: 100 })
    ).items.find((event) => event.kind === 'provider/request');
    const sha = shaped(
      request?.payload,
      z.looseObject({ instructionsSha256: z.string().optional() }).optional(),
    )?.instructionsSha256;
    expect(sha).toBe(
      createHash('sha256').update('overridden by prepareStep').digest('hex'),
    );
    expect(sha).not.toBe(createHash('sha256').update('composed').digest('hex'));
    await runtime.close();
  });
});
