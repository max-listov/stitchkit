import { lstatSync, realpathSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { errnoOf } from '../../internal/errno';
import { SandboxError } from './sandbox-contract';
import {
  normalizeAbsolute,
  type ProcessSandboxCommandSpec,
  type ProcessSandboxSpec,
  ProcessSandboxSpecSchema,
  resolveProcessSandboxEnv,
} from './sandbox-process-spec';

/** Default path to Bubblewrap on Linux. */
export const DEFAULT_BWRAP_EXECUTABLE = '/usr/bin/bwrap';

const DEFAULT_SYSTEM_ROOTS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc'] as const;

const DEFAULT_SYSTEM_BIND_MOUNTS: ReadonlyArray<
  readonly [flag: '--ro-bind' | '--ro-bind-try', path: string, defaultIsDir: boolean]
> = [
  ['--ro-bind', '/usr', true],
  ['--ro-bind', '/lib', true],
  ['--ro-bind-try', '/lib64', true],
  ['--ro-bind-try', '/etc/ssl', true],
  ['--ro-bind-try', '/etc/ca-certificates', true],
  ['--ro-bind-try', '/etc/ld.so.cache', false],
];

const DEFAULT_SYSTEM_SYMLINKS: ReadonlyArray<
  readonly [target: string, linkPath: string, hostRoot: string]
> = [
  ['usr/bin', '/bin', '/usr/bin'],
  ['usr/sbin', '/sbin', '/usr/sbin'],
];

const DEFAULT_NETWORK_ETC_MOUNTS = [
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/nsswitch.conf',
] as const;

interface HostMount {
  readonly mountPath: string;
  readonly realRoot: string;
  readonly isDirectory: boolean;
}

function isAbsentErrno(error: unknown): boolean {
  const code = errnoOf(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function sandboxUnavailable(context: string, error: unknown): SandboxError {
  const detail = error instanceof Error ? error.message : String(error);
  return new SandboxError('SANDBOX_UNAVAILABLE', `${context}: ${detail}`, { cause: error });
}

function relativeIfUnder(target: string, root: string): string | undefined {
  if (target === root) return '';
  if (root === '/') return target.slice(1);
  return target.startsWith(`${root}/`) ? target.slice(root.length + 1) : undefined;
}

function pathCoveredByAny(target: string, roots: readonly string[]): boolean {
  const normalizedTarget = normalizeAbsolute(target);
  return roots.some(
    (root) => relativeIfUnder(normalizedTarget, normalizeAbsolute(root)) !== undefined,
  );
}

function collectMountedRoots(spec: ProcessSandboxSpec): string[] {
  return [
    ...(spec.systemReadOnlyPaths ?? DEFAULT_SYSTEM_ROOTS),
    spec.workspace,
    ...(spec.writableDirs ?? []),
    ...(spec.readOnlyPaths ?? []),
    ...(spec.privateTmpDir !== undefined ? [spec.privateTmpDir] : []),
  ];
}

function tryResolveMountRoot(
  rawPath: string,
  defaultIsDirectory: boolean,
  optional: boolean,
): { readonly realRoot: string; readonly isDirectory: boolean } | undefined {
  const normalized = normalizeAbsolute(rawPath);
  let cursor = normalized;
  const tail: string[] = [];
  for (;;) {
    try {
      const resolved = normalizeAbsolute(realpathSync(cursor));
      if (tail.length === 0) {
        return { realRoot: resolved, isDirectory: statSync(resolved).isDirectory() };
      }
      return {
        realRoot: normalizeAbsolute(posix.join(resolved, ...tail.reverse())),
        isDirectory: defaultIsDirectory,
      };
    } catch (error) {
      if (!isAbsentErrno(error)) {
        throw sandboxUnavailable(
          `Failed to resolve Linux sandbox mount path "${rawPath}"`,
          error,
        );
      }
      if (optional && tail.length === 0) return undefined;
      const parent = posix.dirname(cursor);
      if (parent === cursor) return { realRoot: normalized, isDirectory: defaultIsDirectory };
      tail.push(posix.basename(cursor));
      cursor = parent;
    }
  }
}

function collectHostMounts(spec: ProcessSandboxSpec, network: 'allow' | 'deny'): HostMount[] {
  const mounts: HostMount[] = [];
  const addMount = (
    hostPath: string,
    mountPath: string,
    defaultIsDirectory: boolean,
    optional: boolean,
  ): void => {
    const resolved = tryResolveMountRoot(hostPath, defaultIsDirectory, optional);
    if (resolved !== undefined) {
      mounts.push({
        mountPath: normalizeAbsolute(mountPath),
        realRoot: resolved.realRoot,
        isDirectory: resolved.isDirectory,
      });
    }
  };

  if (spec.systemReadOnlyPaths !== undefined) {
    for (const systemPath of spec.systemReadOnlyPaths)
      addMount(systemPath, systemPath, true, false);
  } else {
    for (const [, path, isDir] of DEFAULT_SYSTEM_BIND_MOUNTS)
      addMount(path, path, isDir, true);
    for (const [, linkPath, hostRoot] of DEFAULT_SYSTEM_SYMLINKS)
      addMount(hostRoot, linkPath, true, true);
    if (network === 'allow') {
      for (const path of DEFAULT_NETWORK_ETC_MOUNTS) addMount(path, path, false, true);
    }
  }

  addMount(spec.workspace, spec.workspace, true, false);
  for (const roPath of spec.readOnlyPaths ?? []) addMount(roPath, roPath, true, false);
  for (const rwDir of spec.writableDirs ?? []) addMount(rwDir, rwDir, true, false);
  if (spec.privateTmpDir !== undefined)
    addMount(spec.privateTmpDir, spec.privateTmpDir, true, false);
  for (const sock of spec.unixSockets ?? []) {
    addMount(sock.hostPath, sock.mountPath ?? sock.hostPath, false, false);
  }
  return mounts;
}

function resolveDenyPathTarget(
  denied: string,
): { readonly realDenied: string; readonly isDir: boolean } | undefined {
  const normalizedDenied = normalizeAbsolute(denied);
  try {
    lstatSync(normalizedDenied);
  } catch (error) {
    if (isAbsentErrno(error)) return undefined;
    throw sandboxUnavailable(`Failed to inspect Linux sandbox denyPath "${denied}"`, error);
  }

  let realDenied: string;
  try {
    realDenied = normalizeAbsolute(realpathSync(normalizedDenied));
  } catch (error) {
    throw sandboxUnavailable(`Failed to resolve Linux sandbox denyPath "${denied}"`, error);
  }

  try {
    return { realDenied, isDir: statSync(realDenied).isDirectory() };
  } catch (error) {
    throw sandboxUnavailable(
      `Failed to stat resolved Linux sandbox denyPath "${denied}" -> "${realDenied}"`,
      error,
    );
  }
}

function appendDenyMasks(
  args: string[],
  denyPaths: readonly string[],
  hostMounts: readonly HostMount[],
): void {
  const masks = new Map<string, boolean>();
  const recordMask = (maskPath: string, isDir: boolean): void => {
    const normalized = normalizeAbsolute(maskPath);
    masks.set(normalized, (masks.get(normalized) ?? false) || isDir);
  };

  for (const denied of denyPaths) {
    const target = resolveDenyPathTarget(denied);
    if (target === undefined) continue;
    const { realDenied, isDir } = target;
    for (const mount of hostMounts) {
      const relInsideMount = relativeIfUnder(realDenied, mount.realRoot);
      if (relInsideMount !== undefined) {
        recordMask(
          relInsideMount.length === 0
            ? mount.mountPath
            : posix.join(mount.mountPath, relInsideMount),
          isDir,
        );
        continue;
      }
      if (!isDir) continue;
      const mountUnderDenied = relativeIfUnder(mount.realRoot, realDenied);
      const mountPathUnderDenied = relativeIfUnder(mount.mountPath, realDenied);
      if (
        (mountUnderDenied !== undefined && mountUnderDenied.length > 0) ||
        (mountPathUnderDenied !== undefined && mountPathUnderDenied.length > 0)
      ) {
        recordMask(mount.mountPath, mount.isDirectory);
      }
    }
  }

  const sortedMasks = [...masks.entries()].sort(([a], [b]) =>
    a.length !== b.length ? a.length - b.length : a.localeCompare(b),
  );
  const emittedTmpfsDirs: string[] = [];
  for (const [maskPath, isDir] of sortedMasks) {
    if (emittedTmpfsDirs.some((dir) => relativeIfUnder(maskPath, dir) !== undefined)) continue;
    if (isDir) {
      args.push('--tmpfs', maskPath);
      emittedTmpfsDirs.push(maskPath);
    } else {
      args.push('--ro-bind', '/dev/null', maskPath);
    }
  }
}

function appendSystemMounts(
  args: string[],
  spec: ProcessSandboxSpec,
  network: 'allow' | 'deny',
): void {
  if (spec.systemReadOnlyPaths !== undefined) {
    for (const systemPath of spec.systemReadOnlyPaths)
      args.push('--ro-bind', systemPath, systemPath);
    return;
  }
  for (const [flag, path] of DEFAULT_SYSTEM_BIND_MOUNTS) args.push(flag, path, path);
  for (const [target, linkPath] of DEFAULT_SYSTEM_SYMLINKS)
    args.push('--symlink', target, linkPath);
  if (network === 'allow') {
    for (const path of DEFAULT_NETWORK_ETC_MOUNTS) args.push('--ro-bind-try', path, path);
  }
}

/** Build the Bubblewrap CLI arguments for a long-lived streaming process. */
export function buildLinuxBubblewrapArgs(
  rawSpec: ProcessSandboxSpec,
  command: ProcessSandboxCommandSpec,
): string[] {
  const spec = ProcessSandboxSpecSchema.parse(rawSpec);
  const network = spec.network ?? 'deny';
  const args: string[] = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
  ];
  if (network === 'allow') args.push('--share-net');

  appendSystemMounts(args, spec, network);

  // Mount virtual filesystems and a private /tmp BEFORE real-path workspace/allowlist mounts
  // so workspaces under /tmp remain accessible while sibling directories under /tmp stay hidden.
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');

  const systemRoots = spec.systemReadOnlyPaths ?? DEFAULT_SYSTEM_ROOTS;
  const mountedRoots = collectMountedRoots(spec);

  // Mount an isolated tmpfs homeDir BEFORE workspace and allowlist binds so an ancestor
  // homeDir hides host siblings without masking child workspace or allowlisted mounts.
  const homeDir = spec.homeDir;
  const virtualAndSystemRoots = [...systemRoots, '/proc', '/dev', '/tmp'];
  if (
    homeDir !== undefined &&
    !pathCoveredByAny(homeDir, mountedRoots) &&
    !virtualAndSystemRoots.some((root) => pathCoveredByAny(root, [homeDir]))
  ) {
    args.push('--tmpfs', homeDir);
  }

  args.push(
    spec.profile === 'workspace-strict' ? '--bind' : '--ro-bind',
    spec.workspace,
    spec.workspace,
  );
  for (const roPath of spec.readOnlyPaths ?? []) args.push('--ro-bind', roPath, roPath);
  for (const rwDir of spec.writableDirs ?? []) args.push('--bind', rwDir, rwDir);
  if (spec.privateTmpDir !== undefined)
    args.push('--bind', spec.privateTmpDir, spec.privateTmpDir);
  for (const sock of spec.unixSockets ?? []) {
    args.push('--bind', sock.hostPath, sock.mountPath ?? sock.hostPath);
  }

  // Apply explicit denyPaths last so files/sockets/directories inside mounted trees are masked
  // across symlinked mounts, symlinked deny paths, and ancestor directories.
  if (spec.denyPaths !== undefined && spec.denyPaths.length > 0) {
    appendDenyMasks(args, spec.denyPaths, collectHostMounts(spec, network));
  }

  const allMountedRoots = homeDir !== undefined ? [...mountedRoots, homeDir] : mountedRoots;
  const resolvedEnv = resolveProcessSandboxEnv(spec, command.env);
  args.push('--clearenv');
  for (const [key, value] of Object.entries(resolvedEnv)) args.push('--setenv', key, value);

  const sandboxCwd = resolveLinuxSandboxCwd(spec.workspace, command.cwd, allMountedRoots);
  args.push('--chdir', sandboxCwd, '--', command.executable, ...command.args);
  return args;
}

function resolveLinuxSandboxCwd(
  workspace: string,
  requestedCwd: string,
  mountedRoots: readonly string[],
): string {
  return normalizeAbsolute(requestedCwd) === '/tmp' ||
    pathCoveredByAny(requestedCwd, mountedRoots)
    ? requestedCwd
    : workspace;
}

/** Build the Linux Bubblewrap wrapped command for a long-lived process. */
export function buildLinuxBubblewrapCommand(
  spec: ProcessSandboxSpec,
  command: ProcessSandboxCommandSpec,
): ProcessSandboxCommandSpec {
  const parsed = ProcessSandboxSpecSchema.parse(spec);
  const executable = parsed.bwrapExecutable ?? DEFAULT_BWRAP_EXECUTABLE;
  const args = buildLinuxBubblewrapArgs(parsed, command);
  const mountedRoots = collectMountedRoots(parsed);
  const allMountedRoots =
    parsed.homeDir !== undefined ? [...mountedRoots, parsed.homeDir] : mountedRoots;
  const sandboxCwd = resolveLinuxSandboxCwd(parsed.workspace, command.cwd, allMountedRoots);
  // Child environment is passed exclusively via `--clearenv` + `--setenv` inside `bwrap`.
  return { executable, args, cwd: sandboxCwd, env: {} };
}
