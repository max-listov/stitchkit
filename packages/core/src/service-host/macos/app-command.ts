import { MacosAppError } from './app-error';
import type {
  MacosCommandOptions,
  MacosCommandResult,
  MacosCommandRunner,
} from './runner';

/** Absolute path to macOS `ditto`. */
export const DITTO_PATH = '/usr/bin/ditto';
/** Absolute path to macOS `plutil`. */
export const PLUTIL_PATH = '/usr/bin/plutil';
/** Absolute path to macOS `chown`. */
export const CHOWN_PATH = '/usr/sbin/chown';
/** Absolute path to macOS `chmod`. */
export const CHMOD_PATH = '/bin/chmod';
/** Absolute path to macOS `open`. */
export const OPEN_PATH = '/usr/bin/open';
/** Absolute path to macOS `lsappinfo`. */
export const LSAPPINFO_PATH = '/usr/bin/lsappinfo';
/** Absolute path to macOS `xcrun`. */
export const XCRUN_PATH = '/usr/bin/xcrun';

/** Runs a command that has to succeed and answers its output. */
export async function runOrRefuse(
  runner: MacosCommandRunner,
  executable: string,
  args: readonly string[],
  options?: MacosCommandOptions,
): Promise<string> {
  return outputOf(executable, args, await runner.runCommand(executable, args, options));
}

/** The output of a command that has run, or a refusal in its own words. */
export function outputOf(
  executable: string,
  args: readonly string[],
  { exitCode, stdout, stderr }: MacosCommandResult,
): string {
  if (exitCode !== 0) {
    throw new MacosAppError(
      'COMMAND_FAILED',
      `${executable} ${args[0] ?? ''} failed (exit ${exitCode}): ${stderr.trim() || stdout.trim()}`,
    );
  }
  return stdout;
}
