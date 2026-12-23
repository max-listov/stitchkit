import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { buildActiveToolSpecs } from '../src/agent-runtime/loop/run-step-helpers';
import {
  AgentContextOverflowError,
  type AgentModelDriver,
  type AgentModelMessage,
  type AgentModelRequest,
  type AgentModelStreamPart,
  AgentRunSchema,
  type AgentUsage,
  createAgentRuntime,
  createDeferredAgentToolSurface,
  createMemoryAgentRuntimeStore,
  type DeferredAgentToolEvent,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { defineRuntimeTool } from '../src/entrypoints/tools';

const usage: AgentUsage = {
  inputTokens: { value: 1, provenance: 'provider-reported' },
  outputTokens: { value: 1, provenance: 'provider-reported' },
};

const descriptor = {
  provider: 'test',
  modelId: 'deferred-cumulative',
  contextWindow: 100_000,
  capabilities: [],
};

const protocol = defineAgentProtocol({
  context: z.object({ mode: z.enum(['member', 'broadcast']) }),
  inputMetadata: z.object({}),
});

function makeTool(name: string, description = `Perform ${name}`, calls: string[] = []) {
  return defineRuntimeTool({
    name,
    description,
    identity: { serviceName: 'catalog', action: name, method: 'POST' },
    input: z.object({ value: z.string() }),
    output: z.object({ value: z.string() }),
    handler: ({ input }) => {
      calls.push(name);
      return input;
    },
  });
}

function makeRun(id = 'run-1') {
  return AgentRunSchema.parse({
    schemaVersion: 1,
    id,
    conversationId: 'conv-1',
    inputMessageIds: ['in-1'],
    assistantMessageId: `out-${id}`,
    state: 'running',
    revision: 1,
    ownerId: 'runtime',
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  });
}

function makeReceipt(
  selected: string[],
  options: {
    readonly status?: 'SELECTED' | 'SEARCH_REQUIRED' | 'NO_MATCH' | 'SELECTION_REFUSED';
    readonly runId?: string;
    readonly surfaceKey?: string;
  } = {},
) {
  return {
    schemaVersion: 1 as const,
    kind: 'stitchkit.deferred-tool-selection' as const,
    status: options.status ?? (selected.length > 0 ? 'SELECTED' : 'NO_MATCH'),
    runId: options.runId ?? 'run-1',
    surfaceKey: options.surfaceKey ?? 'default',
    selected,
    matches: [],
    truncated: false,
  };
}

function searchToolMessage(
  ...receipts: ReturnType<typeof makeReceipt>[]
): AgentModelMessage {
  return {
    role: 'tool',
    content: receipts.map((value, index) => ({
      type: 'tool-result' as const,
      toolCallId: `search-${index}`,
      toolName: 'tool_search',
      output: { type: 'json' as const, value },
    })),
  };
}

function callMessages(toolName: string): AgentModelMessage[] {
  return [
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: `call-${toolName}`,
          toolName,
          input: { value: 'ok' },
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: `call-${toolName}`,
          toolName,
          output: { type: 'json', value: { value: 'ok' } },
        },
      ],
    },
  ];
}

function makeStepInput(
  messages: AgentModelMessage[],
  options: {
    readonly responseMessages?: AgentModelMessage[];
    readonly runId?: string;
    readonly mode?: 'member' | 'broadcast';
  } = {},
) {
  return {
    steps: [],
    stepNumber: 1,
    driver: createScriptedModelDriver({ steps: [] }),
    activeTools: [],
    instructions: '',
    initialInstructions: '',
    messages,
    initialMessages: [],
    responseMessages: options.responseMessages ?? [],
    context: { mode: options.mode ?? ('member' as const) },
    run: makeRun(options.runId ?? 'run-1'),
    signal: new AbortController().signal,
    toolFenceLifecycle: { beforeHandle: () => undefined },
  };
}

describe('cumulative deferred Agent tool selection (ADR 0360)', () => {
  test('accumulates sequential tool_search results in append-only wire order across one run and preserves prompt-cache prefix', async () => {
    const calls: string[] = [];
    const wireSurfaces: string[][] = [];
    let step = 0;
    const driver: AgentModelDriver = {
      provider: 'test',
      modelId: 'deferred-cumulative',
      async stream(request: AgentModelRequest) {
        wireSurfaces.push(request.tools.map((t) => t.name));
        step += 1;
        const chunks: AgentModelStreamPart[] =
          step === 1
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 's1',
                  toolName: 'tool_search',
                  input: JSON.stringify({ query: 'tool_zeta' }),
                },
              ]
            : step === 2
              ? [
                  {
                    type: 'tool-call',
                    toolCallId: 's2',
                    toolName: 'tool_search',
                    input: JSON.stringify({ query: 'tool_alpha' }),
                  },
                ]
              : step === 3
                ? [
                    {
                      type: 'tool-call',
                      toolCallId: 'c1',
                      toolName: 'tool_zeta',
                      input: JSON.stringify({ value: 'z' }),
                    },
                    {
                      type: 'tool-call',
                      toolCallId: 'c2',
                      toolName: 'tool_alpha',
                      input: JSON.stringify({ value: 'a' }),
                    },
                  ]
                : [
                    { type: 'text-start', id: 'ans' },
                    { type: 'text-delta', id: 'ans', delta: 'done' },
                    { type: 'text-end', id: 'ans' },
                  ];
        const parts: AgentModelStreamPart[] = [
          ...chunks,
          { type: 'finish', finishReason: step < 4 ? 'tool-calls' : 'stop', usage },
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
      // Declare tool_alpha BEFORE tool_zeta to prove wire order stays append-only, not catalog order.
      runtimeTools: [
        makeTool('tool_alpha', 'Alpha tool', calls),
        makeTool('tool_beta', 'Beta tool', calls),
        makeTool('tool_zeta', 'Zeta tool', calls),
        makeTool('ask_user', 'Ask user', calls),
      ],
      alwaysOn: ['ask_user'],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 2,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 4, maxActiveTools: 8, maxSchemaBytes: 16_384 },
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
        deferred.mount(runContext, { access: { open: 'local-operator' } }),
      loop: { maxSteps: 6, prepareStep: deferred.prepareStep() },
    });

    await runtime.submit({
      conversationId: 'conv-cumulative',
      idempotencyKey: 'idem-1',
      context: { mode: 'member' },
      parts: [{ type: 'text', text: 'use both tools' }],
      metadata: {},
    }).result;

    // Exact append-only prefix growth on wire: tool_alpha appends AFTER tool_zeta.
    expect(wireSurfaces[0]).toEqual(['tool_search', 'ask_user']);
    expect(wireSurfaces[1]).toEqual(['tool_search', 'ask_user', 'tool_zeta']);
    expect(wireSurfaces[2]).toEqual([
      'tool_search',
      'ask_user',
      'tool_zeta',
      'tool_alpha',
    ]);
    expect(calls).toEqual(['tool_zeta', 'tool_alpha']);
  });

  test('refreshes LRU recency on re-search and tool calls (including parallel tool_result + tool_search) without shifting append-only order', async () => {
    const events: DeferredAgentToolEvent[] = [];
    const deferred = createDeferredAgentToolSurface<{ mode: 'member' | 'broadcast' }>({
      runtimeTools: [
        makeTool('tool_a'),
        makeTool('tool_b'),
        makeTool('tool_c'),
        makeTool('tool_d'),
      ],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 2,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 2, maxActiveTools: 4, maxSchemaBytes: 16_384 },
      observe: (event) => events.push(event),
    });
    const prepare = deferred.prepareStep();

    // 1. Activate a, then b -> [a, b]. Re-searching a keeps order [a, b] and makes a newer than b.
    // Adding c therefore evicts b -> [a, c] (not [b, c] and not [c, a]).
    const reSearchRes = await prepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['tool_a'])),
        searchToolMessage(makeReceipt(['tool_b'])),
        searchToolMessage(makeReceipt(['tool_a'])),
        searchToolMessage(makeReceipt(['tool_c'])),
      ]),
    );
    expect(reSearchRes?.activeTools).toEqual(['tool_search', 'tool_a', 'tool_c']);
    expect(events.at(-1)?.evictedTools).toBe(1);

    // 2. Calling tool_a refreshes its recency; adding tool_c evicts unused tool_b.
    const callRefreshRes = await prepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['tool_a'])),
        searchToolMessage(makeReceipt(['tool_b'])),
        ...callMessages('tool_a'),
        searchToolMessage(makeReceipt(['tool_c'])),
      ]),
    );
    expect(callRefreshRes?.activeTools).toEqual(['tool_search', 'tool_a', 'tool_c']);

    // 3. Parallel [tool_search('tool_c'), tool_a()] in the SAME tool message:
    // non-search tool-result for tool_a is processed BEFORE search receipt so tool_a stays warm and tool_b is evicted!
    const parallelSameStep: AgentModelMessage = {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 's-c',
          toolName: 'tool_search',
          output: { type: 'json', value: makeReceipt(['tool_c']) },
        },
        {
          type: 'tool-result',
          toolCallId: 'use-a',
          toolName: 'tool_a',
          output: { type: 'json', value: { value: 'ran' } },
        },
      ],
    };
    const parallelRes = await prepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['tool_a'])),
        searchToolMessage(makeReceipt(['tool_b'])),
        parallelSameStep,
      ]),
    );
    expect(parallelRes?.activeTools).toEqual(['tool_search', 'tool_a', 'tool_c']);
  });

  test('enforces maxSchemaBytes and maxActiveTools via multi-item LRU eviction, caps parallel searches, and preserves active tools on NO_MATCH/SELECTION_REFUSED', async () => {
    const events: DeferredAgentToolEvent[] = [];
    const small1 = makeTool('small_1', 's1');
    const small2 = makeTool('small_2', 's2');
    const big = makeTool('big_tool', 'x'.repeat(600));
    const tiny = makeTool('tiny_tool', 't');

    // Measure exact schema budget: search (~400B) + big (~800B) fits in 1_650B,
    // search + small1 + small2 fits (~1_200B), but search + small1 + small2 + big exceeds 1_650B,
    // forcing multi-item eviction of BOTH small_1 and small_2 when big_tool arrives.
    const deferred = createDeferredAgentToolSurface<{ mode: 'member' | 'broadcast' }>({
      runtimeTools: [small1, small2, big, tiny],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 3,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 3, maxActiveTools: 4, maxSchemaBytes: 1_650 },
      observe: (event) => events.push(event),
    });
    const prepare = deferred.prepareStep();

    // Multi-item eviction for maxSchemaBytes.
    const schemaEvicted = await prepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['small_1'])),
        searchToolMessage(makeReceipt(['small_2'])),
        searchToolMessage(makeReceipt(['big_tool'])),
      ]),
    );
    expect(schemaEvicted?.activeTools).toEqual(['tool_search', 'big_tool']);
    expect(events.at(-1)?.evictedTools).toBe(2);

    // NO_MATCH and SELECTION_REFUSED preserve accumulated selection.
    const preserved = await prepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['small_1'])),
        searchToolMessage(makeReceipt([], { status: 'NO_MATCH' })),
        searchToolMessage(makeReceipt([], { status: 'SELECTION_REFUSED' })),
        searchToolMessage(makeReceipt(['small_2'])),
      ]),
    );
    expect(preserved?.activeTools).toEqual(['tool_search', 'small_1', 'small_2']);

    // Parallel tool_search calls whose union exceeds maxSelectedTools (3) cap deterministically in call order
    // without dropping the whole batch or evicting same-step tools.
    const parallelCapped = await prepare(
      makeStepInput([
        searchToolMessage(
          makeReceipt(['small_1', 'small_2']),
          makeReceipt(['tiny_tool', 'big_tool']),
        ),
      ]),
    );
    expect(parallelCapped?.activeTools).toEqual([
      'tool_search',
      'small_1',
      'small_2',
      'tiny_tool',
    ]);
  });

  test('keeps alwaysOn/pins disjoint from selected slots, fails closed on base+latest overflow, and restores exact order on durable recovery', async () => {
    const events: DeferredAgentToolEvent[] = [];
    let dynamicPins: string[] = [];
    const deferred = createDeferredAgentToolSurface<{ mode: 'member' | 'broadcast' }>({
      runtimeTools: [
        makeTool('always_tool'),
        makeTool('pin_tool', 'p'.repeat(400)),
        makeTool('sel_1'),
        makeTool('sel_2'),
        makeTool('big_sel', 'b'.repeat(700)),
      ],
      alwaysOn: ['always_tool'],
      pins: () => dynamicPins,
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 3,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 2, maxActiveTools: 4, maxSchemaBytes: 2_200 },
      observe: (event) => events.push(event),
    });
    const prepare = deferred.prepareStep();

    // Searching an alwaysOn tool does not consume a maxSelectedTools slot or duplicate in activeTools.
    const withAlways = await prepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['always_tool', 'sel_1'])),
        searchToolMessage(makeReceipt(['sel_2'])),
      ]),
    );
    expect(withAlways?.activeTools).toEqual([
      'tool_search',
      'always_tool',
      'sel_1',
      'sel_2',
    ]);
    // Empty responseMessages => recovery source is 'durable'.
    expect(events.at(-1)?.source).toBe('durable');

    // Non-empty responseMessages with valid search receipt => source is 'current'.
    const freshReceipt = searchToolMessage(makeReceipt(['sel_2']));
    await prepare(
      makeStepInput([searchToolMessage(makeReceipt(['sel_1'])), freshReceipt], {
        responseMessages: [freshReceipt],
      }),
    );
    expect(events.at(-1)?.source).toBe('current');

    // Dynamic pin + latest big_sel exceeds maxSchemaBytes even with all older selected evicted -> AgentContextOverflowError.
    dynamicPins = ['pin_tool'];
    await expect(
      prepare(
        makeStepInput([
          searchToolMessage(makeReceipt(['sel_1'])),
          searchToolMessage(makeReceipt(['big_sel'])),
        ]),
      ),
    ).rejects.toBeInstanceOf(AgentContextOverflowError);

    // Earlier step overflow followed by a later fitting receipt resets overflowedLatest and succeeds.
    const recoveredFromOlderOverflow = await prepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['big_sel'])),
        searchToolMessage(makeReceipt(['sel_1'])),
      ]),
    );
    expect(recoveredFromOlderOverflow?.activeTools).toEqual([
      'tool_search',
      'always_tool',
      'pin_tool',
      'sel_1',
    ]);
  });

  test('proves baseline FIFO/LRU eviction, assistant-only tool-call refresh, maxActiveTools eviction/overflow, tool_search alwaysOn dedup, buildActiveToolSpecs guards, and isolated runId/surfaceKey fencing', async () => {
    // 1. Baseline unrefreshed FIFO/LRU and same-receipt insertion-order eviction (fails if inverted to LIFO).
    const baseSurface = createDeferredAgentToolSurface<{ mode: 'member' | 'broadcast' }>({
      runtimeTools: [makeTool('tool_a'), makeTool('tool_b'), makeTool('tool_c')],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 3,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 2, maxActiveTools: 4, maxSchemaBytes: 16_384 },
    });
    const basePrepare = baseSurface.prepareStep();
    const unrefreshed = await basePrepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['tool_a'])),
        searchToolMessage(makeReceipt(['tool_b'])),
        searchToolMessage(makeReceipt(['tool_c'])),
      ]),
    );
    expect(unrefreshed?.activeTools).toEqual(['tool_search', 'tool_b', 'tool_c']);

    const sameReceiptFifo = await basePrepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['tool_a', 'tool_b'])),
        searchToolMessage(makeReceipt(['tool_c'])),
      ]),
    );
    expect(sameReceiptFifo?.activeTools).toEqual(['tool_search', 'tool_b', 'tool_c']);

    // 2. Isolated assistant tool-call refresh (no paired tool-result message).
    const assistantCallOnly: AgentModelMessage = {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call-a-only',
          toolName: 'tool_a',
          input: { value: 'pending' },
        },
      ],
    };
    const assistantRefreshed = await basePrepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['tool_a'])),
        searchToolMessage(makeReceipt(['tool_b'])),
        assistantCallOnly,
        searchToolMessage(makeReceipt(['tool_c'])),
      ]),
    );
    expect(assistantRefreshed?.activeTools).toEqual(['tool_search', 'tool_a', 'tool_c']);

    // 3. maxActiveTools-only eviction (maxSelectedTools: 4 > active room 1, large maxSchemaBytes)
    //    and baseNames.length === maxActiveTools + non-base latest receipt -> AgentContextOverflowError.
    let activePins: string[] = [];
    const tightActiveSurface = createDeferredAgentToolSurface<{
      mode: 'member' | 'broadcast';
    }>({
      runtimeTools: [
        makeTool('always_a'),
        makeTool('pin_a'),
        makeTool('tool_a'),
        makeTool('tool_b'),
      ],
      alwaysOn: ['always_a'],
      pins: () => activePins,
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 3,
        maxResultBytes: 2_048,
      },
      activation: { maxSelectedTools: 4, maxActiveTools: 3, maxSchemaBytes: 64_000 },
    });
    const tightPrepare = tightActiveSurface.prepareStep();
    const activeEvicted = await tightPrepare(
      makeStepInput([
        searchToolMessage(makeReceipt(['tool_a'])),
        searchToolMessage(makeReceipt(['tool_b'])),
      ]),
    );
    expect(activeEvicted?.activeTools).toEqual(['tool_search', 'always_a', 'tool_b']);

    activePins = ['pin_a']; // baseNames.length === 3 === maxActiveTools
    await expect(
      tightPrepare(makeStepInput([searchToolMessage(makeReceipt(['tool_a']))])),
    ).rejects.toBeInstanceOf(AgentContextOverflowError);

    // 4. Direct tool_search.execute with [alwaysOn, deferred] under tight maxSelectedTools: 1 & maxActiveTools: 3.
    const searchEvents: DeferredAgentToolEvent[] = [];
    const searchDedupSurface = createDeferredAgentToolSurface<{
      mode: 'member' | 'broadcast';
    }>({
      runtimeTools: [makeTool('always_match'), makeTool('deferred_match')],
      alwaysOn: ['always_match'],
      search: {
        name: 'tool_search',
        maxQueryBytes: 128,
        maxResults: 2,
        maxResultBytes: 2_048,
        select: () => ['always_match', 'deferred_match'],
      },
      activation: { maxSelectedTools: 1, maxActiveTools: 3, maxSchemaBytes: 16_384 },
      observe: (event) => searchEvents.push(event),
    });
    const mounted = searchDedupSurface.mount(
      {
        context: { mode: 'member' },
        run: makeRun('run-search'),
        signal: new AbortController().signal,
        toolFenceLifecycle: { beforeHandle: () => undefined },
      },
      { access: { open: 'local-operator' } },
    );
    const searchResult = await mounted.tool_search?.execute?.(
      { query: 'match' },
      { toolCallId: 'sr-1', messages: [] },
    );
    expect(searchResult).toMatchObject({
      status: 'SELECTED',
      selected: ['always_match', 'deferred_match'],
    });
    expect(searchEvents.at(-1)?.activeTools).toBe(3);

    // 5. buildActiveToolSpecs deduplicates requestedActive and refuses prototype keys via Object.hasOwn.
    const specResult = buildActiveToolSpecs(mounted, [
      'deferred_match',
      'deferred_match',
      'toString',
      'constructor',
      'missing_tool',
      'always_match',
    ]);
    expect(specResult.activeNames).toEqual(['deferred_match', 'always_match']);
    expect(specResult.specs.map((s) => s.name)).toEqual([
      'deferred_match',
      'always_match',
    ]);

    // 6. Isolated runId fencing (same surface, same known tool name) and surfaceKey fencing (same runId, shared tool name).
    const multiSurface = createDeferredAgentToolSurface<{ mode: 'member' | 'broadcast' }>(
      {
        surfaces: {
          member: { runtimeTools: [makeTool('shared_tool'), makeTool('member_only')] },
          broadcast: { runtimeTools: [makeTool('shared_tool')] },
        },
        selectSurface: ({ context }) => context.mode,
        search: {
          name: 'tool_search',
          maxQueryBytes: 128,
          maxResults: 2,
          maxResultBytes: 2_048,
        },
        activation: { maxSelectedTools: 3, maxActiveTools: 5, maxSchemaBytes: 16_384 },
      },
    );
    const multiPrepare = multiSurface.prepareStep();
    const runIsolated = await multiPrepare(
      makeStepInput(
        [
          searchToolMessage(
            makeReceipt(['shared_tool'], { runId: 'other-run', surfaceKey: 'member' }),
          ),
          searchToolMessage(
            makeReceipt(['member_only'], { runId: 'run-1', surfaceKey: 'member' }),
          ),
        ],
        { runId: 'run-1', mode: 'member' },
      ),
    );
    expect(runIsolated?.activeTools).toEqual(['tool_search', 'member_only']);

    const surfaceIsolated = await multiPrepare(
      makeStepInput(
        [
          searchToolMessage(
            makeReceipt(['shared_tool'], { runId: 'run-1', surfaceKey: 'member' }),
          ),
        ],
        { runId: 'run-1', mode: 'broadcast' },
      ),
    );
    expect(surfaceIsolated?.activeTools).toEqual(['tool_search']);
  });
});
