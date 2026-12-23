import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { Socket } from 'node:net';
import { loadDarwinBinding } from '../internal/darwin-binding';
import { errnoOf } from '../internal/errno';
import { hostIsBun, spawnBunGuardTarget } from './bun-child';
import { OWNER_LOSS_GUARD_FLAG, parseOwnerLossGuardArgs } from './owner-loss-protocol';
import { connectOwnerLossSocket } from './owner-loss-socket';
import {
  isPackageSelfInvocation,
  packageSelfEntry,
  restorePackageSelfEnv,
} from './package-entry';

interface GuardMessage {
  kind: 'started' | 'unavailable';
  pid?: number;
  message?: string;
  code?: string;
}

const FORWARDED_SIGNALS = [
  'SIGTERM',
  'SIGINT',
  'SIGHUP',
  'SIGQUIT',
  'SIGUSR1',
  'SIGUSR2',
] as const;

function causeMessage(cause: unknown): { message: string; code?: string } {
  const message = cause instanceof Error ? cause.message : String(cause);
  const code = errnoOf(cause);
  return code === undefined ? { message } : { message, code };
}

function guardMessage(control: Socket, message: GuardMessage, written: () => void): void {
  control.write(`${JSON.stringify(message)}\n`, written);
}

function mirrorTargetExit(
  control: Socket,
  code: number | null,
  signal: string | number | null,
) {
  control.destroy();
  if (signal !== null) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
}

function refuseTarget(control: Socket, cause: unknown): void {
  const detail = causeMessage(cause);
  control.end(
    `${JSON.stringify({ kind: 'unavailable', ...detail } satisfies GuardMessage)}\n`,
    () => {
      process.exitCode = 127;
    },
  );
}

function spawnNodeTarget(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv | undefined,
  onStarted: (pid: number) => void,
  onExit: (code: number | null, signal: string | number | null) => void,
  onUnavailable: (cause: unknown) => void,
): void {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(executable, [...args], {
      stdio: 'inherit',
      ...(env !== undefined && { env }),
    });
  } catch (cause) {
    onUnavailable(cause);
    return;
  }
  child.once('spawn', () => {
    const pid = child.pid;
    if (pid === undefined) onUnavailable(new Error('Command started without a pid'));
    else onStarted(pid);
  });
  child.once('error', onUnavailable);
  child.once('exit', onExit);
}

function spawnBunTarget(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv | undefined,
  onStarted: (pid: number) => void,
  onExit: (code: number | null, signal: string | number | null) => void,
  onUnavailable: (cause: unknown) => void,
): void {
  let child: ReturnType<typeof spawnBunGuardTarget>;
  try {
    child = spawnBunGuardTarget(executable, args, env);
  } catch (cause) {
    onUnavailable(cause);
    return;
  }
  onStarted(child.pid);
  void child.exited.then(() => onExit(child.exitCode, child.signalCode));
}

function runOwnerLossGuard(
  signalTarget: string | undefined,
  executable: string | undefined,
  args: readonly string[],
  cwdDescriptor?: number,
  restoreBunBeBun = false,
): void {
  const bun = hostIsBun();
  const control = bun
    ? connectOwnerLossSocket(3)
    : new Socket({ fd: 3, readable: true, writable: true });
  let armed = true;
  const ownerLost = () => {
    if (!armed) return;
    // This process is the group leader. Its continued existence prevents PGID reuse, and this
    // one signal reaches the target and every descendant that remains in the group.
    process.kill(-process.pid, 'SIGKILL');
  };
  control.once('end', ownerLost);
  control.once('close', ownerLost);
  control.once('error', ownerLost);
  if (
    (signalTarget !== 'group' && signalTarget !== 'leader') ||
    executable === undefined
  ) {
    armed = false;
    refuseTarget(control, new Error('Owner-loss guard received an invalid invocation'));
    return;
  }
  let targetPid: number | undefined;
  let handshakeWritten = false;
  let pendingTargetExit:
    | { code: number | null; signal: string | number | null }
    | undefined;
  const forwarders = new Map<NodeJS.Signals, () => void>();
  if (signalTarget === 'leader')
    for (const signal of FORWARDED_SIGNALS) {
      const forward = () => {
        if (targetPid === undefined) return;
        try {
          process.kill(targetPid, signal);
        } catch (error) {
          if (errnoOf(error) !== 'ESRCH') throw error;
        }
      };
      forwarders.set(signal, forward);
      process.on(signal, forward);
    }
  const removeForwarders = () => {
    for (const [signal, forward] of forwarders) process.removeListener(signal, forward);
    forwarders.clear();
  };
  const targetStarted = (pid: number) => {
    targetPid = pid;
    guardMessage(control, { kind: 'started', pid }, () => {
      handshakeWritten = true;
      const pending = pendingTargetExit;
      if (pending !== undefined) {
        pendingTargetExit = undefined;
        targetExit(pending.code, pending.signal);
      }
    });
  };
  const targetExit = (code: number | null, signal: string | number | null) => {
    if (!handshakeWritten) {
      pendingTargetExit = { code, signal };
      return;
    }
    armed = false;
    removeForwarders();
    mirrorTargetExit(control, code, signal);
  };
  const targetUnavailable = (cause: unknown) => {
    armed = false;
    removeForwarders();
    refuseTarget(control, cause);
  };
  let targetEnv: NodeJS.ProcessEnv | undefined;
  if (restoreBunBeBun) {
    try {
      targetEnv = restorePackageSelfEnv(process.env, true);
    } catch (cause) {
      targetUnavailable(cause);
      return;
    }
  }
  if (cwdDescriptor !== undefined) {
    try {
      // This guard is a dedicated child; changing its cwd cannot affect the host.
      if (process.platform === 'darwin')
        loadDarwinBinding().changeDirectory(cwdDescriptor);
      else if (process.platform === 'linux')
        process.chdir(`/proc/self/fd/${cwdDescriptor}`);
      else throw new Error('Descriptor command directories require Linux or macOS');
      closeSync(cwdDescriptor);
    } catch (cause) {
      targetUnavailable(cause);
      return;
    }
  }
  if (!bun)
    spawnNodeTarget(
      executable,
      args,
      targetEnv,
      targetStarted,
      targetExit,
      targetUnavailable,
    );
  else
    spawnBunTarget(
      executable,
      args,
      targetEnv,
      targetStarted,
      targetExit,
      targetUnavailable,
    );
}

let guardInvocation = false;

function startOwnerLossGuardEntry(): void {
  if (!isPackageSelfInvocation(import.meta.url, OWNER_LOSS_GUARD_FLAG)) return;
  const parsed = parseOwnerLossGuardArgs(process.argv.slice(3));
  runOwnerLossGuard(
    parsed.signalTarget,
    parsed.executable,
    parsed.args,
    parsed.cwdDescriptor,
    parsed.restoreBunBeBun,
  );
  guardInvocation = true;
}

/** Whether this process was started as the private owner-loss guard and now serves that job. */
export function ownerLossGuardStarted(): boolean {
  return guardInvocation;
}

/** The built or source module that executes the guard protocol when launched directly. */
export function ownerLossGuardEntry(): string {
  return packageSelfEntry(import.meta.url);
}

// Keep the ordinary import inert when a bundler supplies empty Node shims. Only the deliberately
// launched guard process may inspect this module's filesystem location and start the protocol.
startOwnerLossGuardEntry();
