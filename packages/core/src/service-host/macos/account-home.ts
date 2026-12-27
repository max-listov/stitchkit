import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { homeInAccountLine } from '../../internal/account-home';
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
  const home = homeInAccountLine(stdout);
  if (
    exitCode !== 0 ||
    home === undefined ||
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

/**
 * Whether this process works in another home than the one of its account: a test, or a trial of an
 * installer. Under `sudo` the home of the person who called it is no other one, because a Mac keeps
 * their `HOME` there.
 */
export async function isTrialHome(runner: MacosCommandRunner): Promise<boolean> {
  const home = resolve(homedir());
  if (resolve(await accountHome(runner)) === home) return false;
  const person = process.env.SUDO_USER;
  return !person || resolve((await accountOf(runner, person)).home) !== home;
}
