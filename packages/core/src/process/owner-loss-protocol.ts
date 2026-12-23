import {
  packageSelfCommand,
  preparePackageSelfEnv,
  RESTORE_BUN_BE_BUN_FLAG,
} from './package-entry';

export const OWNER_LOSS_GUARD_FLAG = '--stitchkit-owner-loss-guard-v1';

export interface OwnerLossGuardInvocation {
  readonly entry: string;
  readonly signalTarget: 'group' | 'leader';
  readonly cwdDescriptor?: number;
  readonly restoreBunBeBun?: boolean;
}

export interface OwnerLossGuardLaunch {
  readonly command: [string, ...string[]];
  readonly env: NodeJS.ProcessEnv | undefined;
}

export interface ParsedOwnerLossGuardArgs {
  readonly signalTarget: string | undefined;
  readonly cwdDescriptor: number | undefined;
  readonly restoreBunBeBun: boolean;
  readonly executable: string | undefined;
  readonly args: string[];
}

/** The owner-loss guard is certified only on the two POSIX kernels exercised by release CI. */
export function ownerLossAvailable(platform: NodeJS.Platform): boolean {
  return platform === 'linux' || platform === 'darwin';
}

/** Replace a direct command with the package-owned guard that becomes its process-group leader. */
export function ownerLossGuardCommand(
  guard: OwnerLossGuardInvocation,
  executable: string,
  args: readonly string[],
): [string, ...string[]] {
  return packageSelfCommand(guard.entry, [
    OWNER_LOSS_GUARD_FLAG,
    guard.signalTarget,
    ...(guard.cwdDescriptor === undefined ? [] : ['--stitchkit-cwd-fd', '4']),
    ...(guard.restoreBunBeBun ? [RESTORE_BUN_BE_BUN_FLAG] : []),
    executable,
    ...args,
  ]);
}

/** Prepare both the guard argv and self-invocation env so `BUN_BE_BUN` stays off the guard. */
export function prepareOwnerLossGuardLaunch(
  guard: OwnerLossGuardInvocation,
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv | undefined,
): OwnerLossGuardLaunch {
  const prepared = preparePackageSelfEnv(guard.entry, env);
  const invocation: OwnerLossGuardInvocation = {
    ...guard,
    restoreBunBeBun: prepared.restoreBunBeBun,
  };
  return {
    command: ownerLossGuardCommand(invocation, executable, args),
    env: prepared.env,
  };
}

/** Parse the arguments following {@link OWNER_LOSS_GUARD_FLAG} in any option order. */
export function parseOwnerLossGuardArgs(
  argv: readonly string[],
): ParsedOwnerLossGuardArgs {
  const signalTarget = argv[0];
  let index = 1;
  let cwdDescriptor: number | undefined;
  let restoreBunBeBun = false;
  while (index < argv.length) {
    const token = argv[index];
    if (token === '--stitchkit-cwd-fd' && cwdDescriptor === undefined) {
      if (argv[index + 1] !== '4')
        throw new Error('Invalid command directory descriptor');
      cwdDescriptor = 4;
      index += 2;
      continue;
    }
    if (token === RESTORE_BUN_BE_BUN_FLAG && !restoreBunBeBun) {
      restoreBunBeBun = true;
      index += 1;
      continue;
    }
    break;
  }
  return {
    signalTarget,
    cwdDescriptor,
    restoreBunBeBun,
    executable: argv[index],
    args: argv.slice(index + 1),
  };
}
