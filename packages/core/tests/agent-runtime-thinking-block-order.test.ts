/**
 * A preserved-thinking model (Claude Fable 5.2, Opus/Sonnet/Haiku 5.5) signs each thinking
 * block against the blocks before it and refuses history in which a thinking block moved
 * relative to the tool calls between them. The agent loop returns an assistant turn
 * `[thinking, tool_use, thinking, tool_use]` in exactly that order: to the next step of
 * the same run, and to the next turn through the stored history.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { buildAnthropicRequest } from '../src/agent-runtime/providers/anthropic-messages';
import type { AnthropicRequestPolicy } from '../src/agent-runtime/providers/anthropic-options';
import {
  type AgentMessage,
  type AgentModelMessage,
  type AgentModelRequest,
  completeText,
  createAgentRuntime,
  createDeferredAgentToolSurface,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
  projectAgentHistory,
  selectAgentHistory,
} from '../src/entrypoints/agent-runtime';
import { anthropicProvider } from '../src/entrypoints/agent-runtime/anthropic';
import { defineRuntimeTool } from '../src/entrypoints/tools';
import { defineAgentTool } from '../src/tools/define-agent-tool';

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sse(frames: readonly string[]): Response {
  return new Response(frames.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function start(id: string): string {
  return frame('message_start', {
    type: 'message_start',
    message: { id, model: 'claude-fable-5-2', usage: { input_tokens: 10 } },
  });
}

function stop(reason: string): string[] {
  return [
    frame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: reason },
      usage: { output_tokens: 5 },
    }),
    frame('message_stop', { type: 'message_stop' }),
  ];
}

function thinkingBlock(index: number, signature: string): string[] {
  return [
    frame('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: { type: 'signature_delta', signature },
    }),
    frame('content_block_stop', { type: 'content_block_stop', index }),
  ];
}

function toolUseBlock(index: number, id: string, topic: string): string[] {
  return [
    frame('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id, name: 'lookup', input: {} },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify({ topic }) },
    }),
    frame('content_block_stop', { type: 'content_block_stop', index }),
  ];
}

/** `[thinking T1, tool_use 1, thinking T2 (a progress update), tool_use 2]`. */
function interleavedToolTurn(): Response {
  return sse([
    start('msg_tools'),
    ...thinkingBlock(0, 'sig-T1'),
    ...toolUseBlock(1, 'toolu_1', 'kyoto'),
    ...thinkingBlock(2, 'sig-T2'),
    ...toolUseBlock(3, 'toolu_2', 'osaka'),
    ...stop('tool_use'),
  ]);
}

function textTurn(text: string): Response {
  return sse([
    start('msg_text'),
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
    ...stop('end_turn'),
  ]);
}

const EXPECTED_ASSISTANT_TURN = [
  { type: 'thinking', thinking: '', signature: 'sig-T1' },
  { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { topic: 'kyoto' } },
  { type: 'thinking', thinking: '', signature: 'sig-T2' },
  { type: 'tool_use', id: 'toolu_2', name: 'lookup', input: { topic: 'osaka' } },
];

const MessagesSchema = z.array(z.object({ role: z.string(), content: z.unknown() }));

function scriptedAnthropic(script: readonly (() => Response)[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      bodies.push(
        z.record(z.string(), z.unknown()).parse(JSON.parse(String(init?.body))),
      );
      const next = script[bodies.length - 1];
      if (next === undefined) throw new Error(`unexpected call ${bodies.length}`);
      return next();
    },
    { preconnect: (): void => undefined },
  );
  const driver = anthropicProvider(
    { apiKey: 'sk-ant-test', fetch },
    { defaultPolicy: { maxOutputTokens: 16_000 } },
  ).create('claude-fable-5-2');
  return { driver, bodies };
}

const lookup = defineAgentTool({
  description: 'Look a topic up',
  input: z.object({ topic: z.string() }),
  execute: async (input) => ({ found: input.topic }),
});

function assistantTurns(body: Record<string, unknown> | undefined): unknown[] {
  return MessagesSchema.parse(body?.messages)
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content);
}

describe('thinking blocks keep their place among client tool calls', () => {
  test('the next step of the same run receives [thinking, tool_use, thinking, tool_use] in emitted order', async () => {
    const { driver, bodies } = scriptedAnthropic([
      interleavedToolTurn,
      () => textTurn('Done.'),
    ]);
    const result = await completeText({
      driver,
      messages: [{ role: 'user', content: 'Compare Kyoto and Osaka.' }],
      tools: { lookup },
      maxSteps: 3,
    });
    expect(result.text).toBe('Done.');
    expect(assistantTurns(bodies[1])[0]).toEqual(EXPECTED_ASSISTANT_TURN);
  });

  test('the next turn of a stored conversation receives the tool turn in emitted order', async () => {
    const { driver, bodies } = scriptedAnthropic([
      interleavedToolTurn,
      () => textTurn('Done.'),
      () => textTurn('Again.'),
    ]);
    const runtime = createAgentRuntime({
      store: createMemoryAgentRuntimeStore(),
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
      }),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'anthropic',
            modelId: driver.modelId,
            contextWindow: 1_000_000,
            capabilities: ['tools', 'reasoning'],
          },
          driver,
        }),
      },
      prompt: () => ({
        instructions: 'You are a test assistant.',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: () => ({ lookup }),
    });
    try {
      for (const [turn, text] of [
        ['1', 'Compare Kyoto and Osaka.'],
        ['2', 'And again?'],
      ] as const) {
        const outcome = await runtime.submit({
          conversationId: 'conv-order',
          idempotencyKey: `idem-order-${turn}`,
          context: {},
          parts: [{ type: 'text', text }],
        }).result;
        expect(outcome.reason).toBe('success');
      }
    } finally {
      await runtime.close();
    }
    expect(bodies).toHaveLength(3);
    expect(assistantTurns(bodies[2])[0]).toEqual(EXPECTED_ASSISTANT_TURN);
  });
});

const OLD_MODEL_POLICY = { maxOutputTokens: 1_000, systemMessages: 'top-level' } as const;

function request(
  messages: readonly AgentModelMessage[],
  extra: Partial<AgentModelRequest> = {},
): AgentModelRequest {
  return {
    instructions: [{ role: 'system', content: 'Base' }],
    messages,
    tools: [],
    settings: {},
    correlation: { conversationId: 'c', attemptId: 'a', step: 1 },
    ...extra,
  };
}

function wire(
  messages: readonly AgentModelMessage[],
  extra: Partial<AgentModelRequest> = {},
  policy: AnthropicRequestPolicy = { maxOutputTokens: 1_000 },
): Record<string, unknown> {
  return buildAnthropicRequest({
    modelId: 'claude-fable-5-2',
    policy,
    request: request(messages, extra),
  }).body;
}

describe('system messages after the first turn keep their place', () => {
  const opening: AgentModelMessage[] = [
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello' },
  ];

  test('a system message waits for the end of the user turn and never reaches `system`', () => {
    const body = wire([
      { role: 'system', content: 'Leading' },
      ...opening,
      { role: 'system', content: 'Plan mode is off.' },
      { role: 'user', content: 'Go on' },
      { role: 'assistant', content: 'Going' },
      { role: 'user', content: 'More' },
      { role: 'system', content: 'Be brief.' },
    ]);
    expect(body.system).toEqual([
      { type: 'text', text: 'Base' },
      { type: 'text', text: 'Leading' },
    ]);
    expect(MessagesSchema.parse(body.messages).map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'system',
      'assistant',
      'user',
      'system',
    ]);
    expect(MessagesSchema.parse(body.messages)[3]?.content).toEqual([
      { type: 'text', text: 'Plan mode is off.' },
    ]);
  });

  test('a system message between a tool call and its result goes after the result', () => {
    const body = wire([
      { role: 'user', content: 'Hi' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 't1', toolName: 'lookup', input: {} }],
      },
      { role: 'system', content: 'Note' },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 't1',
            toolName: 'lookup',
            output: { type: 'text', value: 'ok' },
          },
        ],
      },
    ]);
    expect(MessagesSchema.parse(body.messages).map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'system',
    ]);
  });

  test("`systemMessages: 'top-level'` lifts it into `system` for models without mid-conversation system messages", () => {
    const body = wire(
      [...opening, { role: 'system', content: 'Note' }, { role: 'user', content: 'Go' }],
      {},
      OLD_MODEL_POLICY,
    );
    expect(body.system).toEqual([
      { type: 'text', text: 'Base' },
      { type: 'text', text: 'Note' },
    ]);
    expect(MessagesSchema.parse(body.messages)).toHaveLength(3);
  });
});

function catalogTool(name: string) {
  return defineRuntimeTool({
    name,
    description: `Perform ${name}`,
    identity: { serviceName: 'catalog', action: name, method: 'POST' },
    input: z.object({ value: z.string() }),
    output: z.object({ value: z.string() }),
    handler: ({ input }) => input,
  });
}

function searchCall(id: string, query: string): Response {
  return sse([
    start(`msg_${id}`),
    ...thinkingBlock(0, `sig-${id}`),
    frame('content_block_start', {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id, name: 'tool_search', input: {} },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify({ query }) },
    }),
    frame('content_block_stop', { type: 'content_block_stop', index: 1 }),
    ...stop('tool_use'),
  ]);
}

const WireToolsSchema = z.array(z.looseObject({ name: z.string() }));

/** What the prefix check compares: `system`, the tools that are not deferred, and the messages. */
function checkedPrefix(body: Record<string, unknown> | undefined) {
  return {
    system: body?.system,
    tools: WireToolsSchema.parse(body?.tools).filter(
      (tool) => tool.defer_loading !== true,
    ),
    messages: z.array(z.unknown()).parse(body?.messages),
  };
}

describe('a tool found mid-run does not change the prefix of earlier thinking', () => {
  test('each request extends the one before it, across eviction and the next run', async () => {
    const { driver, bodies } = scriptedAnthropic([
      () => searchCall('s1', 'alpha'),
      () => searchCall('s2', 'beta'),
      () => textTurn('Done.'),
      () => textTurn('Again.'),
    ]);
    const surface = createDeferredAgentToolSurface<Record<string, never>>({
      search: {
        name: 'tool_search',
        maxQueryBytes: 256,
        maxResults: 1,
        maxResultBytes: 4_096,
      },
      activation: { maxSelectedTools: 1, maxActiveTools: 3, maxSchemaBytes: 20_000 },
      runtimeTools: [catalogTool('alpha'), catalogTool('beta'), catalogTool('base')],
      alwaysOn: ['base'],
    });
    const prepare = surface.prepareStep();
    const deferredTools: unknown[] = [];
    const runtime = createAgentRuntime({
      store: createMemoryAgentRuntimeStore(),
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
      }),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'anthropic',
            modelId: driver.modelId,
            contextWindow: 1_000_000,
            capabilities: ['tools', 'reasoning'],
          },
          driver,
        }),
      },
      prompt: () => ({
        instructions: 'You are a test assistant.',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: (runContext) =>
        surface.mount(runContext, { access: { open: 'local-operator' } }),
      loop: {
        prepareStep: async (input) => {
          const step = (await prepare(input)) ?? undefined;
          deferredTools.push(step?.deferredTools);
          return step;
        },
      },
    });
    try {
      for (const text of ['Use alpha, then beta.', 'And again?']) {
        const outcome = await runtime.submit({
          conversationId: 'conv-deferred',
          idempotencyKey: text,
          context: {},
          parts: [{ type: 'text', text }],
        }).result;
        expect(outcome.reason).toBe('success');
      }
    } finally {
      await runtime.close();
    }

    expect(bodies).toHaveLength(4);
    expect(deferredTools).toEqual([
      undefined,
      ['alpha'],
      ['alpha', 'beta'],
      ['alpha', 'beta'],
    ]);
    for (let index = 1; index < bodies.length; index += 1) {
      const before = checkedPrefix(bodies[index - 1]);
      const after = checkedPrefix(bodies[index]);
      expect(after.system).toEqual(before.system);
      expect(after.tools).toEqual(before.tools);
      expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
    }
    // `beta` evicted `alpha`, and the next run starts with neither: both stay declared, deferred.
    for (const body of bodies.slice(2)) {
      const deferred = WireToolsSchema.parse(body.tools).filter(
        (tool) => tool.defer_loading,
      );
      expect(deferred.map((tool) => tool.name)).toEqual(['alpha', 'beta']);
    }
    expect(JSON.stringify(bodies[1]?.messages)).toContain(
      '"content":[{"type":"tool_reference","tool_name":"alpha"}]',
    );
  });

  test('an application that withholds a tool for a step withholds its declaration too', async () => {
    const surface = createDeferredAgentToolSurface<Record<string, never>>({
      search: {
        name: 'tool_search',
        maxQueryBytes: 256,
        maxResults: 1,
        maxResultBytes: 4_096,
      },
      activation: { maxSelectedTools: 2, maxActiveTools: 3, maxSchemaBytes: 20_000 },
      runtimeTools: [catalogTool('alpha')],
    });
    const { driver, bodies } = scriptedAnthropic([
      () => searchCall('s1', 'alpha'),
      () => textTurn('Done.'),
    ]);
    const runtime = createAgentRuntime({
      store: createMemoryAgentRuntimeStore(),
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}),
      }),
      models: {
        resolve: () => ({
          descriptor: {
            provider: 'anthropic',
            modelId: driver.modelId,
            contextWindow: 1_000_000,
            capabilities: ['tools'],
          },
          driver,
        }),
      },
      prompt: () => ({
        instructions: '',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: (runContext) =>
        surface.mount(runContext, { access: { open: 'local-operator' } }),
      loop: {
        prepareStep: surface.prepareStep(() => ({ activeTools: ['tool_search'] })),
      },
    });
    try {
      await runtime.submit({
        conversationId: 'conv-withheld',
        idempotencyKey: 'withheld',
        context: {},
        parts: [{ type: 'text', text: 'Use alpha.' }],
      }).result;
    } finally {
      await runtime.close();
    }
    expect(WireToolsSchema.parse(bodies[1]?.tools).map((tool) => tool.name)).toEqual([
      'tool_search',
    ]);
    expect(JSON.stringify(bodies[1]?.messages)).not.toContain('tool_reference');
  });
});

describe('a shortened history drops the thinking it invalidated', () => {
  const at = (minute: number) =>
    new Date(Date.UTC(2026, 11, 16, 9, minute)).toISOString();
  const record = (
    id: string,
    role: AgentMessage['role'],
    minute: number,
    parts: AgentMessage['parts'],
  ): AgentMessage => ({
    schemaVersion: 1,
    id,
    conversationId: 'c',
    role,
    status: role === 'assistant' ? 'completed' : 'committed',
    parts,
    createdAt: at(minute),
    updatedAt: at(minute),
  });
  const say = (text: string): AgentMessage['parts'] => [{ type: 'text', text }];
  const think = (
    provider: string,
    data: Record<string, z.core.util.JSONType>,
    text: string,
  ) => [
    {
      type: 'reasoning' as const,
      text: '',
      provider: { schemaVersion: 1, provider, data },
    },
    { type: 'text' as const, text },
  ];
  const claude = { type: 'thinking', signature: 'sig' };
  const routed = {
    reasoning_details: [{ type: 'reasoning.text', format: 'anthropic-claude-v1' }],
  };
  const other = {
    reasoning_details: [{ type: 'reasoning.text', format: 'deepseek-v1' }],
  };
  const reasoningOf = (messages: readonly AgentModelMessage[]) =>
    messages
      .filter((message) => message.role === 'assistant')
      .map((message) =>
        typeof message.content === 'string'
          ? 0
          : message.content.filter((part) => part.type === 'reasoning').length,
      );

  test('turns older than the summary lose Claude thinking; newer turns and other providers keep theirs', async () => {
    const projected = await projectAgentHistory([
      record('sum', 'summary', 10, say('Summary')),
      record('u1', 'user', 1, say('one')),
      record('a1', 'assistant', 2, think('anthropic', claude, 'old native')),
      record('u2', 'user', 3, say('two')),
      record('a2', 'assistant', 4, think('openrouter', routed, 'old routed')),
      record('u3', 'user', 5, say('three')),
      record('a3', 'assistant', 6, think('openrouter', other, 'old deepseek')),
      record('u4', 'user', 11, say('four')),
      record('a4', 'assistant', 12, think('anthropic', claude, 'new native')),
      record('u5', 'user', 13, say('five')),
    ]);
    expect(reasoningOf(projected)).toEqual([0, 0, 1, 1]);
  });

  test('evicting a turn for the token budget drops it from the kept turns, and a history that fits keeps it', async () => {
    const messages = [
      record('u1', 'user', 1, say('one')),
      record('a1', 'assistant', 2, think('anthropic', claude, 'first')),
      record('u2', 'user', 3, say('two')),
      record('a2', 'assistant', 4, think('anthropic', claude, 'second')),
      record('u3', 'user', 5, say('three')),
    ];
    const select = (availableTokens: number) =>
      selectAgentHistory({
        messages,
        availableTokens,
        estimateMessage: () => ({ value: 1, provenance: 'measured' }),
      });
    const cut = await select(3);
    expect(cut.outcome).toBe('truncated');
    expect(reasoningOf(await projectAgentHistory(cut.messages))).toEqual([0]);
    const whole = await select(5);
    expect(whole.outcome).toBe('fits');
    expect(reasoningOf(await projectAgentHistory(whole.messages))).toEqual([1, 1]);
  });
});
