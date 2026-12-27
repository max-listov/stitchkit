import type { ProjectDeclaration } from 'stitchkit/declaration';

/** Where a declared role answers once it is ready. */
export interface RoleReadiness {
  name: string;
  url: string;
}

/**
 * The readiness address of every role a production start runs and that listens
 * — from the DECLARATION.
 *
 * Which variable holds the port and which holds the bind address are the
 * role's own statement, so a new role is covered by declaring it rather than by
 * a second list here that would go stale. A role that names no production
 * command runs only in development and is not waited for.
 */
export function declaredRoleReadiness(
  declaration: ProjectDeclaration,
  environment: Record<string, string | undefined>,
): RoleReadiness[] {
  return declaration.roles.flatMap((role) => {
    const listener = role.listener;
    if (!listener || !role.commands.production) return [];
    const port = environment[listener.portVariable];
    // Not skipped: a role that declares a listener and has no port is a
    // deployment that cannot have started it, and quietly waiting for nothing
    // is the failure this module exists to remove.
    if (!port) {
      throw new Error(
        `Role "${role.name}" declares a listener on ${listener.portVariable}, and this environment does not set it.`,
      );
    }
    // `0.0.0.0` is what a role BINDS, never an address to dial: it means every
    // interface, and loopback is the one this machine can always reach.
    const bind = environment[listener.bindVariable];
    const host = !bind || bind === '0.0.0.0' || bind === '::' ? '127.0.0.1' : bind;
    return [
      {
        name: role.name,
        url: `http://${authority(host, port)}${listener.readinessPath}`,
      },
    ];
  });
}

/**
 * An IPv6 literal is bracketed; everything else is written as it stands.
 *
 * `http://::1:3211/health` is not an address with a port — it is not a URL at
 * all, and `fetch` refuses it. Brackets let readiness probe a legitimate IPv6
 * binding instead of failing on URL syntax.
 */
function authority(host: string, port: string): string {
  const literal = host.includes(':') && !host.startsWith('[');
  return `${literal ? `[${host}]` : host}:${port}`;
}

/** Whether a role answers now. Starting is not running: a role listens seconds later. */
export async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(5_000) })).ok;
  } catch {
    return false;
  }
}
