import { existsSync, lstatSync, readlinkSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { errnoOf } from '../../internal/errno';
import { BUBBLEWRAP_ISOLATION_ARGS } from './sandbox-bubblewrap-args';
import { SandboxError } from './sandbox-contract';
import {
  normalizeAbsolute,
  type ProcessSandboxCommandSpec,
  type ProcessSandboxSpec,
  ProcessSandboxSpecSchema,
  resolveProcessSandboxEnv,
  resolveRealOrAncestor,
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

function sandboxUnavailable(context: string, error: unknown): SandboxError {
  const detail = error instanceof Error ? error.message : String(error);
  return new SandboxError('SANDBOX_UNAVAILABLE', `${context}: ${detail}`, {
    cause: error,
  });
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

/**
 * The host path a mount source binds when Bubblewrap starts. An `optional` system mount
 * (`--ro-bind-try`) whose leaf is a dangling symlink — an `/etc/resolv.conf` pointing at a stopped
 * resolver — binds the symlink's target if it appears before start, so it resolves to where that
 * target would be. Every other path resolves like a denyPath (`resolveRealOrAncestor`): a
 * genuinely absent entry through its deepest existing ancestor, and an entry that exists but cannot
 * be resolved fails closed.
 */
function resolveMountSource(rawPath: string, optional: boolean): string {
  const normalized = normalizeAbsolute(rawPath);
  if (optional) {
    let leaf: ReturnType<typeof lstatSync> | undefined;
    try {
      leaf = lstatSync(normalized);
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') {
        throw sandboxUnavailable(
          `Failed to resolve Linux sandbox mount path "${rawPath}"`,
          error,
        );
      }
    }
    if (leaf?.isSymbolicLink() === true && !existsSync(normalized)) {
      let target: string;
      try {
        target = readlinkSync(normalized);
      } catch (error) {
        throw sandboxUnavailable(
          `Failed to resolve Linux sandbox mount path "${rawPath}"`,
          error,
        );
      }
      // `..` in a relative target collapses lexically only against a real (symlink-free) parent.
      const realParent = resolveRealOrAncestor(posix.dirname(normalized));
      return resolveRealOrAncestor(posix.resolve(realParent, target));
    }
  }
  return resolveRealOrAncestor(normalized);
}

function resolveMountRoot(
  rawPath: string,
  defaultIsDirectory: boolean,
  optional: boolean,
): { readonly realRoot: string; readonly isDirectory: boolean } {
  const realRoot = resolveMountSource(rawPath, optional);
  try {
    return { realRoot, isDirectory: statSync(realRoot).isDirectory() };
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') {
      throw sandboxUnavailable(
        `Failed to resolve Linux sandbox mount path "${rawPath}"`,
        error,
      );
    }
    // Absent at plan time: an optional mount may still appear before Bubblewrap starts, so it
    // stays in the plan and a covering denyPath masks it.
    return { realRoot, isDirectory: defaultIsDirectory };
  }
}

function collectHostMounts(
  spec: ProcessSandboxSpec,
  network: 'allow' | 'deny',
): HostMount[] {
  const mounts: HostMount[] = [];
  const addMount = (
    hostPath: string,
    mountPath: string,
    defaultIsDirectory: boolean,
    optional: boolean,
  ): void => {
    const resolved = resolveMountRoot(hostPath, defaultIsDirectory, optional);
    mounts.push({
      mountPath: normalizeAbsolute(mountPath),
      realRoot: resolved.realRoot,
      isDirectory: resolved.isDirectory,
    });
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

function mountCoveredByDeny(mount: HostMount, realDenied: string): boolean {
  return (
    relativeIfUnder(mount.realRoot, realDenied) !== undefined ||
    relativeIfUnder(mount.mountPath, realDenied) !== undefined
  );
}

/**
 * Decide which host-backed mounts `denyPaths` replace with a mask. A mask is mounted only where
 * a whole host mount would have been, so its mount point is a directory entry the sandbox owns:
 * renaming or creating files on the host cannot detach it. A denyPath strictly inside a mounted
 * host directory has no such mount point — a Bubblewrap mask there binds to the host directory
 * entry present at start, which a host rename over it or a later create would bypass — so it is
 * refused instead of being masked best-effort.
 */
interface PlannedDenyMasks {
  readonly wholeMountMasks: ReadonlyMap<string, boolean>;
  readonly inMountMasks: readonly {
    readonly mountPath: string;
    readonly isDirectory: boolean;
  }[];
}

function planDenyMasks(
  denyPaths: readonly string[],
  hostMounts: readonly HostMount[],
  inMountDenyPolicy: 'refuse' | 'mask',
): PlannedDenyMasks {
  // A path that does not exist yet resolves through its deepest existing ancestor, because a file
  // created there after start must stay denied too; an unresolvable entry fails closed.
  const resolvedDenies = denyPaths.map((denied) => ({
    denied,
    realDenied: resolveRealOrAncestor(denied),
  }));
  const masks = new Map<string, boolean>();
  for (const { realDenied } of resolvedDenies) {
    for (const mount of hostMounts) {
      if (mountCoveredByDeny(mount, realDenied)) {
        masks.set(mount.mountPath, mount.isDirectory);
      }
    }
  }
  const maskedDirs = [...masks.entries()]
    .filter(([, isDir]) => isDir)
    .map(([path]) => path);
  for (const mount of hostMounts) {
    if (maskedDirs.some((dir) => relativeIfUnder(mount.mountPath, dir) !== undefined)) {
      masks.set(mount.mountPath, mount.isDirectory);
    }
  }
  const inMountMap = new Map<string, boolean>();
  for (const { denied, realDenied } of resolvedDenies) {
    for (const mount of hostMounts) {
      if (!mount.isDirectory || masks.has(mount.mountPath)) continue;
      const relInsideMount = relativeIfUnder(realDenied, mount.realRoot);
      if (relInsideMount === undefined || relInsideMount.length === 0) continue;
      if (inMountDenyPolicy === 'refuse') {
        throw new SandboxError(
          'SANDBOX_UNAVAILABLE',
          `Linux sandbox cannot keep denyPath "${denied}" hidden: it resolves to "${realDenied}" ` +
            `inside the mounted host directory "${mount.mountPath}". A Bubblewrap mask there covers ` +
            'only the directory entry present at start, so a host rename over it or a file created ' +
            'there later would be readable. Move the path out of every mounted tree (workspace, ' +
            'readOnlyPaths, writableDirs, privateTmpDir, unixSockets, system roots) or deny the ' +
            'whole mounted path.',
        );
      }
      const targetMountPath = posix.join(mount.mountPath, relInsideMount);
      try {
        const entryStat = statSync(realDenied);
        inMountMap.set(targetMountPath, entryStat.isDirectory());
      } catch (error) {
        if (errnoOf(error) !== 'ENOENT') {
          throw sandboxUnavailable(
            `Failed to stat Linux in-mount denyPath "${denied}"`,
            error,
          );
        }
      }
    }
  }
  const sortedInMount = [...inMountMap.entries()]
    .sort(([a], [b]) => a.length - b.length || a.localeCompare(b))
    .map(([mountPath, isDirectory]) => ({ mountPath, isDirectory }));
  const prunedInMount: { readonly mountPath: string; readonly isDirectory: boolean }[] =
    [];
  for (const entry of sortedInMount) {
    const coveredByMaskedDir = prunedInMount.some(
      (parent) =>
        parent.isDirectory &&
        relativeIfUnder(entry.mountPath, parent.mountPath) !== undefined,
    );
    if (!coveredByMaskedDir) prunedInMount.push(entry);
  }
  return { wholeMountMasks: masks, inMountMasks: prunedInMount };
}

function pushBindOrMask(
  args: string[],
  masks: ReadonlyMap<string, boolean>,
  flag: string,
  source: string,
  dest: string,
): void {
  const isDirMask = masks.get(normalizeAbsolute(dest));
  if (isDirMask === undefined) args.push(flag, source, dest);
  else if (isDirMask) args.push('--tmpfs', dest);
  else args.push('--ro-bind', '/dev/null', dest);
}

function appendSystemMounts(
  args: string[],
  spec: ProcessSandboxSpec,
  network: 'allow' | 'deny',
  masks: ReadonlyMap<string, boolean>,
): void {
  if (spec.systemReadOnlyPaths !== undefined) {
    for (const systemPath of spec.systemReadOnlyPaths)
      pushBindOrMask(args, masks, '--ro-bind', systemPath, systemPath);
    return;
  }
  for (const [flag, path] of DEFAULT_SYSTEM_BIND_MOUNTS)
    pushBindOrMask(args, masks, flag, path, path);
  for (const [target, linkPath] of DEFAULT_SYSTEM_SYMLINKS)
    args.push('--symlink', target, linkPath);
  if (network === 'allow') {
    for (const path of DEFAULT_NETWORK_ETC_MOUNTS)
      pushBindOrMask(args, masks, '--ro-bind-try', path, path);
  }
}

function isPathCoveredByMasks(
  targetMountPath: string,
  planned: PlannedDenyMasks,
): boolean {
  for (const [maskedPath, isDir] of planned.wholeMountMasks) {
    if (maskedPath === targetMountPath) return true;
    if (isDir && relativeIfUnder(targetMountPath, maskedPath) !== undefined) return true;
  }
  return planned.inMountMasks.some(
    (mask) =>
      mask.mountPath === targetMountPath ||
      (mask.isDirectory &&
        relativeIfUnder(targetMountPath, mask.mountPath) !== undefined),
  );
}

function appendDenyWriteOverlays(
  args: string[],
  spec: ProcessSandboxSpec,
  planned: PlannedDenyMasks,
): void {
  if (!spec.denyWritePaths || spec.denyWritePaths.length === 0) return;
  const writableMounts = [
    ...(spec.profile === 'workspace-strict' ? [spec.workspace] : []),
    ...(spec.writableDirs ?? []),
    ...(spec.privateTmpDir !== undefined ? [spec.privateTmpDir] : []),
  ].map((raw) => ({
    mountPath: normalizeAbsolute(raw),
    realRoot: resolveRealOrAncestor(raw),
  }));
  const emitted = new Set<string>();
  for (const rawDeniedWrite of spec.denyWritePaths) {
    const realDenied = resolveRealOrAncestor(rawDeniedWrite);
    if (!existsSync(realDenied)) continue;
    for (const mount of writableMounts) {
      const relInside = relativeIfUnder(realDenied, mount.realRoot);
      if (relInside === undefined) continue;
      const targetMountPath =
        relInside.length === 0 ? mount.mountPath : posix.join(mount.mountPath, relInside);
      if (emitted.has(targetMountPath)) continue;
      if (isPathCoveredByMasks(targetMountPath, planned)) continue;
      emitted.add(targetMountPath);
      args.push('--ro-bind', realDenied, targetMountPath);
    }
  }
}

/** Build the Bubblewrap CLI arguments for a long-lived streaming process. */
export function buildLinuxBubblewrapArgs(
  rawSpec: ProcessSandboxSpec,
  command: ProcessSandboxCommandSpec,
): string[] {
  const spec = ProcessSandboxSpecSchema.parse(rawSpec);
  const network = spec.network ?? 'deny';
  const args: string[] = [...BUBBLEWRAP_ISOLATION_ARGS];
  if (network === 'allow') args.push('--share-net');

  const plannedDenies: PlannedDenyMasks =
    spec.denyPaths !== undefined && spec.denyPaths.length > 0
      ? planDenyMasks(
          spec.denyPaths,
          collectHostMounts(spec, network),
          spec.inMountDenyPolicy ?? 'refuse',
        )
      : { wholeMountMasks: new Map<string, boolean>(), inMountMasks: [] };
  const masks = plannedDenies.wholeMountMasks;
  appendSystemMounts(args, spec, network, masks);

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

  pushBindOrMask(
    args,
    masks,
    spec.profile === 'workspace-strict' ? '--bind' : '--ro-bind',
    spec.workspace,
    spec.workspace,
  );
  for (const roPath of spec.readOnlyPaths ?? [])
    pushBindOrMask(args, masks, '--ro-bind', roPath, roPath);
  for (const rwDir of spec.writableDirs ?? [])
    pushBindOrMask(args, masks, '--bind', rwDir, rwDir);
  if (spec.privateTmpDir !== undefined)
    pushBindOrMask(args, masks, '--bind', spec.privateTmpDir, spec.privateTmpDir);
  for (const sock of spec.unixSockets ?? []) {
    pushBindOrMask(args, masks, '--bind', sock.hostPath, sock.mountPath ?? sock.hostPath);
  }
  for (const entry of plannedDenies.inMountMasks) {
    if (entry.isDirectory) {
      args.push('--perms', '0000', '--tmpfs', entry.mountPath);
    } else {
      args.push('--ro-bind', '/dev/null', entry.mountPath);
    }
  }
  appendDenyWriteOverlays(args, spec, plannedDenies);

  const allMountedRoots =
    homeDir !== undefined ? [...mountedRoots, homeDir] : mountedRoots;
  const resolvedEnv = resolveProcessSandboxEnv(spec, command.env);
  args.push('--clearenv');
  for (const [key, value] of Object.entries(resolvedEnv))
    args.push('--setenv', key, value);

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
  const sandboxCwd = resolveLinuxSandboxCwd(
    parsed.workspace,
    command.cwd,
    allMountedRoots,
  );
  // Child environment is passed exclusively via `--clearenv` + `--setenv` inside `bwrap`.
  return { executable, args, cwd: sandboxCwd, env: {} };
}
