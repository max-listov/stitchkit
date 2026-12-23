/**
 * Compile-time contract of the one runtime-tool declaration.
 *
 * `bun test` does not pick this file up (no `.test.` segment); `tsc --noEmit`
 * (`bun run check`) does, so it asserts with types only.
 */
import { z } from 'zod';
import {
  createDeferredAgentToolSurface,
  type DeferredAgentToolSurfaceDefinition,
} from '../src/entrypoints/agent-runtime';
import {
  type CliConfig,
  type CliInvokerConfig,
  createCliInvoker,
  type RuntimeToolDefinition,
  type RuntimeToolDefinitionWithOutput,
} from '../src/entrypoints/cli';
import { defineRuntimeTool } from '../src/entrypoints/tools';
import { mountAgent } from '../src/entrypoints/tools/agent';
import {
  buildMcpServer,
  type RuntimeToolDefinition as McpRegisteredTool,
  type RuntimeMcpToolPresenters,
} from '../src/entrypoints/tools/mcp';

const input = z.object({ text: z.string() });
const output = z.object({ size: z.number() });

// An inline handler in a registration list is contextually typed, not erased.
const inline: CliInvokerConfig = {
  name: 'inline',
  access: { open: 'local-operator' },
  runtimeTools: [
    {
      name: 'inline_tool',
      description: 'Inline registration',
      identity: { serviceName: 'probe', action: 'inline', method: 'POST' },
      expose: ['CLI'],
      input,
      output,
      handler: ({ input: parsed, signal, source }) => {
        const keys: string[] = Object.keys(parsed);
        const aborted: boolean | undefined = signal?.aborted;
        void aborted;
        void source;
        // @ts-expect-error The parsed input is an object, never `never` or a bare string.
        const wrong: string = parsed;
        void wrong;
        return { size: keys.length };
      },
    },
  ],
};
void inline;

// An inline handler is typed in the other registration lists too.
const cliConfig: CliConfig = {
  name: 'cli',
  version: '1',
  access: { open: 'local-operator' },
  runtimeTools: [
    {
      name: 'void_tool',
      description: 'No output',
      identity: { serviceName: 'probe', action: 'noop', method: 'POST' },
      expose: ['CLI'],
      input,
      handler: ({ input: parsed }) => {
        void Object.keys(parsed);
      },
    },
  ],
};
void cliConfig;
void mountAgent([], {
  access: { open: 'local-operator' },
  runtimeTools: [
    {
      name: 'agent_inline',
      description: 'Inline Agent registration',
      identity: { serviceName: 'probe', action: 'agent', method: 'POST' },
      input,
      output,
      handler: ({ input: parsed }) => ({ size: Object.keys(parsed).length }),
    },
  ],
});
void buildMcpServer({
  access: { open: 'local-operator' },
  serverInfo: { name: 'inline', version: '1' },
  services: [],
  runtimeTools: [
    {
      name: 'mcp_inline',
      description: 'Inline MCP registration',
      identity: { serviceName: 'probe', action: 'mcp', method: 'POST' },
      input,
      output,
      handler: ({ input: parsed }) => ({ size: Object.keys(parsed).length }),
    },
  ],
});

// A definition constructed against its own schema is typed exactly and registers.
const measured = {
  name: 'measure',
  description: 'Typed construction',
  identity: { serviceName: 'probe', action: 'measure', method: 'POST' },
  expose: ['CLI'],
  input,
  output,
  handler: ({ input: parsed }) => ({ size: parsed.text.length }),
} satisfies RuntimeToolDefinitionWithOutput<typeof input, typeof output>;
const registered: readonly RuntimeToolDefinition[] = [measured];

// A registered list is the deferred surface's catalog without a conversion.
const deferredCatalog: DeferredAgentToolSurfaceDefinition['runtimeTools'] = registered;
void deferredCatalog;
createDeferredAgentToolSurface({
  runtimeTools: registered,
  search: { name: 'tool_search', maxQueryBytes: 10, maxResults: 1, maxResultBytes: 512 },
  activation: { maxSelectedTools: 1, maxActiveTools: 2, maxSchemaBytes: 1_000 },
});
void createCliInvoker({
  access: { open: 'local-operator' },
  name: 'typed',
  runtimeTools: registered,
});

// Construction stays strict: a callback may not require a field the schema omits.
const wideInput = z.object({ text: z.string(), required: z.string() });
const tooNarrow: RuntimeToolDefinitionWithOutput<
  typeof wideInput,
  typeof output
>['handler'] = ({ input: parsed }) => ({ size: parsed.required.length });
const refused: RuntimeToolDefinitionWithOutput<typeof input, typeof output> = {
  ...measured,
  // @ts-expect-error A pretyped handler needing an undeclared field is refused at construction.
  handler: tooNarrow,
};
void refused;

// The presenters are the adapter's extension of the one declaration.
const presented = defineRuntimeTool({
  ...measured,
  present: {
    mcp: ({ size }) => ({ content: [{ type: 'text', text: String(size) }] }),
    agent: ({ size }) => ({ type: 'text', value: String(size) }),
  },
});
const asRegistered: McpRegisteredTool = presented;
const asMcpPresented: RuntimeToolDefinitionWithOutput<
  typeof input,
  typeof output,
  undefined,
  RuntimeMcpToolPresenters<z.output<typeof output>>
> = presented;
void asRegistered;
void asMcpPresented;
const neutralWithPresenter: RuntimeToolDefinitionWithOutput<typeof input, typeof output> =
  {
    ...measured,
    // @ts-expect-error The neutral declaration carries no presenters unless an adapter names them.
    present: { mcp: () => ({ content: [] }) },
  };
void neutralWithPresenter;

// A registered handler is not callable without the context the runner builds.
const first = registered[0];
if (first) {
  // @ts-expect-error The registered handler needs the runner's call context.
  first.handler({ input: { text: 'x' } });
}

// The deferred catalog still demands an executable declaration.
const notExecutable: DeferredAgentToolSurfaceDefinition['runtimeTools'] = [
  // @ts-expect-error A catalog entry without a handler is refused.
  {
    name: 'x',
    description: 'x',
    identity: { serviceName: 'p', action: 'x', method: 'POST' },
    input,
  },
];
void notExecutable;
