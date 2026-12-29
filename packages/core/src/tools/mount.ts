/**
 * Shared mounting machinery for MCP and agent tools. `mountMcp` and `mountAgent`
 * differ only in their transport SDK — the method walk, the schema merge, the
 * extend handling and the call execution are identical and live here.
 */
import { z } from 'zod';
import type { Transport, TransportSource } from '../contract/define';
import { assertErrorCodeMapping, type ErrorCodeMapping } from '../contract/error-mapping';
import { isRetryableStatus } from '../contract/errors';
import type { ServiceDef } from '../server/types';
import {
  executeToolMethod,
  type ToolArgumentExtension,
  type ToolExecutionOptions,
  type ToolOperation,
} from './execute';
import type { ErrorHintFn, ToolCallHooks, ToolLifecycle } from './execute-hooks';
import { type ToolResult, toolErrorFromResult } from './execute-result';
import {
  assertToolExtensionCompatible,
  type ProjectedContractTool,
  type ProjectedContractToolEntry,
  projectToolSurface,
  type SurfaceToolExtension,
} from './internal/surface-projector';
import type { ToolPresentationSchema } from './schema/flatten';
import { mergeSchemas, rebuildObject } from './schema/schema';

/**
 * Extra arguments folded into a mounted tool's schema — the host supplies them,
 * `resolve` turns them into handler context. Shared by `mountMcp` / `mountAgent`.
 *
 * `TContext` is the typed handler context the extension contributes — left as
 * `Record<string, unknown>` for the untyped mounts, pinned by `createToolkit`
 * so `resolve` is checked against the app's context shape.
 */
export type ToolExtend<
  TContext extends Record<string, unknown> = Record<string, unknown>,
> = SurfaceToolExtension<TContext>;

/** One contract or framework-native operation resolved for mounting as a tool. */
export interface MountableTool {
  /** The executable operation identity and schemas behind the tool. */
  method: ToolOperation;
  /** Tool name — the endpoint's `tool.name`, else derived from service + method. */
  name: string;
  /** Executable source schema used only by the CLI argument adapter. */
  argumentSchema: z.ZodType;
  /** Immutable model-facing JSON Schema; never used to execute validation effects. */
  presentationSchema: ToolPresentationSchema;
  /** The names of its arguments, when they are known without either schema. */
  fields?: readonly string[] | undefined;
  /** Whether `ToolExtend` applies to this method. */
  shouldExtend: boolean;
}

/**
 * Fold a `ToolExtend`'s extra fields into a tool's base schema.
 *
 * The extend fields join the executable CLI argument shape. MCP and agent
 * presentation is compiled separately; the shared runner parses extension keys
 * once and strips them before the contract parse. → ADR 0050.
 */
function applyExtend(base: z.ZodType, extra: Record<string, z.ZodType>): z.ZodType {
  if (base instanceof z.ZodObject) {
    assertToolExtensionCompatible(base, extra);
    return rebuildObject(base, { ...extra, ...base.shape });
  }
  // A non-object base (a union / discriminated union) — intersect rather than
  // spread, so the extend fields are still required alongside it.
  return z.intersection(z.object(extra), base);
}

export interface CollectToolsConfig {
  extend?: ToolExtend;
  /** Flatten discriminated union inputs into a single object for MCP. Default: false. */
  flattenUnionInput?: boolean;
  /**
   * Advertise inputs with no `$ref`: references written out in place, each
   * recursive definition unrolled this many levels. Absent: references stay.
   */
  inputRecursionDepth?: number;
  /** The most levels the provider accepts in one input document; deeper nodes open. Absent: no limit. */
  inputNestingDepth?: number;
  /**
   * Throw on a tool name no provider will accept. Default: true — every mount
   * wants it. The read-only listers pass `false`: `listToolNames` is the
   * documented way to *find* an offending name before an upgrade, so it must
   * report one rather than die on it. → ADR 0035.
   */
  assertNames?: boolean;
}

/** Build execution-only argument parsing for one projected contract entry before schema validation. */
export function contractToolArgumentSchema(
  entry: ProjectedContractToolEntry,
  extend?: ToolExtend,
): z.ZodType {
  const baseArgumentSchema = mergeSchemas(
    entry.source.paramsSchema,
    entry.source.inputSchema,
  );
  return entry.shouldExtend && extend
    ? applyExtend(baseArgumentSchema, extend.schema)
    : baseArgumentSchema;
}

/** Add execution-only argument parsing to one canonical contract projection. */
export function contractToolMountable(
  projected: ProjectedContractTool,
  extend?: ToolExtend,
): MountableTool {
  return {
    method: projected.source,
    name: projected.name,
    argumentSchema: contractToolArgumentSchema(projected, extend),
    presentationSchema: projected.presentationSchema,
    shouldExtend: projected.shouldExtend,
  };
}

/**
 * Walk a service's methods and resolve each one exposed on `transport` to a
 * tool name and schema — the shared front half of `mountMcp` / `mountAgent`.
 */
export function collectTools(
  service: ServiceDef,
  transport: Transport,
  config: CollectToolsConfig = {},
): MountableTool[] {
  const {
    extend,
    flattenUnionInput = false,
    inputRecursionDepth,
    inputNestingDepth,
    assertNames = true,
  } = config;
  const tools: MountableTool[] = [];
  for (const projected of projectToolSurface(
    { services: [service] },
    transport === 'HTTP' ? 'AGENT' : transport,
    {
      extend,
      flattenUnionInput,
      inputRecursionDepth,
      inputNestingDepth,
      assertNames,
      assertUniqueNames: false,
    },
  )) {
    if (projected.kind !== 'contract') continue;
    tools.push(contractToolMountable(projected, extend));
  }
  return tools;
}

/** Per-mount config a tool runner closes over. */
export interface ToolRunnerConfig {
  /** Transport tag put on every call's context. */
  source: TransportSource;
  /** Extend applied at mount — its arguments are resolved then stripped. */
  extend?: ToolExtend;
  /** Static context merged into every handler. */
  context?: Record<string, unknown>;
  /** Tool-call observability hooks. */
  hooks?: ToolCallHooks;
  /** Normalized access lifecycle produced by `resolveToolAccess` — runs for every tool call. */
  lifecycle: ToolLifecycle;
  /** Coerce JSON-stringified arrays/objects in tool arguments. Default: true. */
  coerceJsonArgs?: boolean;
  /**
   * Report handler-output keys the contract schema removed — the tool-side twin of
   * `createServer`'s `warnOnOutputStrip`. Off unless a reporter is passed; the key
   * diff only runs when one is. → ADR 0037.
   */
  onOutputStrip?: (toolName: string, paths: string[]) => void;
  /**
   * Answer as the tool surface: apply each endpoint's `toolView` — its input
   * defaults and its projected, separately validated answer. The MCP, agent and
   * CLI mounts set it; the in-process invoker does not, because the code calling
   * it is not a model and gets the full answer, as HTTP does. → ADR 0196.
   */
  toolSurface?: boolean;
  /** Shared error-code vocabulary or map applied to every failure produced by this runner. */
  errors?: ErrorCodeMapping;
}

/**
 * Build the call executor for a mount — resolve the extend context, strip the
 * extend arguments, execute. The shared back half of `mountMcp` / `mountAgent`.
 */
export function createToolRunner(
  config: ToolRunnerConfig,
): (
  tool: MountableTool,
  rawArgs: Record<string, unknown>,
  context?: Record<string, unknown>,
  call?: Pick<ToolExecutionOptions, 'finalizeOutput'>,
) => Promise<ToolResult> {
  assertErrorCodeMapping('createToolRunner', config.errors);
  const extension: ToolArgumentExtension | undefined = config.extend
    ? {
        schema: z.object(config.extend.schema),
        resolve: config.extend.resolve,
      }
    : undefined;
  return async function runOneToolCall(
    tool: MountableTool,
    rawArgs: Record<string, unknown>,
    context?: Record<string, unknown>,
    call?: Pick<ToolExecutionOptions, 'finalizeOutput'>,
  ): Promise<ToolResult> {
    return executeToolMethod(
      tool.method,
      {
        toolName: tool.name,
        rawArgs,
        context: { ...config.context, ...context, source: config.source },
      },
      {
        hooks: config.hooks,
        lifecycle: config.lifecycle,
        coerceJson: config.coerceJsonArgs ?? true,
        onOutputStrip: config.onOutputStrip
          ? (paths) => config.onOutputStrip?.(tool.name, paths)
          : undefined,
        extension: tool.shouldExtend ? extension : undefined,
        toolSurface: config.toolSurface ?? false,
        finalizeOutput: call?.finalizeOutput,
        errors: config.errors,
      },
    );
  };
}

/**
 * Shape a failed `ToolResult` into the `{ error, retryable, details?, _hint? }` object
 * both transports return on error. When a global `errorHint` is provided, it
 * is appended after the per-error `AppError.hint` (if any).
 */
export function formatToolError(
  result: Extract<ToolResult, { ok: false }>,
  toolName?: string,
  errorHint?: ErrorHintFn,
): Record<string, unknown> {
  // The one bit that decides the model's next move — wait and retry, fix the
  // input, or stop. Until now it read that off the CODE NAME, which is guessing
  // by spelling: a consumer's circuit breaker counted four identical
  // unrecoverable refusals before cutting the loop, and every one of those
  // turns was paid for. Declared on the error wins; otherwise the status class
  // answers, and the status here is the normalized one, so an application code
  // declaring `status: 429` is retryable exactly like the framework's own.
  const err: Record<string, unknown> = {
    error: result.code,
    retryable: result.retryable ?? isRetryableStatus(toolErrorFromResult(result).status),
  };
  if (result.details) err.details = result.details;

  const hints: string[] = [];
  if (result.hint) hints.push(result.hint);
  if (errorHint && toolName) {
    const global = errorHint(toolName, result.code);
    if (global) hints.push(global);
  }
  if (hints.length > 0) err._hint = hints.join(' ');

  return err;
}
