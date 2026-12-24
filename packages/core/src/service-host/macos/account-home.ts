import { MacosAppError } from './app-error';
import type { MacosCommandRunner } from './runner';

/** An account of this Mac, as the system keeps it. */
interface MacAccount {
  readonly uid: number;
  readonly gid: number;
  readonly home: string;
}

/**
 * This account, or the one that is named. `os.homedir()` answers with `HOME`, and under Bun
 * `os.userInfo()` does too, so a changed `HOME` would hide itself.
 */
export async function accountOf(
  runner: MacosCommandRunner,
  name?: string,
): Promise<MacAccount> {
  const { stdout, stderr, exitCode } = await runner.runCommand('/usr/bin/id', [
    '-P',
    ...(name === undefined ? [] : [name]),
  ]);
  // name:password:uid:gid:class:change:expire:gecos:home:shell
  const fields = stdout.trim().split(':');
  const [uid, gid] = fields.slice(2, 4).map(Number);
  const home = fields.at(-2);
  if (
    exitCode !== 0 ||
    !home?.startsWith('/') ||
    !Number.isInteger(uid) ||
    !Number.isInteger(gid) ||
    uid === undefined ||
    gid === undefined
  ) {
    throw new MacosAppError(
      'COMMAND_FAILED',
      `The system does not know ${name ?? 'this account'}: ${stderr.trim() || stdout.trim()}`,
    );
  }
  return { uid, gid, home };
}

/** The home directory the system keeps for this account. */
export const accountHome = async (runner: MacosCommandRunner): Promise<string> =>
  (await accountOf(runner)).home;
