import {
  type CallToolResult,
  isCallToolResult,
  type McpServer,
  type RegisteredTool,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ErrorCodeMapping } from '../../contract/error-mapping';
import { AppError } from '../../contract/errors';
import type {
  EndpointToolAnnotations,
  EndpointUiMeta,
} from '../../contract/tool-options';
import { MCP_SHOWN_META_KEY } from '../../contract/tool-shown';
import { isRecord } from '../../internal/typed';
import { toJsonSchemaReadonly } from '../../json-schema/json-schema';
import { inspectOnlyError } from '../access';
import type { ToolExecutionOptions } from '../execute';
import type { ToolCallContext, ToolCallHooks, ToolLifecycle } from '../execute-hooks';
import {
  applyToolErrorMapping,
  type ToolResult,
  toolResultFromError,
} from '../execute-result';
import { observed } from '../internal/observe-hook';
import type { MountableTool } from '../mount';
import { publishedToolAnnotations } from '../read-operation';
import { localVerdict } from '../schema/json-schema-origin';
import { presentationMetadata } from '../schema/presentation';
import { stampToolRegistration, stampToolResult } from './catalog';
import type { McpCatalogStamp } from './catalog-stamp';
import type { PreparedMcpTool } from './prepare';
import { type McpRoundRuntime, resolveMcpRound } from './round';
import { transportContext } from './round-context';
import { runInMcpRequestContext } from './trace';

/** What the host is told about a tool — contract endpoints and runtime tools alike. */
export interface McpToolPresentation {
  name: string;
  description: string;
  ui?: EndpointUiMeta;
  /** A runtime tool's own MCP answer, built from its validated output. */
  present?(data: unknown): unknown | Promise<unknown>;
}

/** The runner every registered tool calls through — `createToolRunner`'s. */
export type McpToolRunner = (
  tool: MountableTool,
  rawArgs: Record<string, unknown>,
  context?: Record<string, unknown>,
  options?: Pick<ToolExecutionOptions, 'finalizeOutput'>,
) => Promise<ToolResult>;

export interface McpToolRegistrationConfig {
  runTool: McpToolRunner;
  formatResult: (
    result: ToolResult,
    mode: PreparedMcpTool['outputMode'],
    toolName: string,
  ) => CallToolResult;
  catalog?: McpCatalogStamp;
  multiRoundRuntime?: McpRoundRuntime;
  hooks?: ToolCallHooks;
  lifecycle?: ToolLifecycle;
  context?: Record<string, unknown>;
  errors?: ErrorCodeMapping;
}

/**
 * Wrap a tool's `outputSchema` for the MCP SDK: advertise the canonical JSON
 * Schema (preserving served format names via `toJsonSchema`) while deferring
 * remote-owned format/union verdicts through `localVerdict` so `McpServer`'s
 * `validateToolOutput` never rejects valid remote outputs such as `uri-reference`.
 */
function mcpOutputSchema(schema: z.ZodType): z.ZodType {
  const presented = presentationMetadata(toJsonSchemaReadonly(schema, 'output'));
  return z
    .unknown()
    .superRefine((value, ctx) => {
      const parsed = schema.safeParse(value);
      if (parsed.success) return;
      const refused = localVerdict(schema, parsed.error);
      if (!refused) return;
      for (const issue of refused.issues) {
        const raw: Record<string, unknown> = {};
        ctx.addIssue(Object.assign(raw, issue));
      }
    })
    .meta(presented);
}

/**
 * Register one prepared tool on one MCP server — the only place a tool's
 * listing, `_meta`, catalog stamp, request context and elicitation rounds are
 * assembled. Contract endpoints and runtime tools differ in where their
 * description and hints come from and in whether a presenter shapes the answer;
 * they never differ in protocol. A failure thrown anywhere in the call answers
 * as an `isError` tool result: MCP reserves JSON-RPC errors for the protocol, and
 * a tool's own failure is a result the model can read.
 */
export function registerMcpTool(
  server: McpServer,
  presentation: McpToolPresentation,
  descriptor: PreparedMcpTool,
  config: McpToolRegistrationConfig,
): RegisteredTool {
  const { mountable } = descriptor;
  const toolConfig: {
    description: string;
    inputSchema: z.ZodType;
    outputSchema?: z.ZodType;
    annotations?: EndpointToolAnnotations;
    _meta?: Record<string, unknown>;
  } = {
    description: presentation.description,
    inputSchema: z.looseObject({}).meta(presentationMetadata(descriptor.inputSchema)),
  };
  if (descriptor.outputSchema)
    toolConfig.outputSchema = mcpOutputSchema(descriptor.outputSchema);
  // MCP `ToolAnnotations` — behavioural hints a host reads to group tools
  // (read-only vs destructive), pick permission defaults and show a title.
  // Derived here, where every contract and runtime tool is registered, so a
  // read says it reads whether or not its declaration spelled the hint out.
  const annotations = publishedToolAnnotations(mountable.method);
  if (annotations) toolConfig.annotations = annotations;
  // MCP Apps (SEP-1865): carry `_meta.ui` so a host renders the named `ui://`
  // resource as an interactive widget for this tool's results. The legacy flat
  // `ui/resourceUri` key is set alongside — some hosts still read it (matches
  // the ext-apps `registerAppTool` normalization).
  if (presentation.ui) {
    toolConfig._meta = {
      ui: presentation.ui,
      'ui/resourceUri': presentation.ui.resourceUri,
    };
  }
  // A client that runs this tool as a command tells a person about it in these words.
  const { shown } = mountable.method;
  if (shown) toolConfig._meta = { ...toolConfig._meta, [MCP_SHOWN_META_KEY]: shown };
  const { name } = presentation;
  const format = config.formatResult;

  return server.registerTool(
    name,
    stampToolRegistration(toolConfig, config.catalog),
    async (rawArgs, mcpContext) =>
      stampToolResult(
        await runInMcpRequestContext(mcpContext, name, async () => {
          const inspectErr = inspectOnlyError(config.lifecycle);
          if (inspectErr) {
            return format(
              applyToolErrorMapping(toolResultFromError(inspectErr), config.errors),
              'none',
              name,
            );
          }
          const args = isRecord(rawArgs) ? rawArgs : {};
          const startedAt = Date.now();
          try {
            const round = await resolveMcpRound({
              tool: mountable,
              rawArgs: args,
              context: mcpContext,
              policy: mountable.method.mcp,
              runtime: config.multiRoundRuntime,
              runTool: config.runTool,
              formatFailure: (result) =>
                format(
                  result.ok ? result : applyToolErrorMapping(result, config.errors),
                  'none',
                  name,
                ),
            });
            if (round.kind === 'response') return round.response;
            const { present } = presentation;
            if (!present) {
              const result = await config.runTool(mountable, args, round.context);
              return format(result, descriptor.outputMode, name);
            }
            const result = await config.runTool(mountable, args, round.context, {
              finalizeOutput: async (data) => {
                const presented = await present(data);
                if (!isRecord(presented)) {
                  throw new AppError('INTERNAL_SERVER_ERROR', {
                    message: 'Runtime MCP presenter did not return a result',
                    status: 500,
                  });
                }
                if ('structuredContent' in presented || 'isError' in presented) {
                  throw new AppError('INTERNAL_SERVER_ERROR', {
                    message:
                      'Runtime MCP presenter cannot set framework-owned structuredContent or isError',
                    status: 500,
                  });
                }
                const structured = format(
                  { ok: true, data },
                  descriptor.outputMode,
                  name,
                ).structuredContent;
                const response =
                  structured === undefined
                    ? presented
                    : { ...presented, structuredContent: structured };
                if (!isCallToolResult(response)) {
                  throw new AppError('INTERNAL_SERVER_ERROR', {
                    message: 'Runtime MCP presenter returned an invalid CallToolResult',
                    status: 500,
                  });
                }
                return response;
              },
            });
            if (!result.ok) return format(result, 'none', name);
            if (!isCallToolResult(result.data)) {
              throw new Error('[stitchkit] Runtime MCP presenter invariant failed');
            }
            return result.data;
          } catch (err) {
            // Resolver/protocol preparation throws outside the managed runner.
            // Observe those failures without executing the operation or its gates again.
            const context: ToolCallContext = {
              ...config.context,
              ...transportContext(mcpContext, name),
              source: 'mcp',
            };
            const result = applyToolErrorMapping(toolResultFromError(err), config.errors);
            await observed('onToolError', () =>
              config.hooks?.onToolError?.({
                toolName: name,
                error: err,
                context,
                endpoint: mountable.method,
              }),
            );
            await observed('afterToolCall', () =>
              config.hooks?.afterToolCall?.({
                toolName: name,
                args,
                result,
                durationMs: Date.now() - startedAt,
                error: err,
                context,
                endpoint: mountable.method,
              }),
            );
            return format(result, 'none', name);
          }
        }),
        config.catalog,
      ),
  );
}
