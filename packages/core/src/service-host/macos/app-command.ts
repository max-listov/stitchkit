import { MacosAppError } from './app-error';
import type { MacosCommandOptions, MacosCommandRunner } from './runner';

/** Absolute path to macOS `ditto`. */
export const DITTO_PATH = '/usr/bin/ditto';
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
  const { exitCode, stdout, stderr } = await runner.runCommand(executable, args, options);
  if (exitCode !== 0) {
    throw new MacosAppError(
      'COMMAND_FAILED',
      `${executable} ${args[0] ?? ''} failed (exit ${exitCode}): ${stderr.trim() || stdout.trim()}`,
    );
  }
  return stdout;
}
