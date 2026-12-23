import type { TransportSource } from '../contract/define';
import { validateDeclaredOutput } from '../contract/normalize';
import type { RuntimeContext } from '../contract/runtime-context';
import { formatZodError } from '../internal/zod-issues';
import type {
  ToolArgumentExtension,
  ToolExecutionOptions,
  ToolOperation,
} from './execute';
import type { ToolCallContext } from './execute-hooks';
import type { ToolResult } from './execute-result';
import { projectToolView } from './internal/tool-view';
import { localVerdict } from './schema/json-schema-origin';

/**
 * The handler and everything that shapes its answer: the lifecycle gate, the
 * declared-output check, the tool view, the transport's presenter. A throw is
 * left to the caller, which owns the hooks that observe it.
 */
export async function invokeToolHandler(
  method: ToolOperation,
  ctx: RuntimeContext,
  input: unknown,
  source: TransportSource,
  {
    lifecycle,
    onOutputStrip,
    finalizeOutput,
    toolSurface,
  }: Pick<
    ToolExecutionOptions,
    'lifecycle' | 'onOutputStrip' | 'finalizeOutput' | 'toolSurface'
  >,
): Promise<ToolResult> {
  if (lifecycle?.beforeHandle) {
    await lifecycle.beforeHandle(ctx, method);
  }

  let data: unknown = await method.handler(ctx);
  if (method.stream !== undefined) return { ok: true, data };

  if (lifecycle?.afterHandle) {
    const transformed = await lifecycle.afterHandle(ctx, data, method);
    if (transformed !== undefined) data = transformed;
  }

  // Match the HTTP path: the contract decides whether an output exists.
  // A mismatch is a server fault — never argument VALIDATION_ERROR.
  const checked = validateDeclaredOutput(method.outputSchema, data, onOutputStrip);
  if (checked.ok) {
    data = checked.data;
  } else {
    const verdict =
      checked.error && method.outputSchema
        ? localVerdict(method.outputSchema, checked.error)
        : undefined;
    if (verdict !== null) {
      const message =
        verdict && verdict !== checked.error
          ? `Handler output does not match the contract: ${formatZodError(verdict)}`
          : checked.message;
      return {
        ok: false,
        code: 'INTERNAL_SERVER_ERROR',
        details: { message },
      };
    }
  }

  // The tool-surface answer is derived from the validated full one, and only
  // where an output exists: a guard pass that runs no handler has nothing to
  // project. → ADR 0196.
  if (toolSurface && method.toolView && method.outputSchema) {
    const viewed = projectToolView({
      view: method.toolView,
      fullSchema: method.outputSchema,
      full: data,
      call: { input, source },
      operation: `${method.serviceName}.${method.key}`,
      onStripped: onOutputStrip,
    });
    if (!viewed.ok) {
      return {
        ok: false,
        code: 'INTERNAL_SERVER_ERROR',
        details: { message: viewed.message },
      };
    }
    data = viewed.data;
  }

  // Transport-specific presentation still belongs to the canonical attempt:
  // presenter throws and invalid results must reach onToolError/afterToolCall
  // before the executor records success.
  if (finalizeOutput) data = await finalizeOutput(data);

  // A void handler reports `{ status: 'ok' }` — but only when the contract
  // declares no `output`. With an `outputSchema`, a validated `null` is the
  // contract's chosen result and must not be replaced.
  const output =
    (data === undefined || data === null) && !method.outputSchema
      ? { status: 'ok' }
      : data;
  return { ok: true, data: output };
}

/**
 * Parse the extension's own arguments and resolve them into call context.
 * The extension keys leave the arguments; transport-owned identity stays.
 */
export async function resolveToolExtension(
  extension: ToolArgumentExtension,
  keys: ReadonlySet<string>,
  rawArgs: Record<string, unknown>,
  context: ToolCallContext,
): Promise<
  | { args: Record<string, unknown>; context: ToolCallContext }
  | { invalid: string }
  | { thrown: unknown }
> {
  const extensionArgs = Object.fromEntries(
    Object.entries(rawArgs).filter(([key]) => keys.has(key)),
  );
  let parsed: ReturnType<typeof extension.schema.safeParse>;
  try {
    parsed = extension.schema.safeParse(extensionArgs);
  } catch (err) {
    return { thrown: err };
  }
  if (!parsed.success) return { invalid: formatZodError(parsed.error) };
  try {
    const resolved = await extension.resolve({ ...rawArgs, ...parsed.data });
    return {
      context: {
        ...context,
        ...resolved,
        // Transport-owned call identity always wins over a model-resolved
        // extension, just like source/params/input below. `toolCallId` is in
        // that set: an extension that resolved a key of that name would hand
        // every hook the wrong call to correlate — the exact defect the field
        // exists to close, reintroduced at the one seam that added it.
        source: context.source,
        ...(context.mcp !== undefined && { mcp: context.mcp }),
        ...(context.toolCallId !== undefined && { toolCallId: context.toolCallId }),
      },
      args: Object.fromEntries(Object.entries(rawArgs).filter(([key]) => !keys.has(key))),
    };
  } catch (err) {
    return { thrown: err };
  }
}
