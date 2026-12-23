/**
 * The native providers drive the current model generations (Claude 5.5 / Fable 5.2,
 * OpenAI GPT-6): their thinking and reasoning options reach the wire, and the
 * thinking these models hide by default (`display: "omitted"` — empty text, a
 * signature) survives a tool loop unchanged, as the preserved-thinking prefix
 * check requires.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type { AgentModelRequest } from '../src/agent-runtime/providers/models-driver';
import { buildOpenAiRequestBody } from '../src/agent-runtime/providers/openai-messages';
import { resolveOpenAiPolicy } from '../src/agent-runtime/providers/openai-options';
import { completeText } from '../src/entrypoints/agent-runtime';
import {
  type AnthropicRequestPolicy,
  AnthropicThinkingPolicySchema,
  anthropicProvider,
} from '../src/entrypoints/agent-runtime/anthropic';
import { OpenAiReasoningPolicySchema } from '../src/entrypoints/agent-runtime/openai';
import { defineAgentTool } from '../src/tools/define-agent-tool';

function request(overrides: Partial<AgentModelRequest> = {}): AgentModelRequest {
  return {
    instructions: [],
    messages: [{ role: 'user', content: 'Hello' }],
    tools: [],
    settings: { maxOutputTokens: 16_000 },
    correlation: { conversationId: 'conv-1', attemptId: 'att-1', step: 1 },
    ...overrides,
  };
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sse(frames: readonly string[]): Response {
  return new Response(frames.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function textSse(text: string): Response {
  return sse([
    frame('message_start', {
      type: 'message_start',
      message: { id: 'msg_text', model: 'claude-opus-5-5', usage: { input_tokens: 10 } },
    }),
    frame('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 3 },
    }),
    frame('message_stop', { type: 'message_stop' }),
  ]);
}

/** An omitted thinking block as Claude 5 streams it: one empty delta, then the signature. */
function omittedThinkingToolUseSse(): Response {
  return sse([
    frame('message_start', {
      type: 'message_start',
      message: { id: 'msg_tool', model: 'claude-opus-5-5', usage: { input_tokens: 20 } },
    }),
    frame('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: '' },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'sig-omitted-sse' },
    }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('content_block_start', {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: '{"topic":"kyoto"}' },
    }),
    frame('content_block_stop', { type: 'content_block_stop', index: 1 }),
    frame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use' },
      usage: { output_tokens: 8 },
    }),
    frame('message_stop', { type: 'message_stop' }),
  ]);
}

/** The same turn as a non-streaming JSON body (the driver's JSON fallback). */
function omittedThinkingToolUseJson(): Response {
  return Response.json({
    id: 'msg_tool_json',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [
      { type: 'thinking', thinking: '', signature: 'sig-omitted-json' },
      { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { topic: 'kyoto' } },
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 20, output_tokens: 8 },
  });
}

interface Captured {
  readonly body: Record<string, unknown>;
  readonly beta: string | null;
}

/** An Anthropic driver whose fetch records each body and `anthropic-beta` header. */
function capturingDriver(
  respond: (call: number) => Response,
  defaultPolicy: AnthropicRequestPolicy = { maxOutputTokens: 16_000 },
) {
  const captured: Captured[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      captured.push({
        body: z.record(z.string(), z.unknown()).parse(JSON.parse(String(init?.body))),
        beta: new Headers(init?.headers).get('anthropic-beta'),
      });
      return respond(captured.length);
    },
    { preconnect: (): void => undefined },
  );
  const driver = anthropicProvider(
    { apiKey: 'sk-ant-test', fetch },
    { defaultPolicy },
  ).create('claude-opus-5-5');
  return { driver, captured };
}

async function drain(
  driver: ReturnType<typeof capturingDriver>['driver'],
  req: AgentModelRequest,
): Promise<void> {
  const stream = await driver.stream(req, new AbortController().signal);
  for await (const _ of stream.parts) {
    // drained
  }
}

describe('anthropicProvider on Claude 5 thinking', () => {
  test('accepts thinking display, blockBinding and between_tools, and refuses fields a mode does not take', () => {
    expect(
      AnthropicThinkingPolicySchema.parse({
        type: 'adaptive',
        display: 'summarized',
        blockBinding: { prefixMismatchBehavior: 'drop_block' },
      }),
    ).toEqual({
      type: 'adaptive',
      display: 'summarized',
      blockBinding: { prefixMismatchBehavior: 'drop_block' },
    });
    expect(
      AnthropicThinkingPolicySchema.parse({
        type: 'enabled',
        budgetTokens: 2048,
        display: 'omitted',
      }),
    ).toEqual({ type: 'enabled', budgetTokens: 2048, display: 'omitted' });
    expect(AnthropicThinkingPolicySchema.parse({ type: 'between_tools' })).toEqual({
      type: 'between_tools',
    });

    // between_tools and disabled take no other field; unknown display values are refused.
    expect(() =>
      AnthropicThinkingPolicySchema.parse({
        type: 'between_tools',
        display: 'summarized',
      }),
    ).toThrow();
    expect(() =>
      AnthropicThinkingPolicySchema.parse({ type: 'disabled', display: 'summarized' }),
    ).toThrow();
    expect(() =>
      AnthropicThinkingPolicySchema.parse({ type: 'adaptive', display: 'raw' }),
    ).toThrow();
    expect(() =>
      AnthropicThinkingPolicySchema.parse({
        type: 'adaptive',
        blockBinding: { prefixMismatchBehavior: 'ignore' },
      }),
    ).toThrow();
  });

  test('sends thinking display and block_binding with their betas, and the interleaved beta only for enabled thinking', async () => {
    const { driver, captured } = capturingDriver(() => textSse('ok'));

    await drain(
      driver,
      request({
        providerOptions: {
          anthropic: {
            thinking: {
              type: 'adaptive',
              display: 'summarized',
              blockBinding: { prefixMismatchBehavior: 'drop_block' },
            },
          },
        },
      }),
    );
    await drain(
      driver,
      request({
        providerOptions: {
          anthropic: { thinking: { type: 'adaptive', display: 'updates' } },
        },
      }),
    );
    await drain(
      driver,
      request({
        providerOptions: { anthropic: { thinking: { type: 'between_tools' } } },
      }),
    );
    await drain(
      driver,
      request({
        providerOptions: {
          anthropic: { thinking: { type: 'enabled', budgetTokens: 2048 } },
        },
      }),
    );

    const [summarized, updates, betweenTools, enabled] = captured;
    expect(summarized?.body.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    });
    expect(summarized?.beta).toBe('thinking-binding-controls-2026-08-01');
    expect(updates?.body.thinking).toEqual({ type: 'adaptive', display: 'updates' });
    expect(updates?.beta).toBe('thinking-display-updates-2026-08-18');
    expect(betweenTools?.body.thinking).toEqual({ type: 'between_tools' });
    expect(betweenTools?.beta).toBeNull();
    expect(enabled?.body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
    expect(enabled?.beta).toBe('interleaved-thinking-2025-05-14');
  });

  test('allows forced toolChoice with adaptive thinking and refuses it only with manual enabled thinking', async () => {
    const tools = [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }];
    const adaptive = capturingDriver(() => textSse('ok'), {
      maxOutputTokens: 16_000,
      thinking: { type: 'adaptive' },
    });
    await drain(
      adaptive.driver,
      request({ tools, toolChoice: { type: 'tool', toolName: 'ping' } }),
    );
    expect(adaptive.captured[0]?.body.tool_choice).toEqual({
      type: 'tool',
      name: 'ping',
    });

    const enabled = capturingDriver(() => textSse('ok'), {
      maxOutputTokens: 16_000,
      thinking: { type: 'enabled', budgetTokens: 2048 },
    });
    await expect(
      drain(enabled.driver, request({ tools, toolChoice: 'required' })),
    ).rejects.toThrow(/forced toolChoice with manual enabled thinking/);
    expect(enabled.captured).toHaveLength(0);
  });

  for (const [name, firstTurn, signature] of [
    ['streamed', omittedThinkingToolUseSse, 'sig-omitted-sse'],
    ['JSON', omittedThinkingToolUseJson, 'sig-omitted-json'],
  ] as const) {
    test(`returns a ${name} omitted thinking block (empty text, signature) to the next step unchanged`, async () => {
      const { driver, captured } = capturingDriver((call) =>
        call === 1 ? firstTurn() : textSse('Kyoto it is.'),
      );
      const lookup = defineAgentTool({
        description: 'Look a topic up',
        input: z.object({ topic: z.string() }),
        execute: async (input) => ({ found: input.topic }),
      });

      const result = await completeText({
        driver,
        messages: [{ role: 'user', content: 'Which city?' }],
        tools: { lookup },
        maxSteps: 3,
      });

      expect(result.text).toBe('Kyoto it is.');
      const replay = z
        .array(z.object({ role: z.string(), content: z.unknown() }))
        .parse(captured[1]?.body.messages);
      const assistant = replay.find((message) => message.role === 'assistant');
      expect(assistant?.content).toEqual([
        { type: 'thinking', thinking: '', signature },
        { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { topic: 'kyoto' } },
      ]);
    });
  }
});

describe('openAiProvider on GPT-6 reasoning', () => {
  test('accepts reasoning effort max and mode, and sends mode on the wire', () => {
    expect(OpenAiReasoningPolicySchema.parse({ effort: 'max', mode: 'pro' })).toEqual({
      effort: 'max',
      mode: 'pro',
    });
    const body = buildOpenAiRequestBody({
      modelId: 'gpt-6.2-sol',
      request: request(),
      policy: resolveOpenAiPolicy({
        reasoning: { effort: 'max', mode: 'pro', summary: 'auto' },
      }),
      cachePerConversation: false,
    });
    expect(body.reasoning).toEqual({ effort: 'max', mode: 'pro', summary: 'auto' });

    const standard = buildOpenAiRequestBody({
      modelId: 'gpt-6.3-astra',
      request: request(),
      policy: resolveOpenAiPolicy({ reasoning: { effort: 'high' } }),
      cachePerConversation: false,
    });
    expect(standard.reasoning).toEqual({ effort: 'high' });

    expect(() =>
      OpenAiReasoningPolicySchema.parse({ effort: 'high', mode: 'turbo' }),
    ).toThrow();
    expect(() => OpenAiReasoningPolicySchema.parse({ effort: 'ultra' })).toThrow();
  });

  test('auto-includes encrypted reasoning for the GPT-6 family, bare or openai/-prefixed', () => {
    const include = (modelId: string) =>
      buildOpenAiRequestBody({
        modelId,
        request: request(),
        policy: resolveOpenAiPolicy(),
        cachePerConversation: false,
      }).include;

    for (const modelId of [
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-6.1-terra',
      'gpt-6-luna',
      'openai/gpt-6.1-terra',
      'gpt-10-nova',
    ]) {
      expect({ modelId, include: include(modelId) }).toEqual({
        modelId,
        include: ['reasoning.encrypted_content'],
      });
    }
    // Negative controls: pre-reasoning families and -chat variants stay without it.
    for (const modelId of [
      'gpt-4o',
      'gpt-4.1',
      'openai/gpt-4o-mini',
      'gpt-6.2-sol-chat',
    ]) {
      expect({ modelId, include: include(modelId) }).toEqual({
        modelId,
        include: undefined,
      });
    }
  });
});
