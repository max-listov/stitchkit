import { carryEnv } from './carried-env';
import { packageSelfCommand } from './package-entry';
import { serviceProgram } from './service-helper';

export const OWNER_LOSS_GUARD_FLAG = '--stitchkit-owner-loss-guard-v1';

export interface OwnerLossGuardInvocation {
  readonly entry: string;
  readonly signalTarget: 'group' | 'leader';
  readonly cwdDescriptor?: number;
  /** True when `entry` is an already-compiled executable rather than a JS/TS module run by the host runtime. */
  readonly compiled?: boolean;
}

export interface OwnerLossGuardLaunch {
  readonly command: [string, ...string[]];
  readonly env: Record<string, string>;
}

export interface ParsedOwnerLossGuardArgs {
  readonly signalTarget: string | undefined;
  readonly cwdDescriptor: number | undefined;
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
  const own = [
    OWNER_LOSS_GUARD_FLAG,
    guard.signalTarget,
    ...(guard.cwdDescriptor === undefined ? [] : ['--stitchkit-cwd-fd', '4']),
  ];
  if (guard.compiled) return [guard.entry, ...own, executable, ...args];
  return packageSelfCommand(
    guard.entry,
    [...own, executable, ...args],
    serviceProgram('guard'),
  );
}

/** The argv of the guard and an environment that acts on the command and not on the guard. */
export function prepareOwnerLossGuardLaunch(
  guard: OwnerLossGuardInvocation,
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv | undefined,
): OwnerLossGuardLaunch {
  return {
    command: ownerLossGuardCommand(guard, executable, args),
    env: carryEnv(guard.compiled ? undefined : guard.entry, env),
  };
}

/** Parse the arguments following {@link OWNER_LOSS_GUARD_FLAG}. */
export function parseOwnerLossGuardArgs(
  argv: readonly string[],
): ParsedOwnerLossGuardArgs {
  const [signalTarget, ...rest] = argv;
  if (rest[0] !== '--stitchkit-cwd-fd')
    return {
      signalTarget,
      cwdDescriptor: undefined,
      executable: rest[0],
      args: rest.slice(1),
    };
  if (rest[1] !== '4') throw new Error('Invalid command directory descriptor');
  return { signalTarget, cwdDescriptor: 4, executable: rest[2], args: rest.slice(3) };
}
