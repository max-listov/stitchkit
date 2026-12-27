import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

/** `execve` takes a path, never a name: a bare name is found on the command's own `PATH`. */
export function resolveExecutable(executable: string, path: string | undefined): string {
  if (executable.includes('/')) return executable;
  for (const directory of (path ?? '').split(delimiter)) {
    if (directory.length === 0) continue;
    const candidate = join(directory, executable);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; the next directory of PATH may hold it.
    }
  }
  throw new Error(`Command not found on PATH: ${executable}`);
}

/** A runtime ignores them for itself. A pipeline ends by the first. */
const IGNORED_BY_THE_RUNTIME = ['SIGPIPE', 'SIGXFSZ'] as const;

/**
 * Lets the signals that a runtime ignores end this process again, as they end any other: a program that
 * takes its place would ignore them too, and a guard could not end the way its command did.
 */
export function restoreDefaultSignals(): void {
  const listener = () => undefined;
  // Bun and Node.js give a signal its default back with its last listener.
  for (const signal of IGNORED_BY_THE_RUNTIME)
    process.on(signal, listener).removeListener(signal, listener);
}

/** Becomes `command` in this very process, with this environment alone and signals as a new one has. */
export function becomeCommand(
  command: readonly [string, ...string[]],
  env: Readonly<Record<string, string>>,
): never {
  if (typeof process.execve !== 'function')
    throw new Error('it needs a runtime with process.execve');
  const path = resolveExecutable(command[0], env.PATH);
  restoreDefaultSignals();
  return process.execve(path, [...command], { ...env });
}
