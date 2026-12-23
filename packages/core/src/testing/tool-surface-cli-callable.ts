/**
 * Check 2 (`cliCallable`) for `checkToolSurface`: boots the application's CLI
 * through `createCliSession` + `buildManagedSurface` and refuses any
 * `[unavailable]` command.
 */
import type { ZodObject } from 'zod';
import type { ErrorCodeMapping } from '../contract/error-mapping';
import { compareCodeUnits } from '../internal/canonical-json';
import { isRecord } from '../internal/typed';
import type { ServiceDef, StitchLogger } from '../server/types';
import { resolveOptionalCliToolAccess, type ToolAccess } from '../tools/access';
import type { CliCommandDefinition } from '../tools/cli/command';
import type { CliConfig } from '../tools/cli/config';
import type { ExitCodeMap } from '../tools/cli/format';
import type { CliIo } from '../tools/cli/io';
import { buildManagedSurface } from '../tools/cli/managed-surface';
import type { CliPresentationPolicyConfig } from '../tools/cli/policy';
import { createCliSession } from '../tools/cli/session';
import type { ErrorHintFn, ToolCallHooks } from '../tools/execute-hooks';
import type { RuntimeToolDefinition } from '../tools/runtime-tool-declaration';
import type { ToolSurfaceFinding } from './tool-surface-checks';

/**
 * Structural CLI configuration accepted by `cliCallable`.
 *
 * Uses contravariant `never` callback slots instead of `any` so any strongly
 * typed `CliConfig<TAuth, TContext, TGlobals, ...>` (with typed `globalOptions`,
 * `resolveAuth`, `context`, or service factories) assigns directly without casts.
 */
export interface ToolSurfaceCliConfig extends CliPresentationPolicyConfig {
  readonly name: string;
  readonly version: string;
  readonly commands?: readonly CliCommandDefinition[];
  readonly auth?: unknown;
  readonly resolveAuth?: (globals: never) => unknown;
  readonly globalOptions?: ZodObject;
  readonly context?: (auth: never, globals: never) => unknown;
  readonly signal?: AbortSignal;
  readonly hooks?: ToolCallHooks;
  readonly logger?: StitchLogger;
  readonly coerceJsonArgs?: boolean;
  readonly errorHint?: ErrorHintFn;
  readonly errors?: ErrorCodeMapping;
  readonly exitCodes?: ExitCodeMap;
  readonly services?:
    | readonly ServiceDef[]
    | ((auth: never, globals: never) => readonly ServiceDef[]);
  readonly runtimeTools?:
    | readonly RuntimeToolDefinition[]
    | ((auth: never, globals: never) => readonly RuntimeToolDefinition[]);
  readonly access?: ToolAccess;
  readonly download?: (result: unknown) => Array<{ url: string; name: string }>;
  readonly allowPrivateDownloadHosts?: boolean;
  readonly maxDownloadBytes?: number;
  readonly downloadTimeoutMs?: number;
  readonly argv?: string[];
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly exit?: (code: number) => void;
  readonly stdin?: () => Promise<string | null>;
}

/** Configuration for the `cliCallable` check. */
export interface ToolSurfaceCliCallableConfig {
  /** The application's `createCli` configuration, or a factory returning it. */
  readonly config:
    | ToolSurfaceCliConfig
    | (() => ToolSurfaceCliConfig | Promise<ToolSurfaceCliConfig>);
  /** Optional raw global options parsed through `config.globalOptions`. */
  readonly globals?: Readonly<Record<string, unknown>>;
}

const SILENT_CLI_IO: CliIo = {
  stdout: () => undefined,
  stdoutWhileOpen: () => true,
  stderr: () => undefined,
  exit: () => undefined,
  readStdin: async () => null,
};

function cliFinding(subject: string, message: string): ToolSurfaceFinding {
  return { check: 'cliCallable', subject, message };
}

function toRuntimeCliConfig(
  config: ToolSurfaceCliConfig,
): CliConfig<unknown, Record<string, unknown>, ZodObject> {
  const { resolveAuth, context, services, runtimeTools, access, ...rest } = config;
  const adaptedResolveAuth = resolveAuth
    ? (globals: Record<string, unknown>): unknown =>
        Reflect.apply(resolveAuth, config, [globals])
    : undefined;
  const adaptedContext = context
    ? (auth: unknown, globals: Record<string, unknown>): Record<string, unknown> => {
        const value: unknown = Reflect.apply(context, config, [auth, globals]);
        return isRecord(value) ? value : {};
      }
    : undefined;
  const adaptedServices =
    typeof services === 'function'
      ? (auth: unknown, globals: Record<string, unknown>): readonly ServiceDef[] =>
          Reflect.apply(services, config, [auth, globals])
      : services;
  const adaptedRuntimeTools =
    typeof runtimeTools === 'function'
      ? (
          auth: unknown,
          globals: Record<string, unknown>,
        ): readonly RuntimeToolDefinition[] =>
          Reflect.apply(runtimeTools, config, [auth, globals])
      : runtimeTools;

  if (adaptedServices === undefined && adaptedRuntimeTools === undefined) {
    return {
      ...rest,
      ...(adaptedResolveAuth !== undefined && { resolveAuth: adaptedResolveAuth }),
      ...(adaptedContext !== undefined && { context: adaptedContext }),
      ...(access !== undefined && { access }),
    };
  }
  if (access === undefined) {
    resolveOptionalCliToolAccess('createCliSession', config);
    throw new TypeError(
      'createCliSession: access is required — pass { gate } with the auth hook, { open }, or { inspect: true }',
    );
  }
  return {
    ...rest,
    ...(adaptedResolveAuth !== undefined && { resolveAuth: adaptedResolveAuth }),
    ...(adaptedContext !== undefined && { context: adaptedContext }),
    ...(adaptedServices !== undefined && { services: adaptedServices }),
    ...(adaptedRuntimeTools !== undefined && { runtimeTools: adaptedRuntimeTools }),
    access,
  };
}

/** Check 2: CLI boots cleanly through `createCliSession` + `buildManagedSurface` with zero `[unavailable]` commands. */
export async function runCliCallableCheck(
  config: ToolSurfaceCliCallableConfig,
): Promise<ToolSurfaceFinding[]> {
  let cliConfig: ToolSurfaceCliConfig;
  try {
    cliConfig =
      typeof config.config === 'function' ? await config.config() : config.config;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return [cliFinding('cli.config', `CLI config factory threw: ${msg}`)];
  }

  let session: ReturnType<typeof createCliSession>;
  try {
    session = createCliSession(toRuntimeCliConfig(cliConfig), SILENT_CLI_IO);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return [cliFinding(cliConfig.name || 'cli', `CLI startup failed: ${msg}`)];
  }

  let typedGlobals: Record<string, unknown> = {};
  if (cliConfig.globalOptions) {
    const parsed = cliConfig.globalOptions.safeParse(config.globals ?? {});
    if (!parsed.success) {
      const details = parsed.error.issues.map((issue) => issue.message).join('; ');
      return [
        cliFinding(`${cliConfig.name}.globalOptions`, `CLI globals invalid: ${details}`),
      ];
    }
    typedGlobals = parsed.data;
  }

  let managed: Awaited<ReturnType<typeof buildManagedSurface>>;
  try {
    managed = await buildManagedSurface(session, typedGlobals, false);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return [cliFinding(cliConfig.name || 'cli', `CLI surface build threw: ${msg}`)];
  }

  if (!managed.resolved) {
    return [
      cliFinding(
        cliConfig.name || 'cli',
        `CLI managed surface did not resolve: ${managed.reason}`,
      ),
    ];
  }

  const findings: ToolSurfaceFinding[] = [];
  for (const commandName of [...managed.help.keys()].sort(compareCodeUnits)) {
    const descriptor = managed.help.get(commandName);
    if (descriptor?.unavailableReason !== undefined) {
      findings.push(
        cliFinding(
          commandName,
          `CLI command "${commandName}" is [unavailable]: ${descriptor.unavailableReason}`,
        ),
      );
    }
  }
  return findings;
}
