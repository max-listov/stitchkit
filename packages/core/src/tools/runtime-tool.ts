import type { ZodObject, ZodType, z } from 'zod';
import type { AgentToolModelOutput } from '../agent-parts/model';
import type { HttpMethod } from '../contract/define';
import {
  type OperationEffect,
  OperationEffectSchema,
} from '../contract/operation-effect';
import { assertOperationReadConsistency } from '../contract/operation-read';
import type { EndpointMcpPolicy } from '../contract/tool-options';
import { assertToolShown } from '../contract/tool-shown';
import { isRecord } from '../internal/typed';
import type { OperationIdentity } from '../server/types';
import type { ToolOperation } from './execute';
import { assertNoLegacyTransports } from './internal/expose';
import { listedSchemaOf } from './internal/listed-schema';
import type { ProjectedRuntimeTool } from './internal/surface-projector';
import type { MountableTool } from './mount';
import type {
  DeferredAgentRuntimeToolDefinition,
  RuntimeToolDefinition,
  RuntimeToolDefinitionWithOutput,
  RuntimeToolDefinitionWithoutOutput,
  RuntimeToolFactoryHandlerContext,
  RuntimeToolHandlerContext,
  RuntimeToolIdentity,
} from './runtime-tool-declaration';
import type { RuntimeMcpToolPresenters } from './runtime-tool-mcp';

export type {
  RuntimeMcpInput,
  RuntimeToolDefinition,
  RuntimeToolDefinitionBase,
  RuntimeToolDefinitionWithOutput,
  RuntimeToolDefinitionWithoutOutput,
  RuntimeToolFactoryHandlerContext,
  RuntimeToolHandlerContext,
  RuntimeToolIdentity,
  RuntimeToolOutput,
} from './runtime-tool-declaration';
export type { RuntimeMcpPresentation } from './runtime-tool-mcp';

export interface RuntimeToolPresenters<TOutput>
  extends RuntimeMcpToolPresenters<TOutput> {
  agent?(output: TOutput): AgentToolModelOutput | PromiseLike<AgentToolModelOutput>;
}

export interface RuntimeToolFactoryConfig<TContext extends ZodObject> {
  serviceName: string;
  scope?: string;
  context: TContext;
  meta?: Record<string, unknown>;
}

export interface RuntimeToolFactoryIdentityFields {
  action: string;
  method: HttpMethod;
  /** Closed side-effect classification (`'read'` or `'write'`) for gates and read-only hints. */
  effect?: OperationEffect;
  meta?: Record<string, unknown>;
}

export type RuntimeToolFactoryDefinitionWithOutput<
  TContext extends ZodObject,
  TInput extends ZodObject,
  TOutput extends ZodType,
  TMcp extends EndpointMcpPolicy | undefined = undefined,
> = Omit<
  RuntimeToolDefinitionWithOutput<
    TInput,
    TOutput,
    TMcp,
    RuntimeToolPresenters<z.output<TOutput>>
  >,
  'handler' | 'identity'
> &
  RuntimeToolFactoryIdentityFields & {
    handler: (
      context: RuntimeToolFactoryHandlerContext<TContext, TInput, TMcp>,
    ) => z.output<TOutput> | Promise<z.output<TOutput>>;
  };

export type RuntimeToolFactoryDefinitionWithoutOutput<
  TContext extends ZodObject,
  TInput extends ZodObject,
  TMcp extends EndpointMcpPolicy | undefined = undefined,
> = Omit<RuntimeToolDefinitionWithoutOutput<TInput, TMcp>, 'handler' | 'identity'> &
  RuntimeToolFactoryIdentityFields & {
    handler: (
      context: RuntimeToolFactoryHandlerContext<TContext, TInput, TMcp>,
    ) => void | Promise<void>;
  };

export interface RuntimeToolFactory<TContext extends ZodObject> {
  define<
    TInput extends ZodObject,
    TOutput extends ZodType,
    const TMcp extends EndpointMcpPolicy | undefined = undefined,
  >(
    definition: RuntimeToolFactoryDefinitionWithOutput<TContext, TInput, TOutput, TMcp>,
  ): RuntimeToolDefinitionWithOutput<
    TInput,
    TOutput,
    TMcp,
    RuntimeToolPresenters<z.output<TOutput>>
  >;
  define<
    TInput extends ZodObject,
    const TMcp extends EndpointMcpPolicy | undefined = undefined,
  >(
    definition: RuntimeToolFactoryDefinitionWithoutOutput<TContext, TInput, TMcp>,
  ): RuntimeToolDefinitionWithoutOutput<TInput, TMcp>;
}

function assertRuntimeToolEffect(name: string, effect: unknown): void {
  if (effect === undefined) return;
  if (!OperationEffectSchema.safeParse(effect).success) {
    throw new Error(
      `Runtime tool "${name}" has invalid effect "${String(effect)}" — expected "read" or "write"`,
    );
  }
}

/**
 * Typed construction of a runtime tool with the MCP and Agent presenters of this
 * entrypoint; execution remains owned by the transport mounts.
 */
export function defineRuntimeTool<
  TInput extends ZodObject,
  TOutput extends ZodType,
  const TMcp extends EndpointMcpPolicy | undefined = undefined,
>(
  definition: RuntimeToolDefinitionWithOutput<
    TInput,
    TOutput,
    TMcp,
    RuntimeToolPresenters<z.output<TOutput>>
  >,
): RuntimeToolDefinitionWithOutput<
  TInput,
  TOutput,
  TMcp,
  RuntimeToolPresenters<z.output<TOutput>>
>;
export function defineRuntimeTool<
  TInput extends ZodObject,
  const TMcp extends EndpointMcpPolicy | undefined = undefined,
>(
  definition: RuntimeToolDefinitionWithoutOutput<TInput, TMcp>,
): RuntimeToolDefinitionWithoutOutput<TInput, TMcp>;
export function defineRuntimeTool(
  definition: RuntimeToolDefinition,
): RuntimeToolDefinition {
  checkedRuntimeTool(definition);
  assertToolShown(`Runtime tool "${definition.name}"`, definition.shown, {
    input: [definition.input],
    output: definition.output,
  });
  return definition;
}

/**
 * Every rule of a definition that needs none of its schemas. A tool that a server listed builds them
 * when they are read, and looks at its own `shown` then.
 */
export function checkedRuntimeTool(
  definition: RuntimeToolDefinition,
): RuntimeToolDefinition {
  assertNoLegacyTransports(definition, `Runtime tool "${definition.name}"`);
  assertRuntimeToolEffect(definition.name, definition.identity.effect);
  assertOperationReadConsistency(
    `Runtime tool "${definition.name}"`,
    definition.identity.effect,
    definition.annotations,
    'annotations',
  );
  if (definition.expose?.length === 0) {
    throw new Error(
      `Runtime tool "${definition.name}" must expose at least one transport`,
    );
  }
  return definition;
}

/**
 * Bind shared runtime-tool identity and validate application context once per
 * call while keeping execution in the canonical tool runner.
 */
export function createRuntimeToolFactory<TContext extends ZodObject>(
  config: RuntimeToolFactoryConfig<TContext>,
): RuntimeToolFactory<TContext> {
  function parseContext<
    TInput extends ZodObject,
    TMcp extends EndpointMcpPolicy | undefined = undefined,
  >(
    context: RuntimeToolHandlerContext<TInput, TMcp>,
  ): RuntimeToolFactoryHandlerContext<TContext, TInput, TMcp> {
    const parsed = config.context.parse(context);
    return {
      ...context,
      ...parsed,
      params: undefined,
      input: context.input,
      ...(context.mcp !== undefined && { mcp: context.mcp }),
    };
  }

  function define<TInput extends ZodObject, TOutput extends ZodType>(
    definition: RuntimeToolFactoryDefinitionWithOutput<TContext, TInput, TOutput>,
  ): RuntimeToolDefinitionWithOutput<
    TInput,
    TOutput,
    undefined,
    RuntimeToolPresenters<z.output<TOutput>>
  >;
  function define<TInput extends ZodObject>(
    definition: RuntimeToolFactoryDefinitionWithoutOutput<TContext, TInput>,
  ): RuntimeToolDefinitionWithoutOutput<TInput>;
  function define(
    definition:
      | RuntimeToolFactoryDefinitionWithOutput<TContext, ZodObject, ZodType>
      | RuntimeToolFactoryDefinitionWithoutOutput<TContext, ZodObject>,
  ): RuntimeToolDefinition {
    const buildIdentity = ({
      action,
      method,
      effect,
      meta,
    }: RuntimeToolFactoryIdentityFields): RuntimeToolIdentity => ({
      serviceName: config.serviceName,
      action,
      method,
      ...(effect !== undefined && { effect }),
      ...(config.scope !== undefined && { scope: config.scope }),
      ...((meta ?? config.meta) !== undefined && { meta: meta ?? config.meta }),
    });

    if (definition.output !== undefined) {
      const { action, method, effect, meta, handler, ...tool } = definition;
      return defineRuntimeTool({
        ...tool,
        identity: buildIdentity({ action, method, effect, meta }),
        handler: (context) => handler(parseContext(context)),
      });
    }

    const { action, method, effect, meta, handler, ...tool } = definition;
    return defineRuntimeTool({
      ...tool,
      identity: buildIdentity({ action, method, effect, meta }),
      handler: (context) => handler(parseContext(context)),
    });
  }

  return { define };
}

type AgentPresenter = (
  output: unknown,
) => AgentToolModelOutput | PromiseLike<AgentToolModelOutput>;

/**
 * A presenter was typed against its own tool's output when the tool was declared
 * (`defineRuntimeTool`, or validated by `executableAgentRuntimeTools`); the
 * canonical runner parses the output before calling it. This predicate restores
 * that type for the registration, which holds every tool's presenters as `unknown`.
 */
function isAgentPresenter(value: unknown): value is AgentPresenter {
  return typeof value === 'function';
}

/** The Agent presenter a registered tool declares, if any. */
export function agentPresenterOf(
  definition: RuntimeToolDefinition,
): AgentPresenter | undefined {
  const { present } = definition;
  return isRecord(present) && isAgentPresenter(present.agent) ? present.agent : undefined;
}

function runtimeToolIdentity(
  definition: RuntimeToolDefinition,
): Omit<OperationIdentity, 'shown'> {
  assertRuntimeToolEffect(definition.name, definition.identity.effect);
  assertOperationReadConsistency(
    `Runtime tool "${definition.name}"`,
    definition.identity.effect,
    definition.annotations,
    'annotations',
  );
  return {
    method: definition.identity.method,
    desc: definition.description,
    serviceName: definition.identity.serviceName,
    key: definition.identity.action,
    toolName: definition.name,
    scope: definition.identity.scope,
    effect: definition.identity.effect,
    meta: definition.identity.meta,
    annotations: definition.annotations,
    ui: definition.ui,
    mcp: definition.mcp,
  };
}

/** Build and validate the executable operation for one runtime tool before schema projection. */
export function runtimeToolOperation(definition: RuntimeToolDefinition): ToolOperation {
  return {
    ...runtimeToolIdentity(definition),
    // Read when they are needed: a tool that a server listed builds them then.
    get shown() {
      return definition.shown;
    },
    get inputSchema() {
      return definition.input;
    },
    get outputSchema() {
      return definition.output;
    },
    handler: definition.handler,
  };
}

/** Add execution to one projected runtime tool; its advertised document is the projection's. */
export function runtimeToolMountable(
  projected: ProjectedRuntimeTool<RuntimeToolDefinition>,
): MountableTool {
  const definition = projected.source;
  return {
    method: runtimeToolOperation(definition),
    name: projected.name,
    get argumentSchema() {
      return definition.input;
    },
    get presentationSchema() {
      return projected.presentationSchema;
    },
    fields: listedSchemaOf(definition)?.fields,
    shouldExtend: false,
  };
}

/**
 * Agent-only public declarations use a peer-free structural tool definition.
 * Construction validates executable functions before this boundary restores
 * the richer internal definition consumed by the canonical mount. A named cast
 * boundary (ADR 0003): the checks above are what make the cast true.
 */
export function executableAgentRuntimeTools(
  tools: readonly DeferredAgentRuntimeToolDefinition[],
): readonly RuntimeToolDefinition[] {
  for (const tool of tools) {
    if (typeof tool.handler !== 'function') {
      throw new TypeError(`Runtime tool "${tool.name}" must provide a handler`);
    }
    const presenter = isRecord(tool.present) ? tool.present.agent : undefined;
    if (presenter !== undefined && typeof presenter !== 'function') {
      throw new TypeError(
        `Runtime tool "${tool.name}" Agent presenter must be a function`,
      );
    }
    if (presenter !== undefined && tool.output === undefined) {
      throw new TypeError(
        `Runtime tool "${tool.name}" Agent presenter requires an output schema`,
      );
    }
  }
  // biome-ignore lint/plugin/no-type-assertions: the checks above are what make it true.
  return tools as readonly RuntimeToolDefinition[];
}
