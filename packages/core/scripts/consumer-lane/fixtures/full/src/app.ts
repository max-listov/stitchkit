/**
 * A consumer that opted into the optional peers and mounts the tool surface.
 *
 * This is where the observability work of 0.30–0.32 has to be proved from the
 * outside: the hook that carries the cause of a failed tool call, and the audit
 * row that names it. Both were reported by a consuming project rather than
 * caught here, because in-repo tests call the executor directly — they never go
 * through a real mount, from an installed package, with the peer present.
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { QueryClient } from '@tanstack/react-query';
import { MockLanguageModelV4 } from 'ai/test';
import { ApiError, createLiveStateController } from 'stitchkit';
import {
  AgentContextOverflowError,
  AgentProviderResponseSchema,
  composeAgentPrompt,
  createAgentRuntime,
  createAgentStateSlotStore,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
  defineStateSlot,
} from 'stitchkit/agent-runtime';
import { fromAiSdkModel } from 'stitchkit/agent-runtime/ai-sdk';
import { anthropicProvider } from 'stitchkit/agent-runtime/anthropic';
import { openAiProvider } from 'stitchkit/agent-runtime/openai';
import { openRouterProvider } from 'stitchkit/agent-runtime/openrouter';
import {
  createAgentRaceTrace,
  createScriptedModelDriver,
} from 'stitchkit/agent-runtime/testing';
import { createCli, defineCliCommand } from 'stitchkit/cli';
import { defineContract, defineErrors } from 'stitchkit/contract';
import { createManagedFileBoundary } from 'stitchkit/files';
import { createObservability, type RequestEvent } from 'stitchkit/observability';
import { createEntityCacheHandlers, type EntityCacheEvent } from 'stitchkit/react';
import { implement, ShutdownOptionsSchema } from 'stitchkit/server';
import {
  buildToolManifest,
  createToolInvoker,
  defineDownloadTool,
  defineRuntimeTool,
  defineUploadTool,
  defineViewFileTool,
  defineWaitTool,
  describeToolCatalog,
  type ErrorHintFn,
  flattenToolJsonSchema,
  listToolNames,
  mountAgentTools,
  summarizeTransports,
  type ToolAccess,
  type ToolCallContext,
  type ToolCallHooks,
  type ToolGate,
  type ToolLifecycle,
  type ToolPresentationSchema,
  type ToolResult,
} from 'stitchkit/tools';
import { mountAgent } from 'stitchkit/tools/agent';
import {
  bindStdioProcessSignals,
  buildMcpServer,
  createMcpHandler,
  createMcpHttpRoute,
  EXT_APPS_BUNDLE_PLACEHOLDER,
  inlineMcpAppBundle,
  RESOURCE_MIME_TYPE,
  validateMcpSchemas,
} from 'stitchkit/tools/mcp';
import { z } from 'zod';

declare const process: {
  env: Record<string, string | undefined>;
  execPath: string;
  exit(code: number): never;
};

let failures = 0;
function check(what: string, ok: boolean, detail?: unknown): void {
  if (ok) return;
  failures += 1;
  console.error(`  ✗ ${what}`, detail === undefined ? '' : detail);
}

check(
  'managed shutdown exposes a separate realtime close bound',
  ShutdownOptionsSchema.parse({}).realtimeCloseTimeoutMs === 1_000,
);

let deliverProgress = (_event: { revision: number; percent: number }): void => undefined;
const packedLiveQuery = new QueryClient();
const packedProgress = createLiveStateController<
  { revision: number; percent: number },
  { revision: number; percent: number }
>({
  source: {
    open: async ({ onEvent }) => {
      deliverProgress = onEvent;
      return { snapshot: { revision: 1, percent: 10 }, close: () => undefined };
    },
  },
  applyEvent: (state, event: { revision: number; percent: number }) =>
    event.revision === state.revision + 1
      ? { outcome: 'applied' as const, state: event }
      : event.revision <= state.revision
        ? { outcome: 'duplicate' as const }
        : { outcome: 'gap' as const },
  maxBufferedEvents: 4,
  maxBufferedBytes: 256,
  sizeOfEvent: () => 16,
});
const unsubscribePackedProgress = packedProgress.subscribe((snapshot) => {
  if (snapshot.phase === 'live' && snapshot.value) {
    packedLiveQuery.setQueryData(['progress'], snapshot.value);
  }
});
await packedProgress.start();
deliverProgress({ revision: 2, percent: 25 });
check(
  'live-state projects a validated absolute view into the existing React Query cache',
  packedLiveQuery.getQueryData<{ revision: number; percent: number }>(['progress'])
    ?.percent === 25,
);
unsubscribePackedProgress();
await packedProgress.close();

const packedRaceTrace = createAgentRaceTrace();
packedRaceTrace.record('admission');
packedRaceTrace.record('terminal');
packedRaceTrace.assertBefore('admission', 'terminal');

const zeroTokens = { value: 0, provenance: 'computed' } as const;
const packedPromptOverflow = await composeAgentPrompt([])({
  context: {},
  signal: new AbortController().signal,
  historyTokens: zeroTokens,
  oversizePolicy: 'compact',
  budget: {
    contextWindow: 100,
    reservedOutput: 101,
    toolSchemas: zeroTokens,
    attachments: zeroTokens,
    providerOverhead: zeroTokens,
  },
});
check(
  'packed prompt rejects irreducible reservation overflow',
  packedPromptOverflow.contextDecision === 'oversized' &&
    packedPromptOverflow.availableHistoryTokens === -1,
);

const packedApiError = new ApiError('CONFLICT', {
  status: 409,
  traceId: 'packed-trace-id',
});

const emptyProtocol = defineAgentProtocol({
  context: z.object({}),
  inputMetadata: z.object({}),
});
const packedDescriptor = (modelId: string) => ({
  provider: 'packed',
  modelId,
  contextWindow: 1_000,
  capabilities: [],
});
const packedAgentStore = createMemoryAgentRuntimeStore();
const packedAgentRuntime = createAgentRuntime({
  protocol: emptyProtocol,
  store: packedAgentStore,
  models: {
    resolve: () => ({
      descriptor: packedDescriptor('packed-model'),
      driver: fromAiSdkModel(new MockLanguageModelV4()),
    }),
  },
  prompt: () => {
    throw new Error('packed pre-stream failure');
  },
  tools: () => ({}),
});
const packedAgentTicket = packedAgentRuntime.submit({
  conversationId: 'packed-conversation',
  idempotencyKey: 'packed-input',
  context: {},
  parts: [{ type: 'text', text: 'hello' }],
});
await packedAgentTicket.accepted;
const packedAgentTerminal = await packedAgentTicket.result;
check(
  'the packed agent runtime terminalizes a pre-stream failure as its own',
  // Pre-stream: the provider was never reached, so the reason must not name it.
  packedAgentTerminal.reason === 'runtime_failure' &&
    packedAgentTerminal.run.state === 'failed',
);
check(
  'the packed agent runtime exposes the stale-safe orphan boundary',
  typeof packedAgentRuntime.abandon === 'function',
);
await packedAgentRuntime.close();

const packedGoal = defineStateSlot({
  name: 'packed-goal',
  schema: z.object({ objective: z.string() }),
});
const packedDurableStore = createMemoryAgentRuntimeStore();
await createAgentStateSlotStore({
  store: packedDurableStore,
  definitions: [packedGoal],
}).set({
  conversationId: 'packed-durable',
  name: 'packed-goal',
  value: { objective: 'round trip' },
  actor: 'human',
});
const packedArchive = await packedDurableStore.exportConversation('packed-durable');
const packedRestoredStore = createMemoryAgentRuntimeStore();
await packedRestoredStore.importConversation(packedArchive);
check(
  'the packed agent ledger round-trips canonical archive bytes',
  new TextDecoder().decode(
    await packedRestoredStore.exportConversation('packed-durable'),
  ) === new TextDecoder().decode(packedArchive),
);
await packedDurableStore.appendEvent({
  conversationId: 'packed-durable',
  kind: 'provider/response',
  payload: {
    runId: 'packed-run',
    attempt: 1,
    stepNumber: 0,
    response: { id: 'packed-generation', provider: 'PackedProvider' },
  },
});
const packedProviderResponseEvent = (
  await packedDurableStore.readEvents({ conversationId: 'packed-durable', limit: 100 })
).items.find((event) => event.kind === 'provider/response');
const packedProviderResponse = z
  .object({ response: AgentProviderResponseSchema })
  .parse(packedProviderResponseEvent?.payload).response;
check(
  'the packed agent ledger exposes provider response identity through the public schema',
  packedProviderResponse.id === 'packed-generation' &&
    packedProviderResponse.provider === 'PackedProvider',
);

const packedCatalog = describeToolCatalog({
  runtimeTools: [
    defineRuntimeTool({
      name: 'packed_catalog_probe',
      description: 'Packed catalog probe',
      identity: { serviceName: 'packed', action: 'catalog-probe', method: 'GET' },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handler: () => ({ ok: true }),
    }),
  ],
  transport: 'AGENT',
});
check(
  'the packed tool catalog reports model-facing name and schema bytes',
  packedCatalog[0]?.name === 'packed_catalog_probe' && packedCatalog[0].schemaBytes > 0,
);

const packedStepDriver = createScriptedModelDriver({ steps: [] });
const packedStepRuntime = createAgentRuntime({
  protocol: emptyProtocol,
  store: createMemoryAgentRuntimeStore(),
  models: {
    resolve: () => ({
      descriptor: packedDescriptor('packed-step-model'),
      driver: packedStepDriver,
    }),
  },
  prompt: () => ({
    instructions: 'packed',
    sections: [],
    instructionTokens: { provenance: 'unavailable' },
    contextDecision: 'fits',
  }),
  tools: () => ({}),
  loop: {
    prepareStep: () => {
      throw new AgentContextOverflowError('packed step budget');
    },
  },
});
const packedStepTerminal = await packedStepRuntime.submit({
  conversationId: 'packed-step-conversation',
  idempotencyKey: 'packed-step-input',
  context: {},
  parts: [{ type: 'text', text: 'hello' }],
}).result;
check(
  'the packed agent runtime preserves a typed step context refusal',
  packedStepTerminal.reason === 'context_overflow' &&
    packedStepDriver.requests.length === 0,
);
await packedStepRuntime.close();

const packedKey = { apiKey: 'packed-no-network-key' };
check(
  'the packed native providers construct model drivers without network or SDK peers',
  openRouterProvider(packedKey).create('provider/model').modelId === 'provider/model' &&
    openAiProvider(packedKey).create('gpt-6.2-sol').provider === 'openai' &&
    anthropicProvider(packedKey).create('claude-sonnet-5-5').provider === 'anthropic',
);
check(
  'the packed root ApiError exposes its response trace id',
  packedApiError.traceId === 'packed-trace-id',
);
if (process.env.STITCHKIT_COMPILE_REMOVED_API) {
  // @ts-expect-error ApiError response correlation is readonly for consumers.
  packedApiError.traceId = 'replacement';
}

const packedErrors = defineErrors({
  QUOTA_EXCEEDED: {
    status: 429,
    details: z.object({ retryAfterSeconds: z.number().positive() }),
  },
});
const packedError = packedErrors.errors.QUOTA_EXCEEDED({
  details: { retryAfterSeconds: 30 },
});
check(
  'the packed domain error factory preserves status and typed details',
  packedError.status === 429 && packedError.details.retryAfterSeconds === 30,
);

const presentation: ToolPresentationSchema = flattenToolJsonSchema(
  z.toJSONSchema(
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), value: z.string() }),
      z.object({ kind: z.literal('b'), count: z.number() }),
    ]),
    { io: 'input' },
  ),
);
check(
  'the packed presentation compiler exposes one object without executable Zod',
  presentation.type === 'object' && !('oneOf' in presentation),
);

const widgets = defineContract(
  { prefix: 'widgets' },
  {
    update: {
      method: 'POST',
      path: '/:id',
      desc: 'Update a widget',
      params: z.object({ id: z.string() }),
      input: z.object({ name: z.string() }),
      output: z.object({ id: z.string() }),
      expose: ['AGENT', 'CLI'],
      tool: { name: 'update_widget' },
    },
  },
);

const thrown = new Error('ECONNREFUSED 10.0.0.4:5432');

const service = implement(widgets, {
  update: (ctx) => {
    if (ctx.params.id === 'boom') throw thrown;
    return { id: ctx.params.id };
  },
});

const signedWebhook = defineContract(
  { prefix: 'signed-webhook' },
  {
    receive: {
      method: 'POST',
      path: '/',
      desc: 'Receive signed webhook',
      rawBody: true,
      input: z.object({ event: z.string() }),
      output: z.object({ rawLength: z.number() }),
    },
  },
);
implement(signedWebhook, {
  receive: (context) => {
    const rawBody: string = context.rawBody;
    const request: Request = context.req;
    void request;
    return { rawLength: rawBody.length };
  },
});

const packedMultiRound = defineContract(
  { prefix: 'approval', scope: 'admin' },
  {
    approve: {
      method: 'POST',
      path: '/',
      desc: 'Approve with ordered typed input',
      expose: ['MCP'],
      output: z.object({ approved: z.boolean(), reason: z.string() }),
      tool: {
        mcp: {
          inputRequired: [
            {
              key: 'confirmation',
              message: 'Approve?',
              schema: z.object({ approved: z.boolean() }),
            },
            {
              key: 'reason',
              message: 'Reason?',
              schema: z.object({ value: z.string() }),
            },
          ],
        },
      },
    },
  },
);
implement(packedMultiRound, {
  approve: ({ mcpInput }) => ({
    approved: mcpInput?.confirmation.approved ?? false,
    reason: mcpInput?.reason.value ?? '',
  }),
});

const NativeInputSchema = z.object({ id: z.string() });
const NativeOutputSchema = z.object({ updated: z.boolean() });
const packedResourceUri = 'ui://consumer/native-update.html';
const nativeDefinition = defineRuntimeTool({
  name: 'native_update',
  description: 'Update through native MCP content',
  identity: {
    serviceName: 'nativeWidgets',
    action: 'update',
    scope: 'admin',
    method: 'PATCH',
  },
  input: NativeInputSchema,
  output: NativeOutputSchema,
  ui: { resourceUri: packedResourceUri },
  handler: ({ input, mcp }) => {
    const clientName: string | undefined = mcp?.clientInfo?.name;
    void clientName;
    return { updated: input.id.length > 0 };
  },
  present: {
    mcp: (output) => ({
      content: [{ type: 'text', text: output.updated ? 'updated' : 'unchanged' }],
    }),
    agent: (output) => ({ type: 'json', value: output }),
  },
});

const packedWaitDefinition = defineWaitTool({
  name: 'wait_for_native',
  description: 'Wait for a packed native operation',
  identity: { serviceName: 'nativeWidgets', action: 'waitForNative' },
  input: z.object({ id: z.string() }),
  state: z.object({ id: z.string(), ready: z.boolean() }),
  poll: async ({ id }) => ({ id, ready: true }),
  done: (state) => state.ready,
});
const packedFiles = await createManagedFileBoundary({ root: '/tmp' });
const packedDownloadDefinition = defineDownloadTool({
  name: 'download_native',
  description: 'Download a packed native result',
  identity: { serviceName: 'nativeWidgets', action: 'downloadNative' },
  input: z.object({ url: z.url() }),
  resolveUrl: ({ url }) => url,
  files: packedFiles,
});
const packedUploadDefinition = defineUploadTool({
  name: 'upload_native',
  description: 'Upload a packed native input',
  identity: { serviceName: 'nativeWidgets', action: 'uploadNative' },
  output: z.object({ path: z.string(), uploaded: z.boolean() }),
  files: packedFiles,
  upload: async (source) => ({ path: source.ref.path, uploaded: true }),
});
const packedViewDefinition = defineViewFileTool({
  name: 'view_native',
  description: 'View protected packed media',
  identity: { serviceName: 'nativeWidgets', action: 'viewNative' },
});
check(
  'the packed managed view factory carries MCP and Agent exposure by default',
  JSON.stringify(listToolNames({ runtimeTools: [packedViewDefinition] })[0]?.expose) ===
    JSON.stringify(['MCP', 'AGENT']),
);
const packedRuntimeTools = [
  nativeDefinition,
  packedWaitDefinition,
  packedDownloadDefinition,
  packedUploadDefinition,
];

const packedNativeServer = buildMcpServer(
  {
    access: { open: 'local-operator' },
    serverInfo: { name: 'consumer', version: '1' },
    services: [],
    runtimeTools: packedRuntimeTools,
  },
  undefined,
);
check('the packed MCP surface accepts a typed runtime definition', !!packedNativeServer);
let rawMounted = false;
buildMcpServer(
  {
    access: { open: 'local-operator' },
    serverInfo: { name: 'consumer-raw', version: '1' },
    services: [],
    rawTools: () => {
      rawMounted = true;
    },
  },
  undefined,
);
check('the packed rawTools escape hatch remains explicit', rawMounted);
const packedAccess: ToolAccess = { open: 'local-operator' };
const packedMount = { access: packedAccess, runtimeTools: [nativeDefinition] };
check(
  'the packed Agent mounts accept the same runtime definition',
  typeof mountAgent([], packedMount).native_update?.execute === 'function' &&
    typeof mountAgentTools([], packedMount).native_update?.execute === 'function',
);
const packedSurface = { services: [service], runtimeTools: packedRuntimeTools };
const packedInvoker = createToolInvoker(service, {
  access: { open: 'local-operator' },
  transport: 'AGENT',
});
check(
  'the packed in-process invoker runs the canonical contract tool',
  JSON.stringify(
    await packedInvoker.invokeOrThrow('update_widget', { id: 'invoked', name: 'x' }),
  ) === JSON.stringify({ id: 'invoked' }),
);
let cliVersion = '';
await createCli({
  access: { open: 'local-operator' },
  name: 'packed-cli',
  version: '1',
  services: [service],
  argv: ['--version'],
  stdout: (text) => {
    cliVersion += text;
  },
  exit: () => undefined,
});
check('the packed CLI entrypoint executes', cliVersion === 'packed-cli 1\n');
const packedCliRuntime = defineRuntimeTool({
  name: 'local_runtime',
  description: 'Run a packed pathless CLI operation',
  identity: { serviceName: 'local', action: 'runtime', method: 'POST' },
  input: z.object({ value: z.string() }),
  output: z.object({ value: z.string() }),
  expose: ['CLI'],
  handler: ({ input }) => input,
});
const packedNativeCommand = defineCliCommand({
  name: 'doctor',
  description: 'Inspect the packed executable',
  input: z.object({ target: z.string() }),
  output: z.object({ target: z.string() }),
  handler: ({ input }) => input,
  present: ({ result }) => `doctor:${result.target}\n`,
  exitCode: (result) => (result.target === 'packed' ? 7 : 0),
});
let cliRuntimeOutput = '';
await createCli({
  access: { open: 'local-operator' },
  name: 'packed-cli',
  version: '1',
  services: [],
  runtimeTools: [packedCliRuntime],
  commands: [packedNativeCommand],
  argv: ['local_runtime', '--value', 'packed', '--json'],
  stdout: (text) => {
    cliRuntimeOutput += text;
  },
  exit: () => undefined,
});
check(
  'the packed CLI executes an explicit pathless runtime definition',
  JSON.parse(cliRuntimeOutput).value === 'packed',
);
let cliNativeOutput = '';
let cliNativeExit = -1;
await createCli({
  access: { open: 'local-operator' },
  name: 'packed-cli',
  version: '1',
  services: () => {
    throw new Error('native dispatch resolved managed services');
  },
  resolveAuth: () => {
    throw new Error('native dispatch resolved auth');
  },
  commands: [packedNativeCommand],
  defaultCommand: 'doctor',
  commandSettings: { doctor: { aliases: { t: 'target' }, positionals: [] } },
  argv: ['-t', 'packed'],
  stdout: (text) => {
    cliNativeOutput += text;
  },
  exit: (code) => {
    cliNativeExit = code;
  },
});
check(
  'the packed native CLI applies default, alias, presentation and exit policy before auth',
  cliNativeOutput === 'doctor:packed\n' && cliNativeExit === 7,
);
const idleStdioSignals = bindStdioProcessSignals(
  { close: async () => undefined },
  { signals: [] },
);
idleStdioSignals.close();
await idleStdioSignals.promise;
check(
  'the packed manifest includes contract and runtime tools without a local schema walker',
  buildToolManifest({ ...packedSurface, transport: 'AGENT' }).length === 5,
);
check(
  'the packed managed native factories join the canonical manifest',
  ['wait_for_native', 'download_native', 'upload_native'].every((name) =>
    buildToolManifest({ ...packedSurface, transport: 'MCP' }).some(
      (entry) => entry.name === name,
    ),
  ),
);
check(
  'the packed name snapshot carries the runtime origin',
  listToolNames(packedSurface).some(
    (entry) => entry.kind === 'runtime' && entry.name === 'native_update',
  ),
);
check(
  'the packed transport summary counts the runtime definition',
  summarizeTransports(packedSurface).runtimeTools === 4,
);

interface PackedEntity {
  id: string;
  workspaceId: string;
  label: string;
  internal: string;
}
interface PackedListItem {
  id: string;
  label: string;
}
function packedWorkspace(event: EntityCacheEvent<PackedEntity>): string {
  if (event.type !== 'deleted') return event.entity.workspaceId;
  if ('workspaceId' in event.payload && typeof event.payload.workspaceId === 'string') {
    return event.payload.workspaceId;
  }
  throw new Error('A scoped delete must carry its entity');
}
const entityProjection = {
  getId: (entity: PackedEntity) => entity.id,
  getListItemId: (item: PackedListItem) => item.id,
  toListItem: (entity: PackedEntity) => ({ id: entity.id, label: entity.label }),
};
const packedQueryClient = new QueryClient();
packedQueryClient.setQueryData<PackedListItem[]>(['workspace', 'w1', 'entities'], []);
const packedCache = createEntityCacheHandlers<PackedEntity, PackedListItem>({
  ...entityProjection,
  list: {
    key: (event) => ['workspace', packedWorkspace(event), 'entities'],
    shape: 'array',
    createAt: 'start',
    updateMissing: 'skip',
    compare: (left, right) => left.label.localeCompare(right.label),
  },
  detailKey: (event) => ['entities', event.id],
});
packedCache.created(
  { id: 'e1', workspaceId: 'w1', label: 'one', internal: 'private' },
  { queryClient: packedQueryClient, isFresh: () => false },
);
check(
  'the packed projected/scoped entity cache compiles without assertions',
  packedQueryClient.getQueryData<PackedListItem[]>(['workspace', 'w1', 'entities'])?.[0]
    ?.label === 'one',
);

const packedFilteredKey = ['entities', 'open'];
const packedFilteredClient = new QueryClient();
interface PackedFilteredPage {
  items: PackedListItem[];
  nextCursor: string | null;
  total: number;
}
packedFilteredClient.setQueryData<PackedFilteredPage>(packedFilteredKey, {
  items: [],
  nextCursor: null,
  total: 0,
});
// A server order the row does not carry: only a row entering the list is placed.
const packedInsertCache = createEntityCacheHandlers<PackedEntity, PackedListItem>({
  ...entityProjection,
  list: {
    key: ['placed'],
    shape: 'array',
    createAt: 'end',
    updateMissing: 'skip',
    insertCompare: (incoming, existing) => incoming.label.localeCompare(existing.label),
  },
});
packedQueryClient.setQueryData<PackedListItem[]>(
  ['placed'],
  [
    { id: 'z', label: 'zeta' },
    { id: 'a', label: 'alpha' },
  ],
);
packedInsertCache.created(
  { id: 'm', workspaceId: 'w1', label: 'mid', internal: 'private' },
  { queryClient: packedQueryClient, isFresh: () => false },
);
check(
  'the packed insertCompare places only the new row and moves no other',
  packedQueryClient
    .getQueryData<PackedListItem[]>(['placed'])
    ?.map((row) => row.id)
    .join() === 'm,z,a',
);
const packedFilteredCache = createEntityCacheHandlers<PackedEntity, PackedListItem>({
  ...entityProjection,
  list: {
    key: ['entities'],
    shape: 'paginated',
    createAt: 'start',
    updateMissing: 'skip',
    membership: {
      evaluate: (_event, queryKey) => (queryKey[1] === 'open' ? 'include' : 'unknown'),
      unknown: 'invalidate',
    },
    total: { mode: 'reconcile', unknown: 'invalidate' },
  },
});
packedFilteredCache.created(
  { id: 'e2', workspaceId: 'w1', label: 'two', internal: 'private' },
  { queryClient: packedFilteredClient, isFresh: () => false },
);
check(
  'the packed filtered entity cache exposes membership and total policies',
  packedFilteredClient.getQueryData<PackedFilteredPage>(packedFilteredKey)?.total === 1,
);

const defaultMcpHandler = createMcpHandler({
  access: { open: 'local-operator' },
  serverInfo: { name: 'consumer', version: '1' },
  auth: () => ({ id: 'consumer' }),
  security: { allowedHosts: ['consumer.test'] },
  services: [],
  runtimeTools: [nativeDefinition],
  resources: [
    {
      uri: packedResourceUri,
      name: 'Packed native update',
      ui: { prefersBorder: true },
      read: () => '<!doctype html><main>Packed MCP App</main>',
    },
  ],
});
check(
  'the packed handler accepts the default stateless config',
  typeof defaultMcpHandler.fetch === 'function' &&
    typeof defaultMcpHandler.close === 'function',
);
const packedRoute = createMcpHttpRoute({ path: '/mcp', handler: defaultMcpHandler });
check(
  'the packed framework-owned MCP route owns method/path/wrapper wiring',
  packedRoute.method === 'ALL' && packedRoute.path === '/mcp',
);

const httpTransport = new StreamableHTTPClientTransport(
  new URL('http://consumer.test/mcp'),
  {
    fetch: (input, init) => defaultMcpHandler.fetch(new Request(input, init)),
  },
);
const httpClient = new Client(
  { name: 'packed-bun-http', version: '1' },
  { versionNegotiation: { mode: { pin: '2026-07-28' } } },
);
await httpClient.connect(httpTransport);
check(
  'the packed Bun consumer completes a modern HTTP tool call',
  JSON.stringify(
    (
      await httpClient.callTool({
        name: 'native_update',
        arguments: { id: 'packed-http' },
      })
    ).structuredContent,
  ) === JSON.stringify({ updated: true }),
);
const packedResources = await httpClient.listResources();
check(
  'the packed MCP App resource is discoverable with the apps MIME type',
  packedResources.resources.some(
    (resource) =>
      resource.uri === packedResourceUri && resource.mimeType === RESOURCE_MIME_TYPE,
  ),
  packedResources.resources,
);
const packedResource = await httpClient.readResource({ uri: packedResourceUri });
check(
  'the packed MCP App resource preserves HTML and UI metadata',
  JSON.stringify(packedResource).includes('Packed MCP App') &&
    JSON.stringify(packedResource).includes('prefersBorder'),
  packedResource,
);
await httpClient.close();
await defaultMcpHandler.close();

const stdioTransport = new StdioClientTransport({
  command: process.execPath,
  args: [new URL('./mcp-stdio-server.ts', import.meta.url).pathname],
  stderr: 'pipe',
});
const stdioClient = new Client(
  { name: 'packed-bun-stdio', version: '1' },
  { versionNegotiation: { mode: { pin: '2026-07-28' } } },
);
await stdioClient.connect(stdioTransport);
const stdioResult = await stdioClient.callTool({
  name: 'echo_packed',
  arguments: { text: 'packed Bun stdio' },
});
check(
  'the packed Bun consumer completes a modern stdio tool call',
  JSON.stringify(stdioResult.structuredContent) ===
    JSON.stringify({ text: 'packed Bun stdio' }),
  stdioResult.structuredContent,
);
await stdioClient.close();
if (process.env.STITCHKIT_COMPILE_REMOVED_API) {
  createMcpHandler({
    access: { open: 'local-operator' },
    serverInfo: { name: 'consumer', version: '1' },
    auth: () => ({ id: 'consumer' }),
    services: [],
    // @ts-expect-error MCP v2 HTTP is stateless-only; session modes were removed.
    sessionMode: 'stateful',
  });
}

validateMcpSchemas({ services: [service], requirePortableFormats: true });
if (process.env.STITCHKIT_COMPILE_REMOVED_API) {
  // @ts-expect-error 0.37 accepts one object; positional validation is gone.
  validateMcpSchemas([service], 'throw');
}

// ── types a consumer is required to name ─────────────────────────────────────

const lifecycle: ToolLifecycle = { beforeHandle: () => undefined };
const gate: ToolGate = { beforeHandle: () => undefined };
const access: ToolAccess = { gate };
void lifecycle;
const errorHint: ErrorHintFn = () => null;

const seenByOnToolError: unknown[] = [];
const seenByAfterToolCall: Array<{
  result: ToolResult;
  error?: unknown;
  context: ToolCallContext;
}> = [];
const events: RequestEvent[] = [];

const audit = createObservability({
  tools: { write: (e: RequestEvent) => void events.push(e) },
});

const hooks: ToolCallHooks = {
  onToolError: ({ error }) => {
    seenByOnToolError.push(error);
  },
  afterToolCall: (info) => {
    seenByAfterToolCall.push(info);
    // Chain the framework's own audit hook, exactly as a project would.
    void audit.toolCall.afterToolCall?.(info);
  },
};

// ── through a real mount ─────────────────────────────────────────────────────

const tools = mountAgent(service, { hooks, access, errorHint });
const execute = tools.update_widget?.execute;
if (!execute) {
  console.error('  ✗ the mount produced no update_widget tool');
  process.exit(1);
}

// Tool protocol errors retain their raw cause in internal hooks, while stderr
// and the SDK envelope stay safe for the caller.
const originalError = console.error;
const suppressed: unknown[] = [];
console.error = (...args: unknown[]) => void suppressed.push(args[0]);
let failure: unknown;
try {
  await execute(
    { id: 'boom', name: 'x' },
    { toolCallId: 't1', messages: [], context: undefined },
  );
} catch (error) {
  failure = error;
}
const success: unknown = await execute(
  { id: 'w1', name: 'x' },
  { toolCallId: 't2', messages: [], context: undefined },
);
console.error = originalError;

check(
  'the tool boundary keeps raw causes out of stderr',
  suppressed.length === 0,
  suppressed,
);
check(
  'a failing Agent tool rejects through the SDK error channel',
  failure !== undefined,
);
check('a working tool still returns', success !== undefined);

check('onToolError fired once', seenByOnToolError.length === 1, seenByOnToolError.length);
check('it received the value as thrown', seenByOnToolError[0] === thrown);

check('afterToolCall ran for both calls', seenByAfterToolCall.length === 2);
check('the failed call carried the raw value', seenByAfterToolCall[0]?.error === thrown);
check('the successful call carried none', seenByAfterToolCall[1]?.error === undefined);
check(
  'the SDK error carries the scrubbed envelope',
  JSON.stringify(failure).includes('INTERNAL_SERVER_ERROR'),
  failure,
);
check(
  'the SDK envelope does not expose the raw cause',
  !JSON.stringify(failure).includes(thrown.message),
);

// The audit hook is asynchronous by design — let its detached write land.
await new Promise((resolve) => setTimeout(resolve, 20));

const failedRow = events.find((e) => e.ok === false);
check('the audit row exists', failedRow !== undefined);
check(
  'and it names the cause instead of the placeholder',
  failedRow?.errorMessage === 'ECONNREFUSED 10.0.0.4:5432',
  failedRow?.errorMessage,
);
check(
  'while the code stays the contract-stable one',
  failedRow?.errorCode === 'INTERNAL_SERVER_ERROR',
);
check(
  'identity is on the row',
  failedRow?.serviceName === 'widgets' && failedRow?.action === 'update',
  {
    serviceName: failedRow?.serviceName,
    action: failedRow?.action,
  },
);

const inlinedApp = inlineMcpAppBundle(
  `<script type="module">${EXT_APPS_BUNDLE_PLACEHOLDER}</script>`,
);
check(
  'the packed MCP Apps peer inlines its browser runtime',
  !inlinedApp.includes(EXT_APPS_BUNDLE_PLACEHOLDER) &&
    inlinedApp.includes('globalThis.ExtApps'),
  inlinedApp.slice(-200),
);

if (failures > 0) {
  console.error(`full consumer: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('full consumer: ok');
