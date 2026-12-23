/**
 * Typed tool-path context — the tool-side mirror of `createImplement<TCtx>()`.
 *
 * A handler is already typed (`createImplement<AppContext>()` gives `ctx.user`
 * its real type on every surface). What was untyped is the *wiring*: the
 * `context` a tool transport injects, and a `ToolExtend.resolve` result, were
 * `Record<string, unknown>` — TypeScript could not catch a missing or
 * wrong-typed `user`. → ADR 0017.
 *
 * `createToolkit<AppContext>()` fixes the context shape once and returns the
 * tool-mounting functions with `context` (and `extend.resolve`) checked against
 * it — so the CLI, MCP and peer-free agent (`mountAgentTools`) surfaces are born
 * as type-safe as the handler. It is pure typing sugar: each method forwards
 * verbatim to the underlying function, which still accepts the loose form for
 * callers that do not opt in (ADR 0002 keeps the core context loose by default).
 *
 * Requires only `@modelcontextprotocol/server` as an optional peer (for MCP
 * methods) and stays free of the `ai` peer; callers that need a Vercel AI SDK
 * `ToolSet` use `mountAgent` from `stitchkit/tools/agent`. → ADR 0338.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import type { ZodObject } from 'zod';
import { assertErrorCodeMapping, type ErrorCodeMapping } from '../contract/error-mapping';
import type { ServiceDef } from '../server/types';
import { type AgentMountConfig, type AgentToolSet, mountAgentTools } from './agent-tools';
import type { CliCommandDefinition } from './cli/command';
import { type CliConfig, createCli } from './cli/create-cli';
import {
  createMcpHandler,
  type McpHandlerConfig,
  type McpHttpHandler,
} from './mcp/handler';
import {
  buildMcpServer,
  type McpMountConfig,
  type McpServerBuildConfig,
  mountMcp,
} from './mcp/mount';
import {
  createStdioMcpServer,
  type McpStdioHandle,
  type StdioMcpServerConfig,
} from './mcp/stdio';
import type { ToolExtend } from './mount';
import type { RuntimeToolDefinition } from './runtime-tool-declaration';

/** Re-type a config's static `context` (and `extend`) to the toolkit's `TContext`. */
type WithStaticContext<C, TContext extends Record<string, unknown>> = C extends unknown
  ? Omit<C, 'context' | 'extend'> & {
      context?: TContext;
      extend?: ToolExtend<TContext>;
    }
  : never;

/** Re-type a config's `(auth) => context` factory to the toolkit's `TContext`. */
type WithAuthContext<
  C,
  TAuth,
  TContext extends Record<string, unknown>,
> = C extends unknown
  ? Omit<C, 'context'> & {
      context?: (auth: TAuth) => TContext;
    }
  : never;

/** Shared defaults applied across every surface created through a `Toolkit`. */
export interface ToolkitConfig {
  /** Shared error-code vocabulary or map applied by default to MCP, agent tools, and CLI. */
  errors?: ErrorCodeMapping;
}

/** The context-pinned tool surface returned by `createToolkit`. */
export interface Toolkit<TContext extends Record<string, unknown>> {
  mountMcp(
    server: McpServer,
    services: ServiceDef | ServiceDef[],
    config: WithStaticContext<McpMountConfig, TContext>,
  ): void;
  mountAgentTools(config: WithStaticContext<AgentMountConfig, TContext>): AgentToolSet;
  mountAgentTools(
    services: ServiceDef | ServiceDef[],
    config: WithStaticContext<AgentMountConfig, TContext>,
  ): AgentToolSet;
  buildMcpServer<TAuth>(
    config: WithAuthContext<McpServerBuildConfig<TAuth>, TAuth, TContext>,
    auth: TAuth,
  ): McpServer;
  createMcpHandler<TAuth>(
    config: WithAuthContext<McpHandlerConfig<TAuth>, TAuth, TContext>,
  ): McpHttpHandler;
  createStdioMcpServer<TAuth>(
    config: WithAuthContext<StdioMcpServerConfig<TAuth>, TAuth, TContext>,
  ): Promise<McpStdioHandle>;
  createCli<
    TAuth = unknown,
    TGlobals extends ZodObject = ZodObject,
    TServices extends readonly ServiceDef[] = never,
    TRuntime extends readonly RuntimeToolDefinition[] = never,
    TCommands extends readonly CliCommandDefinition[] = never,
  >(
    config: CliConfig<TAuth, TContext, TGlobals, TServices, TRuntime, TCommands>,
  ): Promise<void>;
}

function isMountConfig<TContext extends Record<string, unknown>>(
  value: ServiceDef | ServiceDef[] | WithStaticContext<AgentMountConfig, TContext>,
): value is WithStaticContext<AgentMountConfig, TContext> {
  return !Array.isArray(value) && 'access' in value;
}

/**
 * Fix the tool-handler context type once. `const tools =
 * createToolkit<AppContext>({ errors })` — then `tools.createCli`,
 * `tools.mountMcp`, … all type-check their injected `context` against
 * `AppContext` and share default tool policies such as `errors`.
 */
export function createToolkit<TContext extends Record<string, unknown>>(
  defaults?: ToolkitConfig,
): Toolkit<TContext> {
  assertErrorCodeMapping('createToolkit', defaults?.errors);
  const defaultErrors = defaults?.errors;
  function forwardMountAgentTools(
    config: WithStaticContext<AgentMountConfig, TContext>,
  ): AgentToolSet;
  function forwardMountAgentTools(
    services: ServiceDef | ServiceDef[],
    config: WithStaticContext<AgentMountConfig, TContext>,
  ): AgentToolSet;
  function forwardMountAgentTools(
    servicesOrConfig:
      | ServiceDef
      | ServiceDef[]
      | WithStaticContext<AgentMountConfig, TContext>,
    config?: WithStaticContext<AgentMountConfig, TContext>,
  ): AgentToolSet {
    if (config === undefined) {
      if (!isMountConfig(servicesOrConfig)) {
        throw new TypeError('mountAgentTools requires an AgentMountConfig');
      }
      return mountAgentTools(
        defaultErrors !== undefined && servicesOrConfig.errors === undefined
          ? { ...servicesOrConfig, errors: defaultErrors }
          : servicesOrConfig,
      );
    }
    if (isMountConfig(servicesOrConfig)) {
      throw new TypeError(
        'mountAgentTools received config as the first argument alongside a second argument',
      );
    }
    return mountAgentTools(
      servicesOrConfig,
      defaultErrors !== undefined && config.errors === undefined
        ? { ...config, errors: defaultErrors }
        : config,
    );
  }
  return {
    mountMcp: (server, services, config) =>
      mountMcp(
        server,
        services,
        defaultErrors !== undefined && config.errors === undefined
          ? { ...config, errors: defaultErrors }
          : config,
      ),
    mountAgentTools: forwardMountAgentTools,
    buildMcpServer: (config, auth) =>
      buildMcpServer(
        defaultErrors !== undefined && config.errors === undefined
          ? { ...config, errors: defaultErrors }
          : config,
        auth,
      ),
    createMcpHandler: (config) =>
      createMcpHandler(
        defaultErrors !== undefined && config.errors === undefined
          ? { ...config, errors: defaultErrors }
          : config,
      ),
    createStdioMcpServer: (config) =>
      createStdioMcpServer(
        defaultErrors !== undefined && config.errors === undefined
          ? { ...config, errors: defaultErrors }
          : config,
      ),
    createCli: (config) =>
      createCli(
        defaultErrors !== undefined && config.errors === undefined
          ? { ...config, errors: defaultErrors }
          : config,
      ),
  };
}
