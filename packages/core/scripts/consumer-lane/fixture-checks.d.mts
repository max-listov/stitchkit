export interface ConsumerLaneArgs {
  readonly containedFilesOnly: boolean;
  readonly nativeUIDOnly: boolean;
  readonly nativeOwnersOnly: boolean;
  readonly peerFloorOnly: boolean;
  readonly repeat: number;
}

export interface FixtureCheckResult {
  readonly failed: boolean;
  readonly unresolved: string[];
}

export interface TscFailureError {
  readonly code?: number | string | null;
  readonly signal?: string | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly message?: string;
}

export declare function resolveConsumerLaneConcurrency(
  cpus: number,
  envOverride?: string,
): number;

export declare function runBoundedPool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]>;

export declare function runAsync(
  cmd: string,
  args: readonly string[],
  cwd: string,
): Promise<string>;

export declare function formatTscFailure(err: TscFailureError, cwd: string): string;

export declare function tscAsync(
  cwd: string,
  extraArgs: readonly string[],
): Promise<string>;

export declare function parseConsumerLaneArgs(argv: readonly string[]): ConsumerLaneArgs;

export interface FixtureChecksContext {
  readonly fixtureDirectories?: Record<string, string>;
  readonly proofFixtures?: unknown;
  readonly narrowNative?: boolean;
  readonly containedFilesOnly?: boolean;
  readonly asyncStep: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  readonly runTsc?: (cwd: string, extraArgs: readonly string[]) => Promise<string>;
  readonly runCommand?: (
    cmd: string,
    args: readonly string[],
    cwd: string,
  ) => Promise<string>;
}

export declare function verifyContainedFilesFixture(
  ctx: FixtureChecksContext,
  dir: string,
): Promise<FixtureCheckResult>;

export declare function verifyFixtureInstallBoundaries(
  ctx: FixtureChecksContext,
  name: string,
  dir: string,
): Promise<boolean>;

export declare function verifyFixtureTypechecks(
  ctx: FixtureChecksContext,
  name: string,
  dir: string,
): Promise<FixtureCheckResult>;

export declare function verifyFixtureRuntime(
  ctx: FixtureChecksContext,
  name: string,
  dir: string,
): Promise<boolean>;

export declare function verifyFullFixtureExtras(
  ctx: FixtureChecksContext,
  dir: string,
): Promise<boolean>;

export declare function verifyMinimalFixtureExtras(
  ctx: FixtureChecksContext,
  dir: string,
): Promise<boolean>;

export declare function verifyNodeFixtureExtras(
  ctx: FixtureChecksContext,
  dir: string,
): Promise<boolean>;

export declare function verifyFixture(
  ctx: FixtureChecksContext,
  name: string,
): Promise<FixtureCheckResult>;
