import { abortError } from '../internal/abort-error';
import { raceAbort } from '../internal/abort-race';
import { errnoOf } from '../internal/errno';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { monotonicTimerClock, scheduleAt, sleep } from '../internal/timers';
import type { CommandTree } from './command-tree';
import { NativeCommandError, type ParsedNativeCommandStopPolicy } from './contract';
import { groupSettlementDiagnostics } from './group-diagnostics';
import { processGroupExists } from './group-presence';
import { waitForProcessGroupExit } from './group-settlement';

/**
 * A command's deadline on the monotonic clock, through `scheduleAt`: a budget past the timer
 * ceiling is waited in steps rather than fired at once. Internal callers keep their declared
 * safe-integer budget.
 */
export function createCommandDeadline(timeoutMs: number, reason: unknown) {
  assertPositiveSafeInteger('Command deadline', timeoutMs, RangeError);
  const controller = new AbortController();
  const arm = (ms: number) =>
    scheduleAt(monotonicTimerClock, monotonicTimerClock.now() + ms, () =>
      controller.abort(reason),
    );
  let timer = arm(timeoutMs);
  return {
    signal: controller.signal,
    cancel() {
      timer.cancel();
    },
    /** Grant `nextMs` from now instead; an expired deadline stays expired. */
    restart(nextMs: number) {
      assertPositiveSafeInteger('Command deadline', nextMs, RangeError);
      if (controller.signal.aborted) return;
      timer.cancel();
      timer = arm(nextMs);
    },
  };
}

function deniedOnDarwin(error: unknown): boolean {
  return process.platform === 'darwin' && errnoOf(error) === 'EPERM';
}

/** Send `signal` to the group. `false` is `ESRCH`: the kernel found no member to receive it. */
export function signalGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (errnoOf(error) === 'ESRCH') return false;
    throw error;
  }
}
function exists(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  return processGroupExists(pid);
}

/** Resolves `true` when a signal was delivered and `false` when the group was already gone. */
async function signalUntilSettled(
  pid: number | undefined,
  signal: NodeJS.Signals,
  deadline: number,
): Promise<boolean> {
  for (;;) {
    try {
      return signalGroup(pid, signal);
    } catch (error) {
      // Do not suppress permission failures. Success requires an actual
      // delivered signal or ESRCH; a persistent refusal keeps its own cause.
      // One read of the clock decides both whether to wait and how long, or a
      // loaded host passes the deadline between them and the wait goes negative.
      const remaining = deadline - performance.now();
      if (!deniedOnDarwin(error) || remaining <= 0) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(10, remaining)));
    }
  }
}

/**
 * The first signal to the group of a whole command. macOS refuses with `EPERM` when nobody in the
 * group runs any more, though one may still be exiting. That is not the end of the stop: the rest
 * of the command has groups of its own, and the list of processes says who is left in this one.
 */
function signalGroupOfTree(pid: number | undefined, signal: NodeJS.Signals): boolean {
  try {
    return signalGroup(pid, signal);
  } catch (error) {
    if (deniedOnDarwin(error)) return true;
    throw error;
  }
}

async function killAndSettleGroup(
  { pid, tree, cleanupTimeoutMs }: CommandGroupStop,
  deadline: number,
): Promise<boolean> {
  const cleanupDeadline = Math.min(deadline, performance.now() + cleanupTimeoutMs);
  const signalled =
    tree === undefined
      ? await signalUntilSettled(pid, 'SIGKILL', cleanupDeadline)
      : signalGroupOfTree(pid, 'SIGKILL');
  if (signalled)
    await waitForProcessGroupExit(pid, cleanupDeadline, () =>
      signalUntilSettled(pid, 'SIGKILL', cleanupDeadline),
    );
  return signalled;
}

/** One stop of a command's group: the policy, the bound for retries and whether to skip the grace. */
export interface CommandGroupStop {
  readonly pid: number | undefined;
  readonly policy: ParsedNativeCommandStopPolicy;
  readonly cleanupTimeoutMs: number;
  /** KILL at once, as `policy.killOn` does when it is aborted. */
  readonly force: boolean;
  /** The rest of the command, in groups of its own; absent when only the group is stopped. */
  readonly tree?: CommandTree;
}

/**
 * KILL whatever is left of the command. The group is killed even when the rest of the tree could
 * not be listed or stopped; that failure is the answer afterwards.
 */
async function killAndSettleTree(
  stop: CommandGroupStop,
  deadline: number,
  group = true,
): Promise<boolean> {
  const { tree, cleanupTimeoutMs } = stop;
  const killGroup = () =>
    group ? killAndSettleGroup(stop, deadline) : Promise.resolve(false);
  if (tree === undefined) return killGroup();
  const treeDeadline = Math.min(deadline, performance.now() + cleanupTimeoutMs);
  const outside = await tree.kill(treeDeadline).then(
    (reached) => ({ reached }),
    (failure: unknown) => ({ reached: false, failure }),
  );
  const killed = await killGroup();
  if ('failure' in outside) throw outside.failure;
  await tree.settled(treeDeadline);
  return killed || outside.reached;
}

/**
 * Stop the group `pid` leads, and with `tree` the rest of the command: the policy's signal to
 * every member, a grace for it to leave, then KILL.
 *
 * `ESRCH` means the kernel found no member, and the numeric group id may already
 * belong to an unrelated group, so no further signal follows an observed absence.
 * A group still visible after the grace (including members holding a pipe after
 * the leader exited, or Darwin zombies awaiting the reaper) is killed. The probe
 * backs off to 250 ms, so a grace of an hour costs a few thousand probes, not millions.
 * Resolves `true` when there still was a member to receive the first signal.
 */
export async function stopCommandGroup(stop: CommandGroupStop): Promise<boolean> {
  const { pid, policy, tree } = stop;
  const deadline = performance.now() + policy.graceMs + stop.cleanupTimeoutMs;
  if (stop.force || policy.killOn?.aborted) return killAndSettleTree(stop, deadline);
  await tree?.look(deadline);
  const group =
    tree === undefined
      ? await signalUntilSettled(pid, policy.signal, deadline)
      : signalGroupOfTree(pid, policy.signal);
  const outside = tree?.signal(policy.signal) ?? false;
  if (!group && !outside)
    return tree !== undefined && killAndSettleTree(stop, deadline, false);
  const until = performance.now() + policy.graceMs;
  let interval = 10;
  let groupPresent = group && exists(pid);
  const present = () => groupPresent || (tree?.present() ?? false);
  while (present() && !policy.killOn?.aborted) {
    const remaining = until - performance.now();
    if (remaining <= 0) break;
    // An abort ends the wait early; the loop condition then sees it.
    await sleep(Math.min(interval, remaining), policy.killOn).catch(() => undefined);
    interval = Math.min(interval * 2, 250);
    groupPresent &&= exists(pid);
  }
  if (tree !== undefined || groupPresent)
    await killAndSettleTree(stop, deadline, groupPresent);
  return true;
}

/** The leader of a stop with `target: 'leader'`: its exit state and the promise of its exit. */
export interface CommandLeader {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
}

/**
 * Stop a command cooperatively: the policy's signal to the leader alone, a grace for the
 * leader to exit, then KILL to whatever is left of the group.
 *
 * The leader's exit ends the grace at once: the rest of the group are processes the leader
 * left behind, and nothing in them was asked to cooperate. A leader that has already
 * exited is not signalled again, because its pid may be reused once it was reaped.
 * Resolves `true` when the leader or a member of its group received a signal.
 */
export async function stopCommandLeader(
  stop: CommandGroupStop & { leader: CommandLeader; leaderExit: Promise<unknown> },
): Promise<boolean> {
  const { pid, policy, leader } = stop;
  const deadline = performance.now() + policy.graceMs + stop.cleanupTimeoutMs;
  const running = () => leader.exitCode === null && leader.signalCode === null;
  let signalled = false;
  if (!stop.force) await stop.tree?.look(deadline);
  if (!stop.force && !policy.killOn?.aborted && pid !== undefined && running()) {
    try {
      process.kill(pid, policy.signal);
      signalled = true;
    } catch (error) {
      if (errnoOf(error) !== 'ESRCH') throw error;
    }
    const grace = new AbortController();
    const end = () => grace.abort();
    policy.killOn?.addEventListener('abort', end, { once: true });
    void stop.leaderExit.then(end, end);
    // Ended early by the leader's exit or `killOn`; either way KILL follows.
    await sleep(policy.graceMs, grace.signal).catch(() => undefined);
    policy.killOn?.removeEventListener('abort', end);
    grace.abort();
  }
  return (await killAndSettleTree(stop, deadline)) || signalled;
}

/**
 * Stop a command that is no group leader of its own (it joined the caller's group): the
 * policy's signal to the leader alone, a grace its exit ends, then KILL to the leader alone.
 * Its group is the caller's and is never signalled; a leader that has already exited is never
 * signalled again. Resolves `true` when a signal reached the leader.
 */
export async function stopLeaderAlone(stop: {
  leader: CommandLeader;
  policy: ParsedNativeCommandStopPolicy;
  leaderExit: Promise<unknown>;
  force: boolean;
}): Promise<boolean> {
  const { leader, policy } = stop;
  const running = () => leader.exitCode === null && leader.signalCode === null;
  const send = (signal: NodeJS.Signals) => {
    if (leader.pid === undefined || !running()) return false;
    try {
      process.kill(leader.pid, signal);
      return true;
    } catch (error) {
      if (errnoOf(error) === 'ESRCH') return false;
      throw error;
    }
  };
  if (stop.force || policy.killOn?.aborted) return send('SIGKILL');
  const signalled = send(policy.signal);
  if (signalled) {
    const grace = new AbortController();
    const end = () => grace.abort();
    policy.killOn?.addEventListener('abort', end, { once: true });
    void stop.leaderExit.then(end, end);
    await sleep(policy.graceMs, grace.signal).catch(() => undefined);
    policy.killOn?.removeEventListener('abort', end);
    grace.abort();
  }
  return send('SIGKILL') || signalled;
}

export function commandCleanupError(cause: unknown): NativeCommandError {
  const observations = groupSettlementDiagnostics(cause);
  const message = observations.length
    ? `Command cleanup did not complete: ${JSON.stringify(observations)}`
    : 'Command cleanup did not complete';
  return new NativeCommandError('COMMAND_CLEANUP', message, {
    cause,
  });
}

export function waitForCommandClose<T>(
  closed: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const deadline = createCommandDeadline(
    timeoutMs,
    abortError('Command settlement timed out', 'TimeoutError'),
  );
  return raceAbort(closed, deadline.signal).finally(() => deadline.cancel());
}
