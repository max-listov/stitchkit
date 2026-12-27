import type { ZodObject, z } from 'zod';
import {
  applyToolErrorMapping,
  type ToolResult,
  toolErrorFromResult,
} from '../execute-result';
import type { MountableTool } from '../mount';
import { commandShapeIssue } from './command-shape';
import type { CliCommandPresentation } from './policy';
import { resolveCliIdentity } from './runner';
import type { CliSession } from './session';
import type { CliStreamOperation } from './stream-surface';
import { buildCliSurface } from './surface';
import { projectCliNativeFailure } from './unix-outcome';

/**
 * The managed surface, or the reason there isn't one.
 *
 * A CLI whose command set comes from a running server cannot list those
 * commands when the server is unreachable — but it still HAS native commands,
 * and it knows why the rest are missing. Letting the rejection escape printed
 * neither, and answering `Unknown command` would be a lie: the name is not
 * unknown, it is unresolvable. Only identity resolution is caught here; a
 * local configuration fault is still a startup error; runtime argv field
 * conflicts remain discoverable as unavailable commands.
 */
export type ManagedSurface<TAuth> =
  | {
      resolved: true;
      auth: Awaited<TAuth> | undefined;
      help: Map<string, CliCommandPresentation>;
      tools: Map<string, MountableTool>;
      streams: Map<string, CliStreamOperation>;
    }
  | {
      resolved: false;
      failure: Extract<ToolResult, { ok: false }>;
      reason: string;
      help: Map<string, CliCommandPresentation>;
    };

export async function buildManagedSurface<
  TAuth,
  TContext extends Record<string, unknown>,
  TGlobals extends ZodObject,
>(
  session: CliSession<TAuth, TContext, TGlobals>,
  typedGlobals: z.output<TGlobals>,
  forExecution: boolean,
): Promise<ManagedSurface<TAuth>> {
  const { config, nativeHelp, applicationGlobalNames } = session;
  const resolveIdentity = resolveCliIdentity(config, typedGlobals);
  let auth: Awaited<TAuth> | undefined;
  if (session.hasManagedFactory || forExecution) {
    try {
      auth = await resolveIdentity();
    } catch (error) {
      const failure = applyToolErrorMapping(
        projectCliNativeFailure(error),
        config.errors,
      );
      const normalized = toolErrorFromResult(failure);
      return {
        resolved: false,
        failure,
        reason: `${normalized.code}: ${normalized.message}`,
        help: new Map(nativeHelp),
      };
    }
  }
  // The same walk the in-process invoker does, from the same function: if the
  // two ever built the surface separately, a line of a stream and the same
  // call typed at a prompt could resolve to different tools.
  const { tools, streams, help } = buildCliSurface(
    config,
    auth,
    typedGlobals,
    nativeHelp,
    applicationGlobalNames,
    commandShapeIssue,
  );
  return { resolved: true, auth, help, tools, streams };
}
