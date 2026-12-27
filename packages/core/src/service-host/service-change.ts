/**
 * What tells a service that its owner stopped from one whose installation was cut off: the service
 * manager knows neither, both are a definition without a process.
 */
import { z } from 'zod';
import { psProgram } from '../internal/process-identity';
import type { BaseServiceHostAdapter } from './host-adapter';

type CommandRunner = Pick<BaseServiceHostAdapter, 'runCommand'>;
type ChangeAdapter = CommandRunner &
  Pick<BaseServiceHostAdapter, 'now' | 'readFile' | 'removeFile' | 'writeFileAtomic'>;

/** `ps` counts whole seconds. */
const ROUNDING_MS = 2_000;
const ELAPSED = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/;

/** Who takes the service down to put another one up, and since when; nobody once that has failed. */
const ChangeSchema = z.object({
  pid: z.number().int().positive().nullable(),
  at: z.number(),
});

/** How long a process has been running; `undefined` for one that is gone. */
async function elapsedMs(pid: number, runner: CommandRunner) {
  const { stdout } = await runner.runCommand(psProgram(), [
    '-o',
    'etime=',
    '-p',
    String(pid),
  ]);
  const found = ELAPSED.exec(stdout.trim());
  if (!found) return undefined;
  const [days = 0, hours = 0, minutes = 0, seconds = 0] = found
    .slice(1)
    .map((part) => Number(part ?? 0));
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000;
}

export function createServiceChange({
  adapter,
  definitionPath,
  runner = adapter,
}: {
  readonly adapter: ChangeAdapter;
  readonly definitionPath: string;
  readonly runner?: CommandRunner;
}) {
  // A service manager reads only the files that end as its definitions do.
  const path = `${definitionPath}.change`;
  const note = (pid: number | null) =>
    adapter.writeFileAtomic(path, JSON.stringify({ pid, at: adapter.now() }), {
      // A service of the machine is asked by everybody and changed by root.
      mode: 0o644,
    });

  async function forget(): Promise<void> {
    if ((await adapter.readFile(path)) !== null) await adapter.removeFile(path);
  }

  /** Whether a change ended before the service was up again. */
  async function isCutOff(): Promise<boolean> {
    const written = await adapter.readFile(path);
    if (written === null) return false;
    let found: unknown;
    try {
      found = JSON.parse(new TextDecoder().decode(written));
    } catch {
      return true;
    }
    const change = ChangeSchema.safeParse(found);
    if (!change.success || change.data.pid === null) return true;
    const elapsed = await elapsedMs(change.data.pid, runner);
    // The number of a process is given to another one, which then is younger than the note.
    return (
      elapsed === undefined || adapter.now() - elapsed > change.data.at + ROUNDING_MS
    );
  }

  return {
    forget,
    isCutOff,

    /**
     * Runs what takes the service down, and remembers it when that fails and leaves the service in
     * another state than before.
     */
    async during<Result>(
      change: () => Promise<Result>,
      isSettled: (wasCutOff: boolean) => Promise<boolean>,
    ): Promise<Result> {
      const wasCutOff = await isCutOff();
      await note(process.pid);
      try {
        const result = await change();
        await forget();
        return result;
      } catch (error) {
        // Why it failed matters more than what could not be asked or written after it.
        const settled = await isSettled(wasCutOff).catch(() => false);
        await (settled ? forget() : note(null)).catch(() => undefined);
        throw error;
      }
    },
  };
}
