import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { nodeChildProcess } from './node-builtins';

/** The home in the line the system keeps for an account: `name:…:home:shell`. */
export const homeInAccountLine = (line: string): string | undefined => {
  const home = line.trim().split(':').at(-2);
  return home?.startsWith('/') ? home : undefined;
};

function answerOf(command: string, args: readonly string[]): string {
  const { status, stdout } = nodeChildProcess().spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return status === 0 ? stdout : '';
}

function linuxAccountLine(uid: number): string {
  const own = readFileSync('/etc/passwd', 'utf8')
    .split('\n')
    .find((line) => line.split(':')[2] === String(uid));
  // An account of a directory service is not in the file.
  return own ?? answerOf('/usr/bin/getent', ['passwd', String(uid)]);
}

/**
 * The home directory the system keeps for this account. `os.homedir()` answers with `HOME`, and
 * under Bun `os.userInfo()` does too. An account the system does not know, as in a container, has
 * only `HOME`.
 */
export function ownAccountHome(): string {
  const uid = process.getuid?.();
  if (uid === undefined) return homedir();
  const line =
    process.platform === 'darwin'
      ? answerOf('/usr/bin/id', ['-P'])
      : linuxAccountLine(uid);
  return homeInAccountLine(line) ?? homedir();
}

function belongsToAnother(directory: string): boolean {
  const uid = process.getuid?.();
  const found = statSync(directory, { throwIfNoEntry: false });
  return uid !== undefined && found !== undefined && found.uid !== uid;
}

/**
 * The home a program works in: `HOME`, as every other program reads it, so a changed one leads the
 * program and its service to the same place. The folder of another account is not taken: `sudo` on a
 * Mac keeps the `HOME` of the person, whose files would then belong to root.
 */
export function programHome(): string {
  const { HOME } = process.env;
  if (HOME === undefined || !isAbsolute(HOME) || belongsToAnother(HOME))
    return ownAccountHome();
  return HOME;
}
