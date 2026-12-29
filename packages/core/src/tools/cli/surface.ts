/** The managed commands of a CLI: which there are, and how each presents itself. */
import type { ZodObject, z } from 'zod';
import { resolveOptionalCliToolAccess } from '../access';
import { toolSurfaceOutputSchema } from '../internal/tool-view';
import type { MountableTool } from '../mount';
import { collectToolSurface } from '../surface';
import type { CliInvokerConfig } from './invoke';
import {
  applyCliPresentationPolicy,
  assertCliPoliciesResolved,
  assertNoLegacyCliPolicyKeys,
  type CliCommandPresentation,
  cliPassthroughField,
} from './policy';
import { type CliStreamOperation, collectCliStreams } from './stream-surface';

/**
 * Walk the declared surface into executable tools and their presentation.
 *
 * Shared with `createCli`, which starts from its native commands rather than an
 * empty map — the uniqueness and shape checks have to see both halves, or a
 * managed command could silently shadow a native one.
 */
export function buildCliSurface<
  TAuth,
  TContext extends Record<string, unknown>,
  TGlobals extends ZodObject,
>(
  config: CliInvokerConfig<TAuth, TContext, TGlobals>,
  auth: Awaited<TAuth> | undefined,
  typedGlobals: z.output<TGlobals>,
  nativeHelp: Map<string, CliCommandPresentation>,
  applicationGlobalNames: ReadonlySet<string>,
  shapeIssue?: (
    name: string,
    descriptor: CliCommandPresentation,
    exists: boolean,
    passthroughField: string | undefined,
    globalNames: ReadonlySet<string>,
  ) => string | undefined,
): {
  tools: Map<string, MountableTool>;
  streams: Map<string, CliStreamOperation>;
  help: Map<string, CliCommandPresentation>;
} {
  resolveOptionalCliToolAccess('buildCliSurface', config);
  assertNoLegacyCliPolicyKeys(config);
  const services =
    typeof config.services === 'function'
      ? config.services(auth, typedGlobals)
      : (config.services ?? []);
  const runtimeTools =
    typeof config.runtimeTools === 'function'
      ? config.runtimeTools(auth, typedGlobals)
      : (config.runtimeTools ?? []);
  const tools = new Map<string, MountableTool>();
  const help = new Map(nativeHelp);
  for (const { kind, mountable } of collectToolSurface({
    surface: { services, runtimeTools },
    transport: 'CLI',
  })) {
    const descriptor = applyCliPresentationPolicy(
      mountable.name,
      managedCliDescriptor(mountable),
      config,
    );
    const issue = shapeIssue?.(
      mountable.name,
      descriptor,
      help.has(mountable.name),
      cliPassthroughField(config, mountable.name),
      applicationGlobalNames,
    );
    if (issue !== undefined) {
      if (kind !== 'runtime') throw new Error(issue);
      help.set(mountable.name, { ...descriptor, unavailableReason: issue });
    } else {
      tools.set(mountable.name, mountable);
      help.set(mountable.name, descriptor);
    }
  }
  const streams = collectCliStreams(services);
  for (const [name, stream] of streams) {
    const descriptor = applyCliPresentationPolicy(
      name,
      {
        ...managedCliDescriptor(stream.tool),
        outputSchema: stream.descriptor.item,
        stream: true,
      },
      config,
    );
    const issue = shapeIssue?.(
      name,
      descriptor,
      help.has(name),
      cliPassthroughField(config, name),
      applicationGlobalNames,
    );
    if (issue !== undefined) throw new Error(issue);
    help.set(name, descriptor);
  }
  assertCliPoliciesResolved(help, config);
  for (const [name, settings] of Object.entries(config.commandSettings ?? {})) {
    const policy = settings?.result;
    if (!policy) continue;
    if (!tools.has(name) && !streams.has(name)) {
      throw new Error(
        `[stitchkit] CLI result policy "${name}" targets a command that is not managed; a native command declares present and exitCode on defineCliCommand`,
      );
    }
    if (policy.output !== undefined && policy.output !== help.get(name)?.outputSchema) {
      throw new Error(
        `[stitchkit] CLI result policy "${name}" is typed against a schema that is not the one the command answers with; pass the command's own output schema to defineCliResult`,
      );
    }
    if (streams.has(name) && policy.exitCode !== undefined) {
      throw new Error(
        `[stitchkit] CLI result policy "${name}" declares exitCode for a stream command; a stream has no single result to classify`,
      );
    }
  }
  return { tools, streams, help };
}

/** How a managed tool presents itself — the same shape a native command builds. */
export function managedCliDescriptor(
  tool: MountableTool,
): Omit<CliCommandPresentation, 'aliases' | 'positionals'> {
  return {
    description: tool.method.desc,
    get argumentSchema() {
      return tool.argumentSchema;
    },
    get presentationSchema() {
      return tool.presentationSchema;
    },
    get outputSchema() {
      return toolSurfaceOutputSchema(tool.method);
    },
    fields: tool.fields,
  };
}
