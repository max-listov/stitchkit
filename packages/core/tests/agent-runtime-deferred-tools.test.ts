import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { placeholderDeferredSearch } from '../src/agent-runtime/loop/deferred-tool-search';
import { ranked } from '../src/agent-runtime/loop/deferred-tool-selection';
import {
  AgentContextOverflowError,
  type AgentModelDriver,
  type AgentModelRequest,
  type AgentModelStreamPart,
  AgentRunSchema,
  type AgentUsage,
  completeText,
  createAgentRuntime,
  createDeferredAgentToolSurface,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { AppError, defineContract } from '../src/entrypoints/contract';
import { implement } from '../src/entrypoints/server';
import { defineRuntimeTool, isAgentToolError } from '../src/entrypoints/tools';

const usage: AgentUsage = {
  inputTokens: { value: 1, provenance: 'provider-reported' },
  outputTokens: { value: 1, provenance: 'provider-reported' },
};

const descriptor = {
  provider: 'test',
  modelId: 'deferred-tools',
  contextWindow: 100_000,
  capabilities: [],
};

const protocol = defineAgentProtocol({
  context: z.object({ mode: z.enum(['member', 'broadcast']) }),
  inputMetadata: z.object({}),
});

function runtimeTool(name: string, calls: string[]) {
  return defineRuntimeTool({
    name,
    description: `Perform ${name}`,
    identity: { serviceName: 'catalog', action: name, method: 'POST' },
    input: z.object({ value: z.string() }),
    output: z.object({ value: z.string() }),
    handler: ({ input }) => {
      calls.push(name);
      return input;
    },
  });
}

function names(request: AgentModelRequest): string[] {
  return request.tools.map((entry) => entry.name);
}

describe('deferred Agent tool surface', () => {
  test('searches a large catalog, activates direct tools and preserves direct lifecycle identity', async () => {
    const calls: string[] = [];
    const lifecycle: string[] = [];
    const catalog = Array.from({ length: 40 }, (_, index) =>
      runtimeTool(`operation_${index}`, calls),
    );
    const always = runtimeTool('ask_user', calls);
    const providerSurfaces: string[][] = [];
    let step = 0;
    const driver: AgentModelDriver = {
      provider: 'test',
      modelId: 'deferred-tools',
      async stream(request) {
        providerSurfaces.push(names(request));
        step += 1;
        const chunks: AgentModelStreamPart[] =
          step === 1
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'search-1',
                  toolName: 'tool_search',
                  input: JSON.stringify({ query: 'operation_37' }),
                },
              ]
            : step === 2
              ? [
                  {
                    type: 'tool-call',
                    toolCallId: 'direct-1',
                    toolName: 'operation_37',
                    input: JSON.stringify({ value: 'done' }),
                  },
                ]
              : [
                  { type: 'text-start', id: 'answer' },
                  { type: 'text-delta', id: 'answer', delta: 'complete' },
                  { type: 'text-end', id: 'answer' },
                ];
        const parts: AgentModelStreamPart[] = [
          ...chunks,
          { type: 'finish', finishReason: step < 3 ? 'tool-calls' : 'stop', usage },
        ];
        return {
          parts: {
            async *[Symbol.asyncIterator]() {
              for (const part of parts) yield part;
            },
          },
        };
      },
    };
    const deferred = createDeferredAgentToolSurface<{ mode: 'member' | 'broadcast' }>({
      runtimeTools: [...catalog, always],
      alwaysOn: ['ask_user'],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 4,
        maxResultBytes: 2_048,
      },
      activation: {
        maxSelectedTools: 4,
        maxActiveTools: 8,
        maxSchemaBytes: 8_192,
      },
    });
    const runtime = createAgentRuntime({
      protocol,
      store: createMemoryAgentRuntimeStore(),
      models: { resolve: () => ({ descriptor, driver }) },
      prompt: () => ({
        instructions: 'test',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: (runContext) =>
        deferred.mount(runContext, {
          context: runContext.context,
          access: {
            gate: {
              beforeHandle: (_context, operation) => {
                if (!operation.toolName) throw new Error('expected Agent tool identity');
                lifecycle.push(operation.toolName);
              },
            },
          },
        }),
      loop: { maxSteps: 4, prepareStep: deferred.prepareStep() },
    });
    const result = await runtime.submit({
      conversationId: 'large-catalog',
      idempotencyKey: 'one',
      context: { mode: 'member' },
      parts: [{ type: 'text', text: 'run operation 37' }],
      metadata: {},
    }).result;

    expect(providerSurfaces[0]).toEqual(['tool_search', 'ask_user']);
    expect(providerSurfaces[1]).toEqual(['tool_search', 'ask_user', 'operation_37']);
    expect(calls).toEqual(['operation_37']);
    expect(lifecycle).toEqual(['tool_search', 'operation_37']);
    expect(result.message.parts).toContainEqual({ type: 'text', text: 'complete' });
    await runtime.close();
  });

  test('repairs a known inactive direct call through SEARCH_REQUIRED but leaves unknown calls failed', async () => {
    const calls: string[] = [];
    const surfaces: string[][] = [];
    let step = 0;
    const driver: AgentModelDriver = {
      provider: 'test',
      modelId: 'deferred-tools',
      async stream(request) {
        surfaces.push(names(request));
        step += 1;
        const call = step === 1 ? 'operation_known' : 'operation_unknown';
        const parts: AgentModelStreamPart[] = [
          {
            type: 'tool-call',
            toolCallId: `call-${step}`,
            toolName: call,
            input: JSON.stringify({ value: 'not-run' }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage },
        ];
        return {
          parts: {
            async *[Symbol.asyncIterator]() {
              for (const part of parts) yield part;
            },
          },
        };
      },
    };
    const deferred = createDeferredAgentToolSurface({
      runtimeTools: [runtimeTool('operation_known', calls)],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 2,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 2, maxActiveTools: 4, maxSchemaBytes: 4_096 },
    });
    const store = createMemoryAgentRuntimeStore();
    const runtime = createAgentRuntime({
      protocol,
      store,
      models: { resolve: () => ({ descriptor, driver }) },
      prompt: () => ({
        instructions: 'test',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: (context) => deferred.mount(context, { access: { open: 'local-operator' } }),
      loop: {
        maxSteps: 2,
        prepareStep: deferred.prepareStep(),
        repairToolCall: deferred.repairToolCall(),
      },
    });
    const result = await runtime.submit({
      conversationId: 'inactive-call',
      idempotencyKey: 'one',
      context: { mode: 'member' },
      parts: [{ type: 'text', text: 'call it' }],
      metadata: {},
    }).result;
    const searchResult = result.message.parts.find(
      (part) => part.type === 'tool-result' && part.toolName === 'tool_search',
    );
    expect(searchResult).toMatchObject({
      type: 'tool-result',
      outcome: 'success',
      output: { status: 'SEARCH_REQUIRED', selected: ['operation_known'] },
    });
    expect(calls).toEqual([]);
    expect(surfaces[1]).toContain('operation_known');
    expect(result.message.parts).toContainEqual(
      expect.objectContaining({
        type: 'tool-result',
        toolName: 'operation_unknown',
        outcome: 'error',
      }),
    );
    await runtime.close();
  });

  test('fails closed on invalid registries and construction-time budgets', () => {
    const tool = runtimeTool('base', []);
    expect(() =>
      createDeferredAgentToolSurface({
        runtimeTools: [tool],
        alwaysOn: ['missing'],
        search: {
          name: 'tool_search',
          maxQueryBytes: 10,
          maxResults: 1,
          maxResultBytes: 512,
        },
        activation: { maxSelectedTools: 1, maxActiveTools: 2, maxSchemaBytes: 1_000 },
      }),
    ).toThrow(/unknown or duplicate alwaysOn/);
    expect(() =>
      createDeferredAgentToolSurface({
        runtimeTools: [tool],
        alwaysOn: ['base'],
        search: {
          name: 'tool_search',
          maxQueryBytes: 10,
          maxResults: 1,
          maxResultBytes: 512,
        },
        activation: { maxSelectedTools: 1, maxActiveTools: 1, maxSchemaBytes: 1_000 },
      }),
    ).toThrow(/base tools exceed maxActiveTools/);
    expect(AgentContextOverflowError).toBeDefined();
  });

  test('refuses an Agent presenter that is not a function or has no output schema', () => {
    const base = runtimeTool('presented', []);
    const surface = (tool: unknown) => () =>
      createDeferredAgentToolSurface({
        runtimeTools: [Object.assign({}, base, tool)],
        search: {
          name: 'tool_search',
          maxQueryBytes: 10,
          maxResults: 1,
          maxResultBytes: 512,
        },
        activation: { maxSelectedTools: 1, maxActiveTools: 2, maxSchemaBytes: 1_000 },
      });
    expect(surface({ present: { agent: 5 } })).toThrow(
      /Agent presenter must be a function/,
    );
    expect(surface({ output: undefined, present: { agent: () => 'x' } })).toThrow(
      /Agent presenter requires an output schema/,
    );
    expect(surface({ present: {} })).not.toThrow();
    expect(surface({ present: 'opaque' })).not.toThrow();
  });

  test('rebuilds cumulative selection from durable receipts and isolates runs and surfaces', async () => {
    const memberTools = ['member_one', 'member_two', 'member_three', 'member_pin'].map(
      (name) => runtimeTool(name, []),
    );
    const deferred = createDeferredAgentToolSurface<{ mode: 'member' | 'broadcast' }>({
      surfaces: {
        member: { runtimeTools: memberTools },
        broadcast: { runtimeTools: [runtimeTool('broadcast_one', [])] },
      },
      selectSurface: ({ context }) => context.mode,
      pins: ({ context }) => (context.mode === 'member' ? ['member_pin'] : []),
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 4,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 4, maxActiveTools: 8, maxSchemaBytes: 8_192 },
    });
    const prepare = deferred.prepareStep(async () => ({
      instructions: 'application instruction',
    }));
    const run = AgentRunSchema.parse({
      schemaVersion: 1,
      id: 'run-one',
      conversationId: 'conversation',
      inputMessageIds: ['input'],
      assistantMessageId: 'assistant',
      state: 'running',
      revision: 1,
      ownerId: 'runtime',
      createdAt: '2026-08-29T00:00:00.000Z',
      updatedAt: '2026-08-29T00:00:00.000Z',
    });
    const receipt = (selected: string[], runId = run.id, surfaceKey = 'member') => ({
      schemaVersion: 1 as const,
      kind: 'stitchkit.deferred-tool-selection' as const,
      status: 'SELECTED' as const,
      runId,
      surfaceKey,
      selected,
      matches: [],
      truncated: false,
    });
    const toolMessage = (...values: ReturnType<typeof receipt>[]) => ({
      role: 'tool' as const,
      content: values.map((value, index) => ({
        type: 'tool-result' as const,
        toolCallId: `search-${index}`,
        toolName: 'tool_search',
        output: { type: 'json' as const, value },
      })),
    });
    const prepared = await prepare({
      steps: [],
      stepNumber: 2,
      driver: createScriptedModelDriver({ steps: [] }),
      activeTools: [],
      instructions: '',
      initialInstructions: '',
      messages: [
        toolMessage(receipt(['member_one']), receipt(['member_two'])),
        toolMessage(receipt(['member_three'])),
        toolMessage(receipt(['missing'])),
      ],
      initialMessages: [],
      responseMessages: [],
      context: { mode: 'member' },
      run,
      signal: new AbortController().signal,
      toolFenceLifecycle: { beforeHandle: () => undefined },
    });
    expect(prepared).toMatchObject({
      instructions: 'application instruction',
      activeTools: [
        'tool_search',
        'member_pin',
        'member_one',
        'member_two',
        'member_three',
      ],
    });

    const isolated = await prepare({
      steps: [],
      stepNumber: 0,
      driver: createScriptedModelDriver({ steps: [] }),
      activeTools: [],
      instructions: '',
      initialInstructions: '',
      messages: [toolMessage(receipt(['member_one'], 'another-run'))],
      initialMessages: [],
      responseMessages: [],
      context: { mode: 'broadcast' },
      run: AgentRunSchema.parse({
        ...run,
        id: 'run-two',
        assistantMessageId: 'assistant-two',
      }),
      signal: new AbortController().signal,
      toolFenceLifecycle: { beforeHandle: () => undefined },
    });
    expect(isolated?.activeTools).toEqual(['tool_search']);

    // Application activeTools intersects deferred active tools: narrows (including []) without ever widening.
    const narrowed = await deferred.prepareStep(async () => ({
      instructions: 'narrowed',
      activeTools: ['member_one', 'member_two', 'member_three'],
    }))({
      steps: [],
      stepNumber: 2,
      driver: createScriptedModelDriver({ steps: [] }),
      activeTools: [],
      instructions: '',
      initialInstructions: '',
      messages: [toolMessage(receipt(['member_three']))],
      initialMessages: [],
      responseMessages: [],
      context: { mode: 'member' },
      run,
      signal: new AbortController().signal,
      toolFenceLifecycle: { beforeHandle: () => undefined },
    });
    expect(narrowed).toMatchObject({
      instructions: 'narrowed',
      activeTools: ['member_three'],
    });

    const disabled = await deferred.prepareStep(async () => ({
      instructions: 'wrap-up',
      activeTools: [],
    }))({
      steps: [],
      stepNumber: 3,
      driver: createScriptedModelDriver({ steps: [] }),
      activeTools: [],
      instructions: '',
      initialInstructions: '',
      messages: [toolMessage(receipt(['member_three']))],
      initialMessages: [],
      responseMessages: [],
      context: { mode: 'member' },
      run,
      signal: new AbortController().signal,
      toolFenceLifecycle: { beforeHandle: () => undefined },
    });
    expect(disabled).toMatchObject({
      instructions: 'wrap-up',
      activeTools: [],
    });
  });

  test('keeps a multimodal runtime presenter on the direct mounted tool', async () => {
    const imageTool = defineRuntimeTool({
      name: 'render_image',
      description: 'Render an image',
      identity: { serviceName: 'media', action: 'render', method: 'POST' },
      input: z.object({}),
      output: z.object({ url: z.url() }),
      handler: () => ({ url: 'https://example.com/image.png' }),
      present: {
        agent: () => ({
          type: 'content',
          value: [
            {
              type: 'file',
              data: { type: 'data', data: 'aGVsbG8=' },
              mediaType: 'image/png',
              filename: 'image.png',
            },
          ],
        }),
      },
    });
    const deferred = createDeferredAgentToolSurface({
      runtimeTools: [imageTool],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 2,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 2, maxActiveTools: 4, maxSchemaBytes: 4_096 },
    });
    const run = AgentRunSchema.parse({
      schemaVersion: 1,
      id: 'render-run',
      conversationId: 'render-conversation',
      inputMessageIds: ['render-input'],
      assistantMessageId: 'render-assistant',
      state: 'running',
      revision: 1,
      ownerId: 'runtime',
      createdAt: '2026-08-29T00:00:00.000Z',
      updatedAt: '2026-08-29T00:00:00.000Z',
    });
    const mounted = deferred.mount(
      {
        context: { mode: 'member' },
        run,
        signal: new AbortController().signal,
        toolFenceLifecycle: { beforeHandle: () => undefined },
      },
      { access: { open: 'local-operator' } },
    );
    const presenter = mounted.render_image?.toModelOutput;
    expect(presenter).toBeDefined();
    expect(
      await presenter?.({
        toolCallId: 'render',
        input: {},
        output: { url: 'https://example.com/image.png' },
      }),
    ).toEqual({
      type: 'content',
      value: [
        {
          type: 'file',
          data: { type: 'data', data: 'aGVsbG8=' },
          mediaType: 'image/png',
          filename: 'image.png',
        },
      ],
    });
  });
});

/**
 * `reason: 'inactive_call'` is what the runtime writes beside the exact name of
 * a tool the model called while it was inactive. The field is in the search
 * input schema, so a model sets it on its own queries too. Read as a name
 * whenever the field is present, a query in words answers `NO_MATCH` from a
 * catalog that holds the tool, and the model concludes the operation does not
 * exist; so the field counts only beside an exact name.
 */
describe('a search marked inactive_call', () => {
  async function receiptFor(
    input: { query: string; reason?: 'inactive_call' },
    select?: (query: string) => string[],
  ): Promise<unknown> {
    let step = 0;
    const driver: AgentModelDriver = {
      provider: 'test',
      modelId: 'deferred-tools',
      async stream() {
        step += 1;
        const chunks: AgentModelStreamPart[] =
          step === 1
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'search-1',
                  toolName: 'tool_search',
                  input: JSON.stringify(input),
                },
              ]
            : [
                { type: 'text-start', id: 'answer' },
                { type: 'text-delta', id: 'answer', delta: 'complete' },
                { type: 'text-end', id: 'answer' },
              ];
        const parts: AgentModelStreamPart[] = [
          ...chunks,
          { type: 'finish', finishReason: step === 1 ? 'tool-calls' : 'stop', usage },
        ];
        return {
          parts: {
            async *[Symbol.asyncIterator]() {
              for (const part of parts) yield part;
            },
          },
        };
      },
    };
    const described = (name: string, description: string) =>
      defineRuntimeTool({
        name,
        description,
        identity: { serviceName: 'catalog', action: name, method: 'POST' },
        input: z.object({}),
        output: z.object({}),
        handler: () => ({}),
      });
    const deferred = createDeferredAgentToolSurface({
      runtimeTools: [
        described('residence_read', 'Days of permitted stay left in a country.'),
        described('disk_read', 'Free space on the data volume.'),
      ],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 2,
        maxResultBytes: 2_048,
        ...(select && { select: ({ query }) => select(query) }),
      },
      activation: { maxSelectedTools: 2, maxActiveTools: 4, maxSchemaBytes: 4_096 },
    });
    const runtime = createAgentRuntime({
      protocol,
      store: createMemoryAgentRuntimeStore(),
      models: { resolve: () => ({ descriptor, driver }) },
      prompt: () => ({
        instructions: 'test',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: (context) => deferred.mount(context, { access: { open: 'local-operator' } }),
      loop: { maxSteps: 2, prepareStep: deferred.prepareStep() },
    });
    const result = await runtime.submit({
      conversationId: 'marked-search',
      idempotencyKey: 'one',
      context: { mode: 'member' },
      parts: [{ type: 'text', text: 'find it' }],
      metadata: {},
    }).result;
    await runtime.close();
    const part = result.message.parts.find(
      (entry) => entry.type === 'tool-result' && entry.toolName === 'tool_search',
    );
    return part?.type === 'tool-result' ? part.output : undefined;
  }

  test('a query in words selects what the same query selects without the mark', async () => {
    const query = 'visa stay permit country deadline';
    const plain = await receiptFor({ query });
    const marked = await receiptFor({ query, reason: 'inactive_call' });

    expect(plain).toMatchObject({ status: 'SELECTED', selected: ['residence_read'] });
    expect(marked).toMatchObject({ status: 'SELECTED', selected: ['residence_read'] });
  });

  test('a query in words reaches the configured selector', async () => {
    const asked: string[] = [];
    const marked = await receiptFor(
      { query: 'how long may I stay', reason: 'inactive_call' },
      (query) => {
        asked.push(query);
        return ['residence_read'];
      },
    );

    expect(asked).toEqual(['how long may I stay']);
    expect(marked).toMatchObject({ status: 'SELECTED', selected: ['residence_read'] });
  });

  test('an exact name is still answered as an inactive call, past the selector', async () => {
    const asked: string[] = [];
    const marked = await receiptFor(
      { query: 'residence_read', reason: 'inactive_call' },
      (query) => {
        asked.push(query);
        return ['disk_read'];
      },
    );
    const rejected = await receiptFor(
      { query: 'residence_read', reason: 'inactive_call' },
      (query) => {
        asked.push(query);
        return [];
      },
    );

    expect(asked).toEqual([]);
    expect(marked).toMatchObject({
      status: 'SEARCH_REQUIRED',
      selected: ['residence_read'],
    });
    expect(rejected).toMatchObject({
      status: 'SEARCH_REQUIRED',
      selected: ['residence_read'],
    });
  });

  test('a name in another case is ranked, and an empty selection answers nothing', async () => {
    const cased = await receiptFor({
      query: ' Residence_Read ',
      reason: 'inactive_call',
    });
    const empty = await receiptFor(
      { query: 'how long may I stay', reason: 'inactive_call' },
      () => [],
    );

    expect(cased).toMatchObject({ status: 'SELECTED', selected: ['residence_read'] });
    expect(empty).toMatchObject({ status: 'NO_MATCH', selected: [] });
  });

  test('a query of whitespace alone names nothing, so it selects nothing rather than the whole catalog', async () => {
    const blank = await receiptFor({ query: '   ' });
    const blankAfterInactiveCall = await receiptFor({
      query: ' \t ',
      reason: 'inactive_call',
    });

    expect(blank).toMatchObject({ status: 'NO_MATCH', selected: [] });
    expect(blankAfterInactiveCall).toMatchObject({ status: 'NO_MATCH', selected: [] });
  });

  test('the model is told the mark is not its own to set', () => {
    const reason = placeholderDeferredSearch('tool_search').input.shape.reason;

    expect(reason.description).toContain('Leave it out');
  });
});

/**
 * A `NO_MATCH` the model can act on.
 *
 * Observed on a real run against 0.83.2: the catalog held `resource_clock:
 * Current server time and timezone.`, the model asked for
 * `resource_clock time timezone` — the tool's own name plus the words it
 * expected to find — and got `NO_MATCH`, twice, widening the query with
 * synonyms each time. The bare name selected it immediately. The whole query
 * was one substring needle, so adding a true word could only ever subtract.
 */
describe('deferred catalog query semantics', () => {
  const manifest = [
    {
      name: 'resource_clock',
      description: 'Current server time and timezone.',
      inputSchema: {},
    },
    {
      name: 'resource_disk',
      description: 'Free space on the data volume.',
      inputSchema: {},
    },
  ];

  test('a phrase that matches nothing falls back to its words, best match first', () => {
    expect(ranked('resource_clock time timezone', manifest)).toEqual(['resource_clock']);
    // Ranked by how many words an entry carries, not by manifest order.
    expect(ranked('free space timezone', manifest)).toEqual([
      'resource_disk',
      'resource_clock',
    ]);
  });

  test('the phrase pass still wins, so every query that selected before selects the same', () => {
    // `resource` is a prefix of both names: the phrase pass answers, in
    // manifest order, and the word pass never runs.
    expect(ranked('resource', manifest)).toEqual(['resource_clock', 'resource_disk']);
    // An exact name is first even though the other entry says "time" too.
    expect(ranked('resource_clock', manifest)).toEqual(['resource_clock']);
  });

  test('words nobody carries still answer nothing', () => {
    expect(ranked('quantum entanglement harness', manifest)).toEqual([]);
  });

  test('the model is told how the query is read', () => {
    // The contract lives where the model can see it, not only in the matcher:
    // an empty answer with no stated rule is indistinguishable from "no such
    // tool" and from "not allowed".
    const search = placeholderDeferredSearch('tool_search');

    expect(search.description).toContain('one phrase');
    expect(search.description).toContain('individual words');
  });
});

describe('deferred tool repair is passed explicitly as repairToolCall', () => {
  test('repairs an inactive call when prepareStep wraps deferred.prepareStep() and the tools and the search tool are spread', async () => {
    const calls: string[] = [];
    const surfaces: string[][] = [];
    let step = 0;
    const driver: AgentModelDriver = {
      provider: 'test',
      modelId: 'deferred-tools',
      async stream(request) {
        surfaces.push(names(request));
        step += 1;
        const parts: AgentModelStreamPart[] =
          step === 1
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'call-inactive',
                  toolName: 'operation_known',
                  input: JSON.stringify({ value: 'not-run' }),
                },
                { type: 'finish', finishReason: 'tool-calls', usage },
              ]
            : [
                { type: 'text-start', id: 'done' },
                { type: 'text-delta', id: 'done', delta: 'repaired' },
                { type: 'text-end', id: 'done' },
                { type: 'finish', finishReason: 'stop', usage },
              ];
        return {
          parts: {
            async *[Symbol.asyncIterator]() {
              for (const part of parts) yield part;
            },
          },
        };
      },
    };
    const deferred = createDeferredAgentToolSurface<{ mode: 'member' | 'broadcast' }>({
      runtimeTools: [runtimeTool('operation_known', calls)],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 2,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 2, maxActiveTools: 4, maxSchemaBytes: 4_096 },
    });
    const innerPrepareStep = deferred.prepareStep();
    const runtime = createAgentRuntime({
      protocol,
      store: createMemoryAgentRuntimeStore(),
      models: { resolve: () => ({ descriptor, driver }) },
      prompt: () => ({
        instructions: 'test',
        sections: [],
        instructionTokens: { provenance: 'unavailable' },
        contextDecision: 'unavailable',
      }),
      tools: (context) => {
        const mounted = deferred.mount(context, { access: { open: 'local-operator' } });
        const search = mounted.tool_search;
        if (!search) throw new Error('tool_search is mounted');
        return { ...mounted, tool_search: { ...search, description: 'Find a tool' } };
      },
      loop: {
        maxSteps: 3,
        repairToolCall: deferred.repairToolCall(),
        prepareStep: async (stepInput) => ({
          ...(await innerPrepareStep(stepInput)),
          instructions: 'wrapped instructions',
        }),
      },
    });
    const result = await runtime.submit({
      conversationId: 'wrapped-prepare-step',
      idempotencyKey: 'one',
      context: { mode: 'member' },
      parts: [{ type: 'text', text: 'call inactive tool' }],
      metadata: {},
    }).result;
    await runtime.close();

    expect(result.reason).toBe('success');
    const searchResult = result.message.parts.find(
      (part) => part.type === 'tool-result' && part.toolName === 'tool_search',
    );
    expect(searchResult).toMatchObject({
      type: 'tool-result',
      outcome: 'success',
      output: { status: 'SEARCH_REQUIRED', selected: ['operation_known'] },
    });
    expect(calls).toEqual([]);
    expect(surfaces[1]).toContain('operation_known');
  });

  test('completeText repairs only through an explicit repairToolCall, application repair first', async () => {
    const calls: string[] = [];
    const deferred = deferredSurface('tool_search', [
      runtimeTool('operation_known', calls),
    ]);
    const tools = deferred.mount(standaloneRunContext(), {
      access: { open: 'local-operator' },
    });
    const inactiveCall = (delta: string) =>
      createScriptedModelDriver({
        steps: [
          [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'operation_known',
              input: JSON.stringify({ value: 'not-run' }),
            },
            {
              type: 'tool-call',
              toolCallId: 'c2',
              toolName: 'totally_unknown',
              input: '{}',
            },
            { type: 'finish', finishReason: 'tool-calls', usage },
          ],
          [
            { type: 'text-delta', id: 't', delta },
            { type: 'finish', finishReason: 'stop', usage },
          ],
        ],
      });

    // Nothing travels with the tools: without repairToolCall the inactive call stays failed.
    const unrepaired = await completeText({
      driver: inactiveCall('unrepaired'),
      prompt: 'go',
      tools: { ...tools },
      maxSteps: 2,
      prepareStep: () => ({ activeTools: ['tool_search'] }),
    });
    expect(
      unrepaired.steps[0]?.toolResults.map((result) => result.toolName),
    ).not.toContain('tool_search');

    let appRepairCalls = 0;
    const repaired = await completeText({
      driver: inactiveCall('explicit repaired'),
      prompt: 'go',
      tools: { ...tools },
      maxSteps: 2,
      prepareStep: () => ({ activeTools: ['tool_search'] }),
      repairToolCall: deferred.repairToolCall(() => {
        appRepairCalls += 1;
        return null;
      }),
    });
    expect(repaired.text).toBe('explicit repaired');
    expect(appRepairCalls).toBe(2);
    expect(repaired.steps[0]?.toolResults[0]).toMatchObject({
      toolName: 'tool_search',
      output: { status: 'SEARCH_REQUIRED', selected: ['operation_known'] },
    });
    expect(calls).toEqual([]);
  });

  test('two merged mounts each repair their own inactive calls', async () => {
    const calls: string[] = [];
    const first = deferredSurface('search_first', [
      runtimeTool('operation_first', calls),
    ]);
    const second = deferredSurface('search_second', [
      runtimeTool('operation_second', calls),
    ]);
    const runContext = standaloneRunContext();
    const tools = {
      ...first.mount(runContext, { access: { open: 'local-operator' } }),
      ...second.mount(runContext, { access: { open: 'local-operator' } }),
    };
    const driver = createScriptedModelDriver({
      steps: [
        [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'operation_second',
            input: JSON.stringify({ value: 'not-run' }),
          },
          {
            type: 'tool-call',
            toolCallId: 'c2',
            toolName: 'operation_first',
            input: JSON.stringify({ value: 'not-run' }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage },
        ],
        [
          { type: 'text-delta', id: 't', delta: 'both repaired' },
          { type: 'finish', finishReason: 'stop', usage },
        ],
      ],
    });
    const result = await completeText({
      driver,
      prompt: 'go',
      tools,
      maxSteps: 2,
      prepareStep: () => ({ activeTools: ['search_first', 'search_second'] }),
      repairToolCall: first.repairToolCall(second.repairToolCall()),
    });
    expect(result.steps[0]?.toolResults).toMatchObject([
      {
        toolName: 'search_second',
        output: { status: 'SEARCH_REQUIRED', selected: ['operation_second'] },
      },
      {
        toolName: 'search_first',
        output: { status: 'SEARCH_REQUIRED', selected: ['operation_first'] },
      },
    ]);
    expect(calls).toEqual([]);
  });
});

describe('deferred Agent tool mount configuration', () => {
  test('mount forwards errors mapping to contract and runtime tools and validates errors synchronously', async () => {
    const quotaContract = defineContract(
      { prefix: 'quota', scope: 'public' },
      {
        consume: {
          method: 'POST',
          path: '/consume',
          desc: 'Consume tenant quota',
          input: z.object({ amount: z.number() }),
          output: z.object({ ok: z.boolean() }),
          tool: { name: 'quota_consume' },
        },
      },
    );
    const quotaService = implement(quotaContract, {
      consume: () => {
        throw new AppError('NOT_FOUND', { message: 'Quota bucket missing', status: 404 });
      },
    });
    const failingRuntimeTool = defineRuntimeTool({
      name: 'runtime_quota',
      description: 'Runtime quota check',
      identity: { serviceName: 'quota', action: 'check', method: 'POST' },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handler: () => {
        throw new AppError('NOT_FOUND', {
          message: 'Runtime quota bucket missing',
          status: 404,
        });
      },
    });
    const deferred = createDeferredAgentToolSurface<{ mode: 'member' | 'broadcast' }>({
      services: [quotaService],
      runtimeTools: [failingRuntimeTool],
      alwaysOn: ['quota_consume', 'runtime_quota'],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 2,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 2, maxActiveTools: 4, maxSchemaBytes: 8_192 },
    });

    const runContext = standaloneRunContext();
    const mappedTools = deferred.mount(runContext, {
      access: { open: 'local-operator' },
      errors: {
        codeMap: { NOT_FOUND: 'resource_missing', VALIDATION_ERROR: 'invalid_tool_args' },
      },
    });

    let contractThrown: unknown;
    try {
      await mappedTools.quota_consume?.execute?.(
        { amount: 5 },
        { toolCallId: 'call-1', messages: [] },
      );
    } catch (err) {
      contractThrown = err;
    }
    expect(isAgentToolError(contractThrown)).toBe(true);
    if (isAgentToolError(contractThrown)) {
      expect(contractThrown.output).toMatchObject({
        error: 'resource_missing',
        details: { message: 'Quota bucket missing' },
      });
    }

    let runtimeThrown: unknown;
    try {
      await mappedTools.runtime_quota?.execute?.(
        {},
        { toolCallId: 'call-2', messages: [] },
      );
    } catch (err) {
      runtimeThrown = err;
    }
    expect(isAgentToolError(runtimeThrown)).toBe(true);
    if (isAgentToolError(runtimeThrown)) {
      expect(runtimeThrown.output).toMatchObject({
        error: 'resource_missing',
        details: { message: 'Runtime quota bucket missing' },
      });
    }

    let searchThrown: unknown;
    try {
      await mappedTools.tool_search?.execute?.(
        { query: '' },
        { toolCallId: 'call-3', messages: [] },
      );
    } catch (err) {
      searchThrown = err;
    }
    expect(isAgentToolError(searchThrown)).toBe(true);
    if (isAgentToolError(searchThrown)) {
      expect(searchThrown.output).toMatchObject({
        error: 'invalid_tool_args',
      });
    }

    expect(() =>
      deferred.mount(runContext, {
        access: { open: 'local-operator' },
        errors: { codeMap: { NOT_FOUND: '   ' } },
      }),
    ).toThrow(TypeError);
  });
});

function deferredSurface(
  searchName: string,
  runtimeTools: ReturnType<typeof runtimeTool>[],
) {
  return createDeferredAgentToolSurface<{ mode: 'member' | 'broadcast' }>({
    runtimeTools,
    search: {
      name: searchName,
      maxQueryBytes: 128,
      maxResults: 2,
      maxResultBytes: 2_048,
    },
    activation: { maxSelectedTools: 2, maxActiveTools: 4, maxSchemaBytes: 4_096 },
  });
}

function standaloneRunContext() {
  return {
    context: { mode: 'member' as const },
    run: AgentRunSchema.parse({
      schemaVersion: 1,
      id: 'run-standalone-1',
      conversationId: 'conv-standalone-1',
      inputMessageIds: ['msg-in-1'],
      assistantMessageId: 'msg-out-1',
      state: 'running',
      revision: 1,
      ownerId: 'runtime',
      createdAt: '2026-08-29T00:00:00.000Z',
      updatedAt: '2026-08-29T00:00:00.000Z',
    }),
    signal: new AbortController().signal,
    toolFenceLifecycle: { beforeHandle: () => undefined },
    contextUsage: {
      contextWindow: 100_000,
      usedTokens: { provenance: 'unavailable' as const },
    },
  };
}
