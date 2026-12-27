/**
 * A helper that is responsible for itself.
 *
 * macOS holds the launcher of a service responsible for every process below it, so each has the rights
 * of the service: the microphone, a folder, the local network. A helper that runs somebody else's code
 * must not have them. It starts as this program and becomes the same program again, in the same process,
 * with `responsibility_spawnattrs_setdisclaim`: the PID, the group, the input and the guard above it
 * stay, and macOS holds the process itself responsible from there on. Then it becomes its command: the
 * helper, or a program of somebody else that could not do any of this. Only there the environment of the
 * command begins to act; before, `BUN_OPTIONS` in it would load a file with the rights of the service.
 *
 * Apple does not describe that function, so its effect is read back, and a process that did not get rid
 * of the rights does not go on.
 */
import { writeSync } from 'node:fs';
import { bunFfi, SYSTEM_LIBRARY } from '../internal/bun-ffi';
import { messageOf } from '../internal/error-message';
import { becomeCommand } from './become-command';
import { carriedEnv } from './carried-env';
import { OWN_RIGHTS_FLAG, ownRightsCommand, serveOwnRights } from './own-rights-args';

/** Holds the PID of a process that has given them up, until its bootstrap has read it. */
export const OWN_RIGHTS_ENV = '__STITCHKIT_OWN_RIGHTS';
/** As a shell answers for a command it could not run. */
const UNAVAILABLE_EXIT = 126;
/** `POSIX_SPAWN_SETEXEC` of `<sys/spawn.h>`: replace this process instead of starting one. */
const REPLACE_THIS_PROCESS = 0x40;

/** What is asked of macOS. */
export interface ResponsibilitySystem {
  /** The process macOS asks about the rights of `pid`. */
  responsibleFor(pid: number): number;
  /** Becomes `command`, responsible for itself; returns only to say why not. */
  become(command: readonly string[], env: Readonly<Record<string, string>>): number;
}

export function darwinResponsibility(): ResponsibilitySystem {
  const ffi = bunFfi();
  if (!ffi) throw new Error('a helper with rights of its own needs Bun');
  const { FFIType, ptr } = ffi;
  const { symbols } = ffi.dlopen(SYSTEM_LIBRARY, {
    responsibility_get_pid_responsible_for_pid: {
      args: [FFIType.i32],
      returns: FFIType.i32,
    },
    responsibility_spawnattrs_setdisclaim: {
      args: [FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    posix_spawnattr_init: { args: [FFIType.ptr], returns: FFIType.i32 },
    posix_spawnattr_setflags: {
      args: [FFIType.ptr, FFIType.i16],
      returns: FFIType.i32,
    },
    posix_spawn: {
      args: [
        ...[FFIType.ptr, FFIType.ptr, FFIType.ptr],
        ...[FFIType.ptr, FFIType.ptr, FFIType.ptr],
      ],
      returns: FFIType.i32,
    },
  });
  return {
    responsibleFor: (pid) => symbols.responsibility_get_pid_responsible_for_pid(pid),
    become(command, env) {
      const text = (value: string) => Buffer.from(`${value}\0`);
      // Every buffer stays in a variable until the call: C holds only its address.
      const words = command.map(text);
      const pairs = Object.entries(env).map(([name, value]) => text(`${name}=${value}`));
      const list = (buffers: readonly Buffer[]) =>
        new BigUint64Array([...buffers.map((buffer) => BigInt(ptr(buffer))), 0n]);
      const argv = list(words);
      const envp = list(pairs);
      const [path] = words;
      if (!path) throw new Error('there is no program to become');
      const pid = new Int32Array(1);
      const attributes = new BigUint64Array(1);
      return (
        symbols.posix_spawnattr_init(ptr(attributes)) ||
        symbols.posix_spawnattr_setflags(ptr(attributes), REPLACE_THIS_PROCESS) ||
        symbols.responsibility_spawnattrs_setdisclaim(ptr(attributes), 1) ||
        symbols.posix_spawn(
          ...([ptr(pid), ptr(path), null] as const),
          ...([ptr(attributes), ptr(argv), ptr(envp)] as const),
        )
      );
    },
  };
}

/**
 * Serves both starts of such a process: becomes the program again, then checks that it helped and becomes
 * the command. Returns for any other start, and throws when macOS did not take the rights away.
 */
export function takeOwnRights({
  argv,
  env,
  pid,
  system,
  become = becomeCommand,
}: {
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly pid: number;
  readonly system: () => ResponsibilitySystem;
  readonly become?: typeof becomeCommand;
}): void {
  const [, entry, flag, program, executable, ...args] = argv;
  if (flag !== OWN_RIGHTS_FLAG) return;
  if (entry === undefined || program === undefined || executable === undefined)
    throw new Error('there is no program to become');
  const command = [executable, ...args] as const;
  const { [OWN_RIGHTS_ENV]: marked, ...given } = env;
  const commandEnv = carriedEnv(given);
  if (!commandEnv)
    throw new Error(
      'its environment has acted on the service already: start it with runNativeCommand, streamNativeCommand or workCommand',
    );
  if (marked === undefined) {
    const next: Record<string, string> = { [OWN_RIGHTS_ENV]: String(pid) };
    for (const [name, value] of Object.entries(env))
      if (value !== undefined) next[name] = value;
    const code = system().become(ownRightsCommand(entry, program, command), next);
    throw new Error(
      `macOS answered ${code} to a start without the rights of the service`,
    );
  }
  // The PID stays the same. Another one means that a second process was started and not this replaced.
  if (marked !== String(pid))
    throw new Error(`it took the place of process ${marked} and is another one`);
  const responsible = system().responsibleFor(pid);
  if (responsible !== pid)
    throw new Error(`macOS still holds process ${responsible} responsible for it`);
  become(command, commandEnv);
}

let isRefused = false;

function startOwnRightsEntry(): void {
  // A bundler for a browser supplies empty Node shims.
  if (typeof process === 'undefined' || !Array.isArray(process.argv) || !process.env)
    return;
  serveOwnRights();
  try {
    takeOwnRights({
      ...{ argv: process.argv, env: process.env, pid: process.pid },
      system: darwinResponsibility,
    });
  } catch (cause) {
    isRefused = true;
    // Written and ended at once: whatever the program does next would run with the rights.
    writeSync(
      process.stderr.fd,
      `stitchkit: a helper that must not have the rights of its service did not run: ${messageOf(cause)}\n`,
    );
    process.exit(UNAVAILABLE_EXIT);
  }
}

/**
 * Whether this process had to give up the rights of its service and could not. It has ended by then;
 * the call keeps this module in a bundle, which drops what nobody asks for.
 */
export function ownRightsRefused(): boolean {
  return isRefused;
}

startOwnRightsEntry();
