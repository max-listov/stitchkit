/** Starts a command that goes on without the process that started it, and without its service. */
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import { commandWithRights } from '../../process/command-rights';
import { NativeCommandError, NativeCommandOptionsSchema } from '../../process/contract';
import { commandEnv } from '../../process/own-rights-args';
import type { SystemdScope } from '../systemd-render-shared';
import { createDefaultWorkHost, type WorkHost } from './host';
import { enteredScope } from './launch';
import { assertManagerReachable } from './probe';
import {
  assertManagerAuthorized,
  assertSystemdRunVersion,
  managerEnv,
  resolveCallerSlice,
  SYSTEMD_RUN_PATH,
  scopeCommandArgs,
  unifiedControlGroup,
} from './scope-command';

const { executable, args, cwd, env, envPolicy, rights } =
  NativeCommandOptionsSchema.in.shape;
const DetachedCommandOptionsSchema = z.strictObject({
  ...{ executable, args, cwd, env, envPolicy, rights },
  /** A file for what the command writes, emptied first. Without one the output is dropped. */
  outputPath: z.string().min(1).optional(),
});

/** Input to `startDetachedCommand`: the command as for `runNativeCommand`, and a file for its output. */
export type DetachedCommandOptions = z.input<typeof DetachedCommandOptionsSchema>;

/**
 * The manager that stops this process together with everything it started: the innermost unit is a
 * service or a scope. The scope of a login is none, because it ends without its processes.
 */
export async function stoppingManager(host: WorkHost): Promise<SystemdScope | undefined> {
  if (host.platform !== 'linux') return undefined;
  const path =
    unifiedControlGroup((await host.readText('/proc/self/cgroup')) ?? '') ?? '';
  const units = path.split('/').filter((part) => /\.(?:service|scope|slice)$/.test(part));
  const unit = units.at(-1);
  if (!unit || unit.endsWith('.slice') || /^session-[^/]+\.scope$/.test(unit))
    return undefined;
  const isUsers = units.slice(0, -1).some((part) => /^user@\d+\.service$/.test(part));
  return isUsers ? 'user' : 'system';
}

/** Puts a command into a scope of its own, which the end of the service does not reach. */
async function leaveService(
  host: WorkHost,
  manager: SystemdScope,
  command: { readonly executable: string; readonly args: readonly string[] },
) {
  const version = await assertSystemdRunVersion(host);
  // Another user's service is stopped by the system, and that user's own manager can keep a command.
  const keeper = manager === 'system' && host.uid !== 0 ? 'user' : manager;
  assertManagerAuthorized(host, keeper);
  await assertManagerReachable(host, keeper);
  const unit = `detached-${randomUUID()}.scope`;
  return {
    ...{ manager: keeper, unit },
    executable: SYSTEMD_RUN_PATH,
    args: scopeCommandArgs({
      version,
      ...{ manager: keeper, unit, limits: undefined },
      description: basename(command.executable),
      slice: keeper === manager ? await resolveCallerSlice(host, manager) : 'app.slice',
      ...{ executable: command.executable, args: command.args },
    }),
    env: await managerEnv(host, keeper),
  };
}

/** Waits until the command is in its scope; until then the end of the service would reach it. */
async function leftService(
  host: WorkHost,
  { child, pid, ended }: { child: ChildProcess; pid: number; ended: Promise<unknown> },
  { manager, unit }: { manager: SystemdScope; unit: string },
) {
  if (await enteredScope(host, pid, { kind: 'transient-scope', manager, unit }, ended))
    return;
  child.kill('SIGKILL');
  await ended;
  if (child.exitCode !== 0)
    throw new Error(
      `it ended with ${child.signalCode ?? child.exitCode} before it was seen outside the service`,
    );
}

/**
 * Starts a command that outlives this process: an updater that stops the service, a restart of the
 * session it is called from. It leads a process group of its own and holds no pipe of this process, so
 * neither the end of the service nor a signal to its group reaches it, and nobody here stops it either.
 * systemd ends everything a service has started, so there the command gets a scope of its own; for a
 * user other than root that needs the manager of that user.
 *
 * Resolves with its PID once it has started; one that cannot start is `COMMAND_UNAVAILABLE`. Where it
 * would end with the service, it is not started: that is a `WorkLaunchError`.
 *
 * ```ts
 * await startDetachedCommand({
 *   executable: '/opt/homebrew/bin/brew',
 *   args: ['upgrade', 'home'],
 *   env: { HOME: homedir(), PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
 *   rights: 'own',
 *   outputPath: join(logs, 'update.log'),
 * });
 * ```
 */
export function startDetachedCommand(
  input: DetachedCommandOptions,
): Promise<{ readonly pid: number }> {
  return startDetachedWith(createDefaultWorkHost(), input);
}

/** {@link startDetachedCommand} on an injected host. */
export async function startDetachedWith(
  host: WorkHost,
  input: DetachedCommandOptions,
): Promise<{ readonly pid: number }> {
  const options = DetachedCommandOptionsSchema.parse(input);
  const commandsEnv =
    options.envPolicy === 'ambient'
      ? { ...process.env, ...options.env }
      : (options.env ?? {});
  const command = commandWithRights({ ...options, env: commandsEnv });
  const manager = await stoppingManager(host);
  const placed = manager && (await leaveService(host, manager, command));
  const { executable, args } = placed ?? command;
  // A file and not a pipe: a pipe ends with this process, and the command would end at its next line.
  const output =
    options.outputPath === undefined
      ? 'ignore'
      : openSync(options.outputPath, 'w', 0o600);
  try {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: { ...commandEnv(command.args, commandsEnv), ...placed?.env },
      detached: true,
      stdio: ['ignore', output, output],
    });
    const started = Promise.withResolvers<void>();
    child.once('spawn', started.resolve);
    child.once('error', started.reject);
    const ended = new Promise((resolve) => child.once('exit', resolve));
    child.unref();
    await started.promise;
    if (child.pid === undefined) throw new Error('it has no process id');
    if (placed) await leftService(host, { child, pid: child.pid, ended }, placed);
    return { pid: child.pid };
  } catch (cause) {
    throw new NativeCommandError('COMMAND_UNAVAILABLE', 'Command could not start', {
      cause,
    });
  } finally {
    if (output !== 'ignore') closeSync(output);
  }
}
