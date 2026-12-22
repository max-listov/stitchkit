/**
 * The machine an installation runs on, as one call: run this bash script there. The installer
 * writes the whole script, so the local machine and one behind SSH take the same path and an
 * application only adds the transport it already has.
 */
import { runNativeCommand } from '../process/command';

/** One script for the machine. */
export interface ProductMachineCommand {
  /** Bash source, given to `bash -s` on standard input. It carries every file it needs. */
  readonly script: string;
  /** Aborts on the caller's cancellation and on the deadline; stop the script and everything it started. */
  readonly signal: AbortSignal;
  /** Every byte the script writes, as it arrives. */
  readonly onOutput: (bytes: Uint8Array, channel: 'stdout' | 'stderr') => void;
}

/** Where products are installed. Implement it to reach another machine. */
export interface ProductMachine {
  /** The machine's stable name; a plan and its digest are for this machine only. */
  readonly id: string;
  /**
   * Run the script and answer its exit code, `null` when it ended without one. Reject when it
   * could not be started, was stopped or the connection broke: the installer then reads the
   * machine again instead of assuming either end.
   */
  run(command: ProductMachineCommand): Promise<{ readonly exitCode: number | null }>;
  /**
   * Make a folder of this host readable on the machine and answer its path there. Needed only for
   * a `folder` source; without it such a plan is refused.
   */
  shareFolder?(folder: string, signal: AbortSignal): Promise<string>;
}

/** Options of {@link createLocalProductMachine}. */
export interface LocalProductMachineOptions {
  /** The name in plans. Default `local`. */
  readonly id?: string;
  /**
   * Added over the few variables an installer gets from this process: the home and temporary
   * folders, the user, the locale, XDG folders, the session bus and proxies. Everything else of
   * the environment stays here, an application's secrets included.
   */
  readonly env?: Readonly<Record<string, string>>;
}

const PASSED_VARIABLES = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
] as const;

/** Long enough for an installer to put the previous version back. */
const STOP_GRACE_MS = 5_000;
const MAX_SCRIPT_BYTES = 16 * 1024 * 1024;

function passedEnvironment(): Record<string, string> {
  return Object.fromEntries(
    PASSED_VARIABLES.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

/** The machine this process runs on (macOS or Linux). */
export function createLocalProductMachine(
  options: LocalProductMachineOptions = {},
): ProductMachine {
  return {
    id: options.id ?? 'local',
    async run({ script, signal, onOutput }) {
      const result = await runNativeCommand({
        executable: '/bin/bash',
        args: ['-s'],
        env: { ...passedEnvironment(), ...options.env },
        stdin: new TextEncoder().encode(script),
        maxStdinBytes: MAX_SCRIPT_BYTES,
        signal,
        onOutput: (bytes, channel) => onOutput(bytes, channel),
        stop: { target: 'group', signal: 'SIGTERM', graceMs: STOP_GRACE_MS },
      });
      return { exitCode: result.exitCode };
    },
    shareFolder: async (folder) => folder,
  };
}
