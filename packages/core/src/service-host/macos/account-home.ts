import { MacosAppError } from './app-error';
import type { MacosCommandRunner } from './runner';

/**
 * The home directory the system keeps for this account. `os.homedir()` answers with `HOME`, and
 * under Bun `os.userInfo()` does too, so a changed `HOME` would hide itself.
 */
export async function accountHome(runner: MacosCommandRunner): Promise<string> {
  // name:password:uid:gid:class:change:expire:gecos:home:shell
  const { stdout, stderr, exitCode } = await runner.runCommand('/usr/bin/id', ['-P']);
  const home = stdout.trim().split(':').at(-2);
  if (exitCode !== 0 || !home?.startsWith('/')) {
    throw new MacosAppError(
      'COMMAND_FAILED',
      `id did not name the home directory of this account: ${stderr.trim() || stdout.trim()}`,
    );
  }
  return home;
}
