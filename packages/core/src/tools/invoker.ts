import type { ToolTransport, TransportSource } from '../contract/define';
import { assertErrorCodeMapping, type ErrorCodeMapping } from '../contract/error-mapping';
import { AppError } from '../contract/errors';
import { isRecord } from '../internal/typed';
import type { ServiceDef } from '../server/types';
import { resolveToolAccess, type ToolAccess } from './access';
import type { ToolCallContext, ToolCallHooks } from './execute-hooks';
import {
  applyToolErrorMapping,
  type ToolResult,
  toolErrorFromResult,
  toolResultFromError,
} from './execute-result';
import {
  collectTools,
  createToolRunner,
  type MountableTool,
  type ToolExtend,
} from './mount';
import { assertUniqueToolName } from './names';

/** Configuration for a compiled in-process contract-tool dispatcher. */
export interface ToolInvokerConfig {
  /** Existing exposure policy to honour. Required: there is no bypass-all mode. */
  transport: ToolTransport;
  /**
   * Required access policy applied to every call through this invoker: pass
   * `{ gate }` with `beforeHandle`, `{ open }`, or `{ inspect: true }` for
   * read-only surface inspection that refuses every execution.
   */
  access: ToolAccess;
  extend?: ToolExtend;
  /** Compiles the same presentation surface as the chosen mount. */
  flattenUnionInput?: boolean;
  /** Compiles the same reference-free input documents as the chosen mount. */
  inputRecursionDepth?: number;
  /** The most levels the provider accepts in one input document; deeper nodes open. Absent: no limit. */
  inputNestingDepth?: number;
  /** Coerce JSON-stringified arrays/objects in tool arguments. Default: true. */
  coerceJsonArgs?: boolean;
  /**
   * Answer as the tool surface — each endpoint's `toolView` defaults and
   * projected answer, exactly as the MCP, agent and CLI mounts do. Default
   * `false`: the invoker's caller is code and gets the full answer, as HTTP
   * does. Set it when the invoker backs a transport a model reads, because the
   * schemas `collectTools` and `buildToolManifest` advertise are the tool
   * surface's. → ADR 0196.
   */
  toolSurface?: boolean;
  /** Shared error-code vocabulary or map applied to every failure from this invoker. */
  errors?: ErrorCodeMapping;
}

/** Runtime state for one in-process invocation; never retained by the registry. */
export interface ToolInvocationOptions {
  /** Actual call source written to handler context and audit. Default: `internal`. */
  source?: TransportSource;
  context?: Omit<ToolCallContext, 'source'>;
  hooks?: ToolCallHooks;
  /** Report output keys removed by contract validation. */
  onOutputStrip?: (toolName: string, paths: string[]) => void;
}

/** A name-indexed dispatcher compiled once and executed by the shared tool runner. */
export interface ToolInvoker {
  readonly names: readonly string[];
  invoke(
    name: string,
    args: Record<string, unknown>,
    options?: ToolInvocationOptions,
  ): Promise<ToolResult>;
  invokeOrThrow(
    name: string,
    args: Record<string, unknown>,
    options?: ToolInvocationOptions,
  ): Promise<unknown>;
}

/**
 * Compile contract tools into an in-process invoker without mounting an SDK.
 * Every call still runs the canonical validation/lifecycle/hooks/output runner.
 *
 * Construction collects every exposed operation from `services`, projects its
 * input schemas, and validates tool names up front — on large surfaces
 * (~100–150 tools) rebuilding the invoker per RPC spends substantial CPU on
 * every call. Create the invoker once per service composition rather than
 * inside a request handler.
 *
 * When exposed services vary by principal role or permission shape, cache
 * compiled invokers in a `Map<shapeKey, ToolInvoker>` keyed by that permission
 * shape and pass the live caller identity per invocation in `options.context`,
 * while enforcing authorization through the invoker's `access: { gate }`
 * policy. The returned invoker is immutable and retains no per-call state.
 */
export function createToolInvoker(
  services: ServiceDef | readonly ServiceDef[],
  config: ToolInvokerConfig,
): ToolInvoker {
  const lifecycle = resolveToolAccess('createToolInvoker', config);
  assertErrorCodeMapping('createToolInvoker', config.errors);
  const serviceList = Array.isArray(services) ? services : [services];
  const tools = new Map<string, MountableTool>();

  for (const service of serviceList) {
    for (const tool of collectTools(service, config.transport, {
      extend: config.extend,
      flattenUnionInput: config.flattenUnionInput,
      inputRecursionDepth: config.inputRecursionDepth,
      inputNestingDepth: config.inputNestingDepth,
    })) {
      assertUniqueToolName(tool.name, tools.has(tool.name), 'in-process tool name');
      tools.set(tool.name, tool);
    }
  }

  const names = Object.freeze([...tools.keys()].sort());
  const operation = (name: string): MountableTool => {
    const tool = tools.get(name);
    if (tool) return tool;
    const unknown = new AppError('UNKNOWN_OPERATION', {
      message: `Unknown tool: ${name}`,
      status: 404,
      details: {
        operation: name,
        available: names,
      },
    });
    throw config.errors
      ? toolErrorFromResult(
          applyToolErrorMapping(toolResultFromError(unknown), config.errors),
        )
      : unknown;
  };

  const run = (
    name: string,
    args: Record<string, unknown>,
    options: ToolInvocationOptions = {},
  ): Promise<ToolResult> => {
    if (isRecord(options) && Object.hasOwn(options, 'lifecycle')) {
      throw new TypeError(
        'createToolInvoker: per-call "lifecycle" was removed — pass "access" in createToolInvoker config',
      );
    }
    const runTool = createToolRunner({
      source: options.source ?? 'internal',
      context: options.context,
      hooks: options.hooks,
      lifecycle,
      extend: config.extend,
      coerceJsonArgs: config.coerceJsonArgs,
      onOutputStrip: options.onOutputStrip,
      toolSurface: config.toolSurface ?? false,
      errors: config.errors,
    });
    return runTool(operation(name), args);
  };

  return Object.freeze({
    names,
    invoke(
      name: string,
      args: Record<string, unknown>,
      options?: ToolInvocationOptions,
    ): Promise<ToolResult> {
      return run(name, args, options);
    },
    async invokeOrThrow(
      name: string,
      args: Record<string, unknown>,
      options?: ToolInvocationOptions,
    ): Promise<unknown> {
      const result = await run(name, args, options);
      if (!result.ok) throw toolErrorFromResult(result);
      return result.data;
    },
  });
}
