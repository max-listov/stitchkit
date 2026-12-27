import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  abortReason,
  raceAbort,
  withLinkedAbortSignals,
} from '../../internal/abort-race';
import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { SandboxError } from './sandbox-contract';
import {
  isWithinDir,
  matchesProtected,
  type NormalizedPolicyRules,
  runWorkspaceSecurityScan,
  safeResolveForProtectedCheck,
  type WorkspaceSecurityScan,
} from './sandbox-path-scan';
import { resolveRealOrAncestor } from './sandbox-process-spec';

/** Directory names treated as private by default in workspace path policies. */
export const DEFAULT_PRIVATE_DIRECTORIES: readonly string[] = [
  '.git',
  '.ssh',
  '.aws',
  '.azure',
  '.kube',
  '.gnupg',
];

/** Exact filenames treated as private by default in workspace path policies. */
export const DEFAULT_PRIVATE_FILES: readonly string[] = [
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.envrc',
  'credentials.json',
  'credentials',
  'auth.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
];

/** Filename suffixes treated as private key material by default. */
export const DEFAULT_PRIVATE_SUFFIXES: readonly string[] = [
  '.pem',
  '.p12',
  '.pfx',
  '.key',
];

/** Public `.env.*` template filenames that are NOT treated as secrets. */
export const DEFAULT_PUBLIC_ENV_TEMPLATES: readonly string[] = [
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
];

const DEFAULT_SCAN_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_SCAN_ENTRIES = 1_000_000;

export interface WorkspacePathPolicyConfig {
  /** Absolute path to the workspace root. */
  workspace: string;
  /** Application-defined private host paths (files or directories) always denied. */
  protectedPaths?: readonly string[];
  /** Additional read-only roots (for example dependency caches) whose inodes cannot be written. */
  readOnlyRoots?: readonly string[];
  /** Override default private directory names. */
  privateDirectories?: readonly string[];
  /** Override default private filenames. */
  privateFiles?: readonly string[];
  /** Override default private filename suffixes. */
  privateSuffixes?: readonly string[];
  /** Application-defined relative subtrees denied anywhere (for example `'.config/my-app'`). */
  privateSubtrees?: readonly string[];
  /** Override default public `.env.*` template names exempted from `.env.*` hiding. */
  publicEnvTemplates?: readonly string[];
  /** Fresh inventory scan deadline in milliseconds. Defaults to `30_000`. */
  scanTimeoutMs?: number;
  /** Maximum filesystem entries visited per scan. Defaults to `1_000_000`. */
  maxScanEntries?: number;
}

/**
 * Shared path admission policy for both file coding tools (`authorizePath`) and
 * OS-sandboxed command execution (`scanSecurityPaths`).
 */
export interface WorkspacePathPolicy {
  readonly workspace: string;
  readonly protectedPaths: readonly string[];
  readonly readOnlyRoots: readonly string[];
  /** Lexical and canonical check against explicit protected paths and private name rules. */
  isProtectedPath(targetPath: string): boolean;
  /** Fresh per-call scan returning concrete `denyRead` and `denyWrite` paths including hardlink aliases. */
  scanSecurityPaths(options?: {
    signal?: AbortSignal;
    candidate?: string;
    extraRoots?: readonly string[];
    extraReadOnlyRoots?: readonly string[];
  }): Promise<WorkspaceSecurityScan>;
  /** Resolve and verify `requestedPath` stays inside the workspace and outside protected paths/inodes. */
  assertInsideWorkspace(
    requestedPath: string,
    options?: { access?: 'read' | 'write'; signal?: AbortSignal },
  ): Promise<string>;
  /** Direct callback compatible with `AgentCodingToolConfig.authorizePath` and `AgentFileCheckpointsConfig.authorizePath`. */
  authorizePath(input: { path: string; access?: 'read' | 'write' }): Promise<boolean>;
}

/**
 * Create a single workspace path policy shared between file tools (`authorizePath`)
 * and OS-sandboxed command execution (`scanSecurityPaths`).
 */
export function createWorkspacePathPolicy(
  config: WorkspacePathPolicyConfig,
): WorkspacePathPolicy {
  if (!path.isAbsolute(config.workspace)) {
    throw new Error('WorkspacePathPolicy workspace must be an absolute path');
  }
  const scanTimeoutMs = config.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
  const maxScanEntries = config.maxScanEntries ?? DEFAULT_MAX_SCAN_ENTRIES;
  assertTimerMs('scanTimeoutMs', scanTimeoutMs, { absent: 'refused' });
  assertPositiveSafeInteger('maxScanEntries', maxScanEntries);

  const protectedPaths = [...(config.protectedPaths ?? [])];
  const readOnlyRoots = [...(config.readOnlyRoots ?? [])];
  const normalizedProtected = [
    ...new Set(
      protectedPaths.flatMap((entry) => [
        path.resolve(entry),
        safeResolveForProtectedCheck(entry),
      ]),
    ),
  ];

  const rules: NormalizedPolicyRules = {
    workspace: config.workspace,
    protectedPaths,
    normalizedProtected,
    readOnlyRoots,
    privateDirectories: new Set(
      (config.privateDirectories ?? DEFAULT_PRIVATE_DIRECTORIES).map((s) =>
        s.toLowerCase(),
      ),
    ),
    privateFiles: new Set(
      (config.privateFiles ?? DEFAULT_PRIVATE_FILES).map((s) => s.toLowerCase()),
    ),
    privateSuffixes: (config.privateSuffixes ?? DEFAULT_PRIVATE_SUFFIXES).map((s) =>
      s.toLowerCase(),
    ),
    privateSubtrees: (config.privateSubtrees ?? [])
      .map((subtree) =>
        subtree
          .replaceAll('\\', '/')
          .replace(/\/+/g, '/')
          .replace(/^\/+|\/+$/g, '')
          .toLowerCase(),
      )
      .filter((s) => s.length > 0),
    publicEnvTemplates: new Set(
      (config.publicEnvTemplates ?? DEFAULT_PUBLIC_ENV_TEMPLATES).map((s) =>
        s.toLowerCase(),
      ),
    ),
    scanTimeoutMs,
    maxScanEntries,
    caseInsensitivePaths: process.platform === 'darwin',
  };

  const isProtectedPath = (targetPath: string): boolean =>
    matchesProtected(rules, path.resolve(targetPath), true) ||
    matchesProtected(rules, safeResolveForProtectedCheck(targetPath), true);

  const scanSecurityPaths = async (options?: {
    signal?: AbortSignal;
    candidate?: string;
    extraRoots?: readonly string[];
    extraReadOnlyRoots?: readonly string[];
  }): Promise<WorkspaceSecurityScan> => {
    const deadline = AbortSignal.timeout(rules.scanTimeoutMs);
    if (options?.signal?.aborted) throw abortReason(options.signal);
    if (deadline.aborted) {
      throw new SandboxError(
        'SANDBOX_LIMIT',
        `Workspace security inventory timed out after ${rules.scanTimeoutMs} ms`,
      );
    }
    try {
      return await withLinkedAbortSignals(options?.signal, deadline, (inspection) =>
        raceAbort(runWorkspaceSecurityScan(rules, inspection, options), inspection),
      );
    } catch (error) {
      if (deadline.aborted && !options?.signal?.aborted) {
        throw new SandboxError(
          'SANDBOX_LIMIT',
          `Workspace security inventory timed out after ${rules.scanTimeoutMs} ms`,
          { cause: error },
        );
      }
      if (options?.signal?.aborted) throw abortReason(options.signal);
      if (error instanceof SandboxError) throw error;
      throw new SandboxError(
        'SANDBOX_PATH',
        `Workspace security inventory failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  };

  const assertInsideWorkspace = async (
    requestedPath: string,
    options?: { access?: 'read' | 'write'; signal?: AbortSignal },
  ): Promise<string> => {
    options?.signal?.throwIfAborted();
    const workspace = realpathSync(rules.workspace);
    const target = path.resolve(workspace, requestedPath);
    if (!isWithinDir(workspace, target, false)) {
      throw new SandboxError(
        'SANDBOX_PATH',
        `Path escapes workspace root: ${requestedPath}`,
      );
    }
    if (isProtectedPath(target)) {
      throw new SandboxError('SANDBOX_PATH', `Path is protected: ${requestedPath}`);
    }
    // Fail closed on dangling symlinks, loops, or unreadable ancestors.
    let real: string;
    try {
      real = resolveRealOrAncestor(target);
    } catch (error) {
      throw new SandboxError(
        'SANDBOX_PATH',
        `Path cannot be resolved safely: ${requestedPath}`,
        { cause: error },
      );
    }
    if (!isWithinDir(workspace, real, false)) {
      throw new SandboxError(
        'SANDBOX_PATH',
        `Resolved path escapes workspace root: ${requestedPath}`,
      );
    }
    if (isProtectedPath(real)) {
      throw new SandboxError(
        'SANDBOX_PATH',
        `Resolved path is protected: ${requestedPath}`,
      );
    }
    if (existsSync(real)) {
      const info = statSync(real);
      if (info.isFile() && info.nlink > 1) {
        const scan = await scanSecurityPaths({
          ...(options?.signal && { signal: options.signal }),
          candidate: real,
        });
        const list = options?.access === 'write' ? scan.denyWrite : scan.denyRead;
        if (list.includes(real)) {
          throw new SandboxError(
            'SANDBOX_PATH',
            `Hardlink alias to protected path is denied: ${requestedPath}`,
          );
        }
      }
    }
    return real;
  };

  return {
    workspace: config.workspace,
    protectedPaths,
    readOnlyRoots,
    isProtectedPath,
    scanSecurityPaths,
    assertInsideWorkspace,
    async authorizePath(input) {
      try {
        await assertInsideWorkspace(
          input.path,
          input.access ? { access: input.access } : undefined,
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}
