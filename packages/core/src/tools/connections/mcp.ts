import { z } from 'zod';
import { AppError } from '../../contract/errors';
import type { RuntimeContext } from '../../contract/runtime-context';
import {
  type ToolShown,
  ToolShownSchema,
  toolShownIssue,
} from '../../contract/tool-shown';
import { once } from '../../internal/once';
import { isRecord } from '../../internal/typed';
import { assertNoLegacyTransports } from '../internal/expose';
import { jsonSchemaBytes, recordListedSchema } from '../internal/listed-schema';
import { readDiscoveredToolAnnotations } from '../read-operation';
import { checkedRuntimeTool, type RuntimeToolDefinition } from '../runtime-tool';
import { listedShown } from '../tool-descriptions';
import { listMcpCatalog } from './catalog-cache';
import { McpHttpClient } from './mcp-client';
import { mcpToolFailure, unwrapMcpResult } from './mcp-envelope';
import { McpStdioClient } from './mcp-stdio';
import { assertMcpStdioTransport, isMcpStdioTransport } from './mcp-stdio-process';
import {
  type ConnectionToolSkipReporter,
  listedInputSchema,
  listedOutputSchema,
  mountToolsTolerantly,
  withConnectionToken,
} from './runtime';
import { assertAllowedHost, assertConnectionUrl, connectionAllowedHosts } from './ssrf';
import type {
  DiscoveredMcpTool,
  McpClientConnection,
  McpStdioClientConnectionConfig,
  McpToolFilter,
  MountedConnections,
} from './types';

interface DiscoveredMcpEntry extends DiscoveredMcpTool {
  invalidOutputSchema?: string;
}

function isStdioConnection(
  connection: McpClientConnection,
): connection is McpStdioClientConnectionConfig & { kind: 'mcp' } {
  return isMcpStdioTransport(connection.transport);
}

/** Discover and mount every tool one MCP connection (HTTP or stdio) exposes. */
export async function mountMcpConnection(
  connection: McpClientConnection,
  instanceId: string,
  onSkipped: ConnectionToolSkipReporter,
): Promise<MountedConnections> {
  assertNoLegacyTransports(connection, `MCP connection "${connection.name}"`);
  if (isStdioConnection(connection)) {
    return mountStdioMcpConnection(connection, onSkipped);
  }
  const url = assertConnectionUrl(connection.transport.url, connection.name);
  const allowedHosts = connectionAllowedHosts(url, connection.allowHosts);
  assertAllowedHost(url, allowedHosts, connection.name);

  const httpTransport = connection.transport;
  const createClient = () =>
    new McpHttpClient(connection.name, instanceId, {
      transport: httpTransport,
      allowedHosts,
      ...(connection.timeoutMs !== undefined && { timeoutMs: connection.timeoutMs }),
      ...(connection.maxResponseBytes !== undefined && {
        maxResponseBytes: connection.maxResponseBytes,
      }),
      ...(connection.limits && { limits: connection.limits }),
    });
  const discovery = createClient();
  const listed = await withConnectionToken(
    { instanceId, provider: connection.token, client: discovery },
    async (token) => {
      await discovery.initialize(token);
      return listMcpCatalog({
        store: connection.catalog,
        served: discovery.servedCatalog(),
        list: () =>
          listEveryTool(connection.name, (params) =>
            discovery.request('tools/list', params, token),
          ),
      });
    },
  ).finally(() => discovery.teardown());

  const tools = buildMcpTools(connection, listed, onSkipped, (name, context) => {
    const client = createClient();
    return withConnectionToken(
      { instanceId, provider: connection.token, client, context },
      async (token) => {
        await client.initialize(token, context.signal);
        return client.request(
          'tools/call',
          { name, arguments: context.input },
          token,
          context.signal,
        );
      },
    ).finally(() => client.teardown());
  });
  return { tools, close: async () => undefined };
}

async function mountStdioMcpConnection(
  connection: McpStdioClientConnectionConfig & { kind: 'mcp' },
  onSkipped: ConnectionToolSkipReporter,
): Promise<MountedConnections> {
  assertMcpStdioTransport(connection.transport, connection.name);
  const client = new McpStdioClient(connection.name, {
    transport: connection.transport,
    ...(connection.timeoutMs !== undefined && { timeoutMs: connection.timeoutMs }),
    ...(connection.maxResponseBytes !== undefined && {
      maxResponseBytes: connection.maxResponseBytes,
    }),
    ...(connection.limits && { limits: connection.limits }),
  });
  try {
    const listed = await listEveryTool(connection.name, (params) =>
      client.listTools(params),
    );
    const tools = buildMcpTools(connection, listed, onSkipped, (name, context) =>
      client.callTool(name, context.input, context.signal),
    );
    return { tools, close: () => client.close() };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

/** No catalog is this long; a server that keeps handing out cursors is broken. */
const MAX_TOOL_PAGES = 1_000;

/** Read `tools/list` to its last page. A single page is returned as the server sent it. */
async function listEveryTool(
  connectionName: string,
  ask: (params: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  const first = await ask({});
  if (!isRecord(first) || !Array.isArray(first.tools)) return first;
  const tools: unknown[] = [...first.tools];
  const seen = new Set<string>();
  let cursor = first.nextCursor;
  while (typeof cursor === 'string') {
    if (seen.has(cursor) || seen.size === MAX_TOOL_PAGES) {
      throw new Error(`MCP connection "${connectionName}" never ends its tools list`);
    }
    seen.add(cursor);
    const page = await ask({ cursor });
    if (!isRecord(page) || !Array.isArray(page.tools)) {
      throw new Error(`MCP connection "${connectionName}" returned no tools list`);
    }
    tools.push(...page.tools);
    cursor = page.nextCursor;
  }
  if (seen.size === 0) return first;
  const { nextCursor: _read, ...rest } = first;
  return { ...rest, tools };
}

function buildMcpTools(
  connection: McpClientConnection,
  listed: unknown,
  onSkipped: ConnectionToolSkipReporter,
  invoke: (name: string, context: RuntimeContext) => Promise<unknown>,
): RuntimeToolDefinition[] {
  const discovered = readDiscoveredTools(listed, connection.name);
  const filtered = filterMcpTools(discovered, connection.tools);

  return mountToolsTolerantly(
    filtered,
    connection.name,
    (tool) => tool.name,
    (tool) => {
      const name = tool.name;
      if (tool.invalidOutputSchema) throw new Error(tool.invalidOutputSchema);
      const description = tool.description ?? `External MCP tool "${name}"`;
      const input = listedInputSchema(tool.inputSchema, { dialect: 'mcp' });
      const hasOutputSchema = tool.outputSchema !== undefined;
      const output = tool.outputSchema
        ? listedOutputSchema(tool.outputSchema, { dialect: 'mcp' }).read
        : once(() => z.unknown());
      const { shown: listed } = tool;
      const shown = listed && once(() => readableShown(listed, input.read(), output()));
      const definition = checkedRuntimeTool({
        name,
        description,
        // Calling an MCP tool is a POST whatever the tool does; whether it only
        // reads is the server's published hint, carried as it was given.
        identity: { serviceName: connection.name, action: name, method: 'POST' },
        ...(tool.annotations && { annotations: tool.annotations }),
        ...(connection.expose && { expose: connection.expose }),
        get input() {
          return input.read();
        },
        get output() {
          return output();
        },
        get shown() {
          return shown?.();
        },
        handler: async (context) => {
          const result = await invoke(name, context);
          // The failure is relayed on every transport, not just the CLI:
          // a lost error code is missing information, not a presentation
          // choice.
          if (isRecord(result) && result.isError === true)
            throw mcpToolFailure(name, result);
          if (hasOutputSchema) {
            if (!isRecord(result) || result.structuredContent === undefined) {
              throw new AppError('MCP_STRUCTURED_CONTENT_MISSING', {
                message: `External MCP tool "${name}" declared outputSchema but returned no structuredContent`,
                status: 502,
              });
            }
            return result.structuredContent;
          }
          // The CLI prints, pipes and aggregates this value, so on that
          // transport the answer is the answer — not the envelope carrying
          // it. Every other transport keeps the parts it needs.
          return context.source === 'cli' ? unwrapMcpResult(result) : result;
        },
      });
      recordListedSchema(definition, {
        bytes: jsonSchemaBytes(tool.inputSchema) + jsonSchemaBytes(tool.outputSchema),
        fields: input.fields,
      });
      return definition;
    },
    onSkipped,
  );
}

function readDiscoveredTools(
  listed: unknown,
  connectionName: string,
): DiscoveredMcpEntry[] {
  if (!isRecord(listed) || !Array.isArray(listed.tools)) {
    throw new Error(`MCP connection "${connectionName}" returned no tools list`);
  }
  const tools: DiscoveredMcpEntry[] = [];
  for (const raw of listed.tools) {
    if (!isRecord(raw) || typeof raw.name !== 'string') continue;
    const annotations = readDiscoveredToolAnnotations(raw.annotations);
    const shown = readDiscoveredShown(raw._meta);
    const hasInvalidOutputSchema =
      raw.outputSchema !== undefined &&
      raw.outputSchema !== null &&
      !isRecord(raw.outputSchema);
    tools.push({
      name: raw.name,
      ...(typeof raw.description === 'string' && { description: raw.description }),
      ...(isRecord(raw.inputSchema) && { inputSchema: raw.inputSchema }),
      ...(isRecord(raw.outputSchema) && { outputSchema: raw.outputSchema }),
      ...(hasInvalidOutputSchema && {
        invalidOutputSchema: 'Output JSON Schema must be an object',
      }),
      ...(annotations && { annotations }),
      ...(shown && { shown }),
    });
  }
  return tools;
}

/** The description the server listed beside its tool; a malformed one never costs the tool. */
function readDiscoveredShown(meta: unknown): ToolShown | undefined {
  return ToolShownSchema.safeParse(listedShown(meta)).data;
}

/** The description when it fits the schemas the same server listed. */
function readableShown(
  shown: ToolShown,
  input: z.ZodType,
  output: z.ZodType,
): ToolShown | undefined {
  return toolShownIssue(shown, { input: [input], output }) === undefined
    ? shown
    : undefined;
}

function filterMcpTools(
  tools: readonly DiscoveredMcpEntry[],
  filter: McpToolFilter | undefined,
): DiscoveredMcpEntry[] {
  const allow = filter?.allow ? new Set(filter.allow) : undefined;
  const block = new Set(filter?.block ?? []);
  return tools.filter(
    (tool) => (allow === undefined || allow.has(tool.name)) && !block.has(tool.name),
  );
}
