import type { ZodType, z } from 'zod';
import type { AgentToolInputPrompt } from '../agent-parts/input';
import type {
  AgentCacheControl,
  AgentModelProviderOptions,
  AgentToolModelOutput,
} from '../agent-parts/model';
import { omitUndefinedProperties } from '../internal/json-stringify';
import { isAsyncIterable } from '../internal/typed';
import { toJsonSchema } from '../json-schema/json-schema';
import type {
  AgentTool,
  AgentToolCall,
  AgentToolInputAvailableOptions,
  AgentToolParseResult,
  AgentToolToModelOutputOptions,
} from './agent-tools';
import { flattenToolJsonSchema, type ToolPresentationSchema } from './schema/flatten';

/** Declarative configuration for defining a standalone peer-free `AgentTool` from Zod schemas. */
export interface DefineAgentToolConfig<
  TInput extends ZodType,
  TOutput = unknown,
  TOutputInput = TOutput,
> {
  readonly description?: string;
  readonly input: TInput;
  readonly output?: ZodType<TOutput, TOutputInput> | undefined;
  readonly strict?: boolean;
  readonly cacheControl?: AgentCacheControl;
  readonly providerOptions?: AgentModelProviderOptions;
  readonly flattenUnionInput?: boolean;
  readonly needsApproval?:
    | boolean
    | ((input: z.output<TInput>, call: AgentToolCall) => boolean | PromiseLike<boolean>);
  /**
   * Request structured user input before executing this tool call in a durable runtime.
   * Return an `AgentToolInputPrompt` to pause in `waiting-input`, or `undefined` to execute now.
   */
  readonly needsInput?: (
    input: z.output<TInput>,
    call: AgentToolCall,
  ) =>
    | AgentToolInputPrompt
    | undefined
    | void
    | PromiseLike<AgentToolInputPrompt | undefined>
    | PromiseLike<void>;
  onInputAvailable?(
    options: AgentToolInputAvailableOptions<z.output<TInput>>,
  ): void | PromiseLike<void>;
  toModelOutput?(
    options: AgentToolToModelOutputOptions<z.output<TInput>, TOutput>,
  ): AgentToolModelOutput | PromiseLike<AgentToolModelOutput>;
  execute?(
    input: z.output<TInput>,
    call: AgentToolCall,
  ):
    | TOutputInput
    | AsyncIterable<TOutputInput>
    | Promise<TOutputInput | AsyncIterable<TOutputInput>>;
}

const SELF_VALIDATED_NON_ITERABLE_EXECUTORS = new WeakSet<
  NonNullable<AgentTool['execute']>
>();

/** Internal helper marking a wrapped executor as already output-validated for non-iterable returns. */
export function markSelfValidatedNonIterableExecutor(
  execute: NonNullable<AgentTool['execute']>,
): void {
  SELF_VALIDATED_NON_ITERABLE_EXECUTORS.add(execute);
}

function validateToolOutput(schema: ZodType, value: unknown): unknown {
  const parsed = schema.safeParse(omitUndefinedProperties(value));
  if (!parsed.success) {
    throw new Error('Tool output failed schema validation', { cause: parsed.error });
  }
  return omitUndefinedProperties(parsed.data);
}

/**
 * Validate a tool's final output once at the step-loop finalization boundary when
 * `tool.outputSchema` is declared and was not already parsed inside `execute`
 * (streaming `AsyncIterable` returns and hand-constructed `AgentTool` literals).
 */
export function finalizeAgentToolOutput(
  tool: AgentTool,
  value: unknown,
  wasAsyncIterable: boolean,
): unknown {
  if (!tool.outputSchema) return value;
  if (
    !wasAsyncIterable &&
    typeof tool.execute === 'function' &&
    SELF_VALIDATED_NON_ITERABLE_EXECUTORS.has(tool.execute)
  ) {
    return value;
  }
  return validateToolOutput(tool.outputSchema, value);
}

function wrapToolExecute<TInput>(
  execute: (input: TInput, call: AgentToolCall) => unknown,
  outputSchema: ZodType<unknown>,
): NonNullable<AgentTool<TInput, unknown>['execute']> {
  return function (this: unknown, input: TInput, call: AgentToolCall) {
    const raw = execute.call(this, input, call);
    if (isAsyncIterable(raw)) {
      return raw;
    }
    if (raw instanceof Promise) {
      return raw.then((resolved) =>
        isAsyncIterable(resolved) ? resolved : validateToolOutput(outputSchema, resolved),
      );
    }
    return validateToolOutput(outputSchema, raw);
  };
}

/** Internal canonical Zod-to-input-JSON-Schema projection shared by `defineAgentTool` and `completeObject`. */
export function zodToAgentInputJsonSchema(schema: ZodType): Record<string, unknown> {
  return toJsonSchema(schema, 'input');
}

/**
 * Define one standalone peer-free `AgentTool` from a Zod input schema without importing
 * any external SDK (`ai`). → ADR 0336.
 */
export function defineAgentTool<TInput extends ZodType, TOutputSchema extends ZodType>(
  config: Omit<
    DefineAgentToolConfig<TInput, z.output<TOutputSchema>, z.input<TOutputSchema>>,
    'output'
  > & {
    readonly output: TOutputSchema;
  },
): AgentTool<z.output<TInput>, z.output<TOutputSchema>>;
export function defineAgentTool<TInput extends ZodType, TResult = unknown>(
  config: Omit<DefineAgentToolConfig<TInput>, 'output' | 'execute' | 'toModelOutput'> & {
    readonly output?: undefined;
    toModelOutput?(
      options: AgentToolToModelOutputOptions<
        z.output<TInput>,
        NoInfer<
          Awaited<TResult> extends infer R
            ? R extends AsyncIterable<infer TChunk>
              ? TChunk
              : R
            : never
        >
      >,
    ): AgentToolModelOutput | PromiseLike<AgentToolModelOutput>;
    execute?(input: z.output<TInput>, call: AgentToolCall): TResult;
  },
): AgentTool<
  z.output<TInput>,
  Awaited<TResult> extends infer R
    ? R extends AsyncIterable<infer TChunk>
      ? TChunk
      : R
    : never
>;
export function defineAgentTool<
  TInput extends ZodType,
  TOutput = unknown,
  TOutputInput = TOutput,
>(
  config: DefineAgentToolConfig<TInput, TOutput, TOutputInput>,
): AgentTool<z.output<TInput>, TOutput>;
export function defineAgentTool<TInput extends ZodType>(
  config: DefineAgentToolConfig<TInput, unknown, unknown>,
): AgentTool<z.output<TInput>, unknown> {
  const rawSchema = zodToAgentInputJsonSchema(config.input);
  const inputSchema: ToolPresentationSchema = config.flattenUnionInput
    ? flattenToolJsonSchema(rawSchema)
    : rawSchema;
  const parseInput = (value: unknown): AgentToolParseResult<z.output<TInput>> => {
    const parsed = config.input.safeParse(value);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : { ok: false, error: parsed.error };
  };
  const execute =
    config.execute !== undefined && config.output !== undefined
      ? wrapToolExecute(config.execute, config.output)
      : config.execute;
  const tool: AgentTool<z.output<TInput>, unknown> = {
    ...(config.description !== undefined && { description: config.description }),
    inputSchema,
    parseInput,
    ...(config.output !== undefined && { outputSchema: config.output }),
    ...(config.strict !== undefined && { strict: config.strict }),
    ...(config.cacheControl !== undefined && { cacheControl: config.cacheControl }),
    ...(config.providerOptions !== undefined && {
      providerOptions: config.providerOptions,
    }),
    ...(config.needsApproval !== undefined && { needsApproval: config.needsApproval }),
    ...(config.needsInput !== undefined && { needsInput: config.needsInput }),
    ...(config.onInputAvailable !== undefined && {
      onInputAvailable: config.onInputAvailable,
    }),
    ...(config.toModelOutput !== undefined && { toModelOutput: config.toModelOutput }),
    ...(execute !== undefined && { execute }),
  };
  if (execute !== undefined && config.output !== undefined) {
    SELF_VALIDATED_NON_ITERABLE_EXECUTORS.add(execute);
  }
  return tool;
}
