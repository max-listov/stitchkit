/**
 * Git-backed CLI source verification and shipping-input versioning for `stitchkit/cli/publish`.
 *
 * Versions derived from shipping inputs pair the declared `major.minor` series in the CLI package
 * manifest at `<commit>` with the full commit count touching `shippingPaths` up to `<commit>`.
 * Every git invocation runs through `runNativeCommand` with a declared-only environment so parent
 * hook variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`) cannot silently redirect checks.
 */

import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { parseJsonBytes } from '../../files/regular-file';
import { assertTimerMs } from '../../internal/deadline';
import { runNativeCommand } from '../../process/command';
import { PublicationVersionSchema } from './publication-contract';
import { withPublicationDeadline } from './publication-control';

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const MAX_GIT_OUTPUT_BYTES = 1024 * 1024;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const STRICT_SEMVER_CORE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const NON_NEGATIVE_INT_PATTERN = /^(0|[1-9]\d*)$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: explicitly refuses ASCII control chars in git paths
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const GLOB_CHAR_PATTERN = /[*?[\]]/;

const PackageSeriesSchema = z.object({
  version: z.string().regex(STRICT_SEMVER_CORE),
});

/** Options for {@link deriveCliVersionFromShippingInputs}. */
export interface CliShippingVersionOptions {
  /** Absolute path to the git repository root (worktree root or bare repository root). */
  readonly repository: string;
  /** Exact 40-lowercase-hex commit SHA whose shipping inputs determine the version. */
  readonly commit: string;
  /** Repository-relative POSIX path to the package manifest declaring `major.minor` (e.g. `'packages/cli/package.json'`). */
  readonly packageJsonPath: string;
  /** Non-empty list of repository-relative paths whose history determines the patch number. */
  readonly shippingPaths: readonly string[];
  /** End-to-end deadline across all git checks in milliseconds (default `30_000`). */
  readonly timeoutMs?: number;
  /** Optional cancellation signal bound to the git checks. */
  readonly signal?: AbortSignal;
}

/** Options for {@link cliShippingInputsChanged}. */
export interface CliShippingInputsChangedOptions {
  /** Absolute path to the git repository root (worktree root or bare repository root). */
  readonly repository: string;
  /** Earlier 40-lowercase-hex commit SHA. */
  readonly previousCommit: string;
  /** Later 40-lowercase-hex commit SHA. */
  readonly nextCommit: string;
  /** Non-empty list of repository-relative paths to compare between the two commits. */
  readonly shippingPaths: readonly string[];
  /** End-to-end deadline across all git checks in milliseconds (default `30_000`). */
  readonly timeoutMs?: number;
  /** Optional cancellation signal bound to the git checks. */
  readonly signal?: AbortSignal;
}

/** Options for {@link assertCleanCliSource}. */
export interface CleanCliSourceOptions {
  /** Absolute path to the git working tree root directory (bare repositories are refused). */
  readonly repository: string;
  /** When set, `HEAD` must resolve to this exact 40-lowercase-hex commit SHA. */
  readonly expectedCommit?: string;
  /**
   * When omitted, any untracked file in the worktree is refused. When set to a non-empty list
   * of repository-relative paths or `*` globs, untracked files are refused only under those
   * paths (allowing sibling runtime state outside shipping inputs).
   */
  readonly untrackedPaths?: readonly string[];
  /** When set, verifies `realpath(servingSource) === realpath(repository)`. */
  readonly servingSource?: string;
  /** End-to-end deadline across all git checks in milliseconds (default `30_000`). */
  readonly timeoutMs?: number;
  /** Optional cancellation signal bound to the git checks. */
  readonly signal?: AbortSignal;
}

function assertAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
    throw new TypeError(`${label} must be a non-empty absolute path`);
  }
  return value;
}

function assertCommitSha(value: unknown, label: string): string {
  if (typeof value !== 'string' || !COMMIT_SHA_PATTERN.test(value)) {
    throw new TypeError(`${label} must be 40 lowercase hex characters`);
  }
  return value;
}

function assertRelativeGitPath(
  value: unknown,
  label: string,
  options: { readonly allowGlob: boolean },
): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new TypeError(`${label} must be a non-empty trimmed repository-relative path`);
  }
  if (
    CONTROL_CHAR_PATTERN.test(value) ||
    value.startsWith('/') ||
    value.startsWith('-') ||
    value.includes(':') ||
    value.includes('\\') ||
    value.includes('//')
  ) {
    throw new TypeError(
      `${label} contains an unsafe git path or magic pathspec: ${value}`,
    );
  }
  if (!options.allowGlob && (value.endsWith('/') || GLOB_CHAR_PATTERN.test(value))) {
    throw new TypeError(
      `${label} must be a literal path without globs or trailing slash: ${value}`,
    );
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new TypeError(`${label} must not contain "." or ".." path segments: ${value}`);
  }
  return value;
}

function assertGitPathList(
  paths: unknown,
  label: string,
  options: { readonly allowGlob: boolean },
): readonly string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new TypeError(
      `${label} must be a non-empty array of repository-relative paths`,
    );
  }
  return paths.map((entry, index) =>
    assertRelativeGitPath(entry, `${label}[${index}]`, options),
  );
}

function gitCommandEnv(): Record<string, string> {
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
  if (typeof process.env.PATH === 'string' && process.env.PATH.length > 0) {
    env.PATH = process.env.PATH;
  }
  if (typeof process.env.HOME === 'string' && process.env.HOME.length > 0) {
    env.HOME = process.env.HOME;
  }
  return env;
}

const UTF8 = new TextDecoder();

async function runGit(
  repository: string,
  args: readonly string[],
  signal: AbortSignal,
  acceptedExitCodes: readonly number[] = [0],
): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly rawStdout: Uint8Array;
}> {
  const result = await runNativeCommand({
    executable: 'git',
    args: [...args],
    cwd: repository,
    envPolicy: 'declared-only',
    env: gitCommandEnv(),
    capture: true,
    maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
    signal,
  });
  const rawStdout = result.stdout ?? new Uint8Array(0);
  const stdout = UTF8.decode(rawStdout).replace(/\r?\n$/, '');
  if (result.exitCode === null || !acceptedExitCodes.includes(result.exitCode)) {
    const stderr = UTF8.decode(result.stderr ?? new Uint8Array(0)).trim();
    const detail = stderr || stdout.trim() || `signal ${result.signal ?? 'unknown'}`;
    throw new Error(
      `CLI source git ${args[0] ?? ''} failed (exit ${result.exitCode ?? 'null'}): ${detail}`,
    );
  }
  return { exitCode: result.exitCode, stdout, rawStdout };
}

async function assertWorktreeRoot(
  repository: string,
  signal: AbortSignal,
): Promise<string> {
  const inside = await runGit(repository, ['rev-parse', '--is-inside-work-tree'], signal);
  if (inside.stdout !== 'true') {
    throw new Error(`CLI repository is not a git working tree: ${repository}`);
  }
  const toplevel = await runGit(repository, ['rev-parse', '--show-toplevel'], signal);
  const [realRepo, realTop] = await Promise.all([
    realpath(repository),
    realpath(toplevel.stdout),
  ]);
  if (realRepo !== realTop) {
    throw new Error(
      `CLI repository must be the git repository root (${realTop}), received subdirectory ${realRepo}`,
    );
  }
  return realRepo;
}

async function assertGitRepositoryRoot(
  repository: string,
  signal: AbortSignal,
): Promise<string> {
  const inside = await runGit(repository, ['rev-parse', '--is-inside-work-tree'], signal);
  if (inside.stdout === 'true') {
    const toplevel = await runGit(repository, ['rev-parse', '--show-toplevel'], signal);
    const [realRepo, realTop] = await Promise.all([
      realpath(repository),
      realpath(toplevel.stdout),
    ]);
    if (realRepo !== realTop) {
      throw new Error(
        `CLI repository must be the git repository root (${realTop}), received subdirectory ${realRepo}`,
      );
    }
    return realRepo;
  }
  const bare = await runGit(repository, ['rev-parse', '--is-bare-repository'], signal);
  if (bare.stdout !== 'true') {
    throw new Error(
      `CLI repository must be a git worktree root or bare repository root: ${repository}`,
    );
  }
  const gitDir = await runGit(repository, ['rev-parse', '--absolute-git-dir'], signal);
  const [realRepo, realGitDir] = await Promise.all([
    realpath(repository),
    realpath(gitDir.stdout),
  ]);
  if (realRepo !== realGitDir) {
    throw new Error(
      `CLI repository must be the bare git repository root (${realGitDir}), received subdirectory ${realRepo}`,
    );
  }
  return realRepo;
}

async function assertExactCommit(
  repository: string,
  sha: string,
  label: string,
  signal: AbortSignal,
): Promise<string> {
  const commitRef = `${sha}^{commit}`;
  const verified = await runGit(repository, ['rev-parse', '--verify', commitRef], signal);
  if (verified.stdout !== sha) {
    throw new Error(
      `${label} (${sha}) is not a commit object (resolved to ${verified.stdout})`,
    );
  }
  return commitRef;
}

/**
 * Derive a CLI semver string from `<commit>`: `major.minor` from `packageJsonPath` at `<commit>`
 * paired with the full commit count touching `shippingPaths` up to `<commit>`. Accepts a git
 * worktree root or bare repository root; refuses shallow repositories, non-commit SHAs,
 * subdirectories and non-bare `.git` directories.
 */
export async function deriveCliVersionFromShippingInputs(
  options: CliShippingVersionOptions,
): Promise<string> {
  const repository = assertAbsolutePath(options.repository, 'repository');
  const commit = assertCommitSha(options.commit, 'commit');
  const packageJsonPath = assertRelativeGitPath(
    options.packageJsonPath,
    'packageJsonPath',
    {
      allowGlob: false,
    },
  );
  const shippingPaths = assertGitPathList(options.shippingPaths, 'shippingPaths', {
    allowGlob: false,
  });
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  assertTimerMs('timeoutMs', timeoutMs);

  return withPublicationDeadline(timeoutMs, options.signal, async (signal) => {
    await assertGitRepositoryRoot(repository, signal);
    const shallow = await runGit(
      repository,
      ['rev-parse', '--is-shallow-repository'],
      signal,
    );
    if (shallow.stdout !== 'false') {
      throw new Error(
        'CLI version requires the full git history of its shipping inputs (shallow repository refused)',
      );
    }
    const commitRef = await assertExactCommit(repository, commit, 'commit', signal);
    const packageFile = await runGit(
      repository,
      ['show', `${commitRef}:${packageJsonPath}`],
      signal,
    );
    const parsed = PackageSeriesSchema.parse(parseJsonBytes(packageFile.rawStdout));
    const [major, minor] = parsed.version.split('.');
    const count = await runGit(
      repository,
      ['rev-list', '--count', commitRef, '--', ...shippingPaths],
      signal,
    );
    if (
      !NON_NEGATIVE_INT_PATTERN.test(count.stdout) ||
      !Number.isSafeInteger(Number(count.stdout))
    ) {
      throw new Error(`Unexpected git rev-list count: ${count.stdout}`);
    }
    return PublicationVersionSchema.parse(`${major}.${minor}.${count.stdout}`);
  });
}

/**
 * Return `true` when any path in `shippingPaths` differs between `previousCommit` and
 * `nextCommit`. Accepts a git worktree root or bare repository root, refuses non-commit SHAs,
 * and uses `git diff --no-ext-diff --quiet`.
 */
export async function cliShippingInputsChanged(
  options: CliShippingInputsChangedOptions,
): Promise<boolean> {
  const repository = assertAbsolutePath(options.repository, 'repository');
  const previousCommit = assertCommitSha(options.previousCommit, 'previousCommit');
  const nextCommit = assertCommitSha(options.nextCommit, 'nextCommit');
  const shippingPaths = assertGitPathList(options.shippingPaths, 'shippingPaths', {
    allowGlob: false,
  });
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  assertTimerMs('timeoutMs', timeoutMs);

  return withPublicationDeadline(timeoutMs, options.signal, async (signal) => {
    await assertGitRepositoryRoot(repository, signal);
    const previousRef = await assertExactCommit(
      repository,
      previousCommit,
      'previousCommit',
      signal,
    );
    const nextRef = await assertExactCommit(repository, nextCommit, 'nextCommit', signal);
    const diff = await runGit(
      repository,
      ['diff', '--no-ext-diff', '--quiet', previousRef, nextRef, '--', ...shippingPaths],
      signal,
      [0, 1],
    );
    return diff.exitCode === 1;
  });
}

/**
 * Verify that `repository` is a clean git root matching `expectedCommit` (when set), with no
 * tracked changes, no disallowed untracked files, and optional `servingSource` realpath identity.
 * Returns the verified 40-lowercase-hex `HEAD` commit SHA.
 */
export async function assertCleanCliSource(
  options: CleanCliSourceOptions,
): Promise<string> {
  const repository = assertAbsolutePath(options.repository, 'repository');
  const expectedCommit =
    options.expectedCommit === undefined
      ? undefined
      : assertCommitSha(options.expectedCommit, 'expectedCommit');
  const untrackedPaths =
    options.untrackedPaths === undefined
      ? undefined
      : assertGitPathList(options.untrackedPaths, 'untrackedPaths', { allowGlob: true });
  const servingSource =
    options.servingSource === undefined
      ? undefined
      : assertAbsolutePath(options.servingSource, 'servingSource');
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  assertTimerMs('timeoutMs', timeoutMs);

  return withPublicationDeadline(timeoutMs, options.signal, async (signal) => {
    const realRepo = await assertWorktreeRoot(repository, signal);
    const headResult = await runGit(
      repository,
      ['rev-parse', '--verify', 'HEAD^{commit}'],
      signal,
    );
    const head = assertCommitSha(headResult.stdout, 'HEAD');
    if (expectedCommit !== undefined && head !== expectedCommit) {
      throw new Error(
        `CLI source HEAD (${head}) does not match expected commit ${expectedCommit}`,
      );
    }
    if (untrackedPaths === undefined) {
      const dirty = await runGit(
        repository,
        ['status', '--porcelain=v1', '--untracked-files=normal'],
        signal,
      );
      if (dirty.rawStdout.byteLength > 0) {
        throw new Error(
          `CLI publication requires a clean working tree:\n${dirty.stdout}`,
        );
      }
    } else {
      const tracked = await runGit(
        repository,
        ['status', '--porcelain=v1', '--untracked-files=no'],
        signal,
      );
      if (tracked.rawStdout.byteLength > 0) {
        throw new Error(`CLI source has tracked changes:\n${tracked.stdout}`);
      }
      const untracked = await runGit(
        repository,
        ['ls-files', '--others', '--exclude-standard', '--', ...untrackedPaths],
        signal,
      );
      if (untracked.rawStdout.byteLength > 0) {
        throw new Error(`CLI source has untracked shipping inputs:\n${untracked.stdout}`);
      }
    }
    if (servingSource !== undefined) {
      const realServing = await realpath(servingSource);
      if (realServing !== realRepo) {
        throw new Error(
          `CLI release source (${realRepo}) does not match serving source (${realServing})`,
        );
      }
    }
    return head;
  });
}
