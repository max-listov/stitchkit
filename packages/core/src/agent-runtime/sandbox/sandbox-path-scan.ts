import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SCAN_FS_OPS,
  runFsOrMissing,
  type WalkState,
  type WorkspaceScanFsOps,
  walkTrees,
} from './sandbox-path-walk';
import { resolveRealOrAncestor } from './sandbox-process-spec';

export interface NormalizedPolicyRules {
  readonly workspace: string;
  readonly protectedPaths: readonly string[];
  readonly normalizedProtected: readonly string[];
  readonly readOnlyRoots: readonly string[];
  readonly privateDirectories: ReadonlySet<string>;
  readonly privateFiles: ReadonlySet<string>;
  readonly privateSuffixes: readonly string[];
  readonly privateSubtrees: readonly string[];
  readonly publicEnvTemplates: ReadonlySet<string>;
  readonly scanTimeoutMs: number;
  readonly maxScanEntries: number;
  readonly caseInsensitivePaths: boolean;
}

export interface WorkspaceSecurityScan {
  readonly denyRead: readonly string[];
  readonly denyWrite: readonly string[];
}

export function safeResolveForProtectedCheck(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return resolveRealOrAncestor(abs);
  } catch {
    return abs;
  }
}

export function isWithinDir(
  root: string,
  candidate: string,
  caseInsensitive: boolean,
): boolean {
  if (!caseInsensitive) {
    return candidate === root || candidate.startsWith(`${root}${path.sep}`);
  }
  const lowerRoot = root.toLowerCase();
  const lowerCandidate = candidate.toLowerCase();
  return (
    lowerCandidate === lowerRoot || lowerCandidate.startsWith(`${lowerRoot}${path.sep}`)
  );
}

function matchesPrivateName(rules: NormalizedPolicyRules, targetPath: string): boolean {
  const parts = targetPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((part) => part.toLowerCase());
  const matchesPart = parts.some(
    (part) =>
      rules.privateDirectories.has(part) ||
      rules.privateFiles.has(part) ||
      part === '.env' ||
      (part.startsWith('.env.') && !rules.publicEnvTemplates.has(part)) ||
      rules.privateSuffixes.some((suffix) => part.endsWith(suffix)),
  );
  if (matchesPart) return true;
  if (rules.privateSubtrees.length === 0) return false;
  const joined = `/${parts.join('/')}/`;
  return rules.privateSubtrees.some((subtree) => joined.includes(`/${subtree}/`));
}

export function matchesProtected(
  rules: NormalizedPolicyRules,
  targetPath: string,
  includeExplicit: boolean,
): boolean {
  if (includeExplicit) {
    for (const candidate of rules.normalizedProtected) {
      if (isWithinDir(candidate, targetPath, rules.caseInsensitivePaths)) return true;
    }
  }
  return matchesPrivateName(rules, targetPath);
}

interface AliasLinkCounter {
  readonly nlink: number;
  seen: number;
}

function recordAliasCount(
  aliasCounts: Map<string, AliasLinkCounter>,
  key: string,
  nlink: number,
): void {
  const existing = aliasCounts.get(key);
  if (existing) {
    existing.seen += 1;
  } else {
    aliasCounts.set(key, { nlink, seen: 1 });
  }
}

function protectedBoundary(
  rules: NormalizedPolicyRules,
  root: string,
  entryPath: string,
): string {
  let boundary = entryPath;
  while (
    path.dirname(boundary) !== root &&
    matchesProtected(rules, path.dirname(boundary), true)
  ) {
    boundary = path.dirname(boundary);
  }
  return boundary;
}

async function scanReadableRoot(params: {
  readonly root: string;
  readonly isReadOnlyRoot: boolean;
  readonly readable: readonly string[];
  readonly rules: NormalizedPolicyRules;
  readonly state: WalkState;
  readonly hasCandidate: boolean;
  readonly denied: Set<string>;
  readonly protectedInodes: Set<string>;
  readonly readonlyInodes: Set<string>;
  readonly rootAliases: Map<string, string[]>;
  readonly aliasCounts: Map<string, AliasLinkCounter>;
}): Promise<void> {
  const {
    root,
    isReadOnlyRoot,
    readable,
    rules,
    state,
    hasCandidate,
    denied,
    protectedInodes,
    readonlyInodes,
    rootAliases,
    aliasCounts,
  } = params;
  const rootInfo = await runFsOrMissing(() => state.fsOps.stat(root), state.signal);
  if (!rootInfo?.isDirectory()) {
    if (rootInfo?.isFile() && rootInfo.nlink > 1) {
      const key = `${rootInfo.dev}:${rootInfo.ino}`;
      recordAliasCount(aliasCounts, key, rootInfo.nlink);
      if (isReadOnlyRoot) readonlyInodes.add(key);
    }
    return;
  }
  await walkTrees([root], state, {
    onDirectory: (dirPath) => {
      if (matchesProtected(rules, dirPath, true)) {
        denied.add(protectedBoundary(rules, root, dirPath));
      }
      return true;
    },
    onFile: (filePath, meta) => {
      const secret = matchesProtected(rules, filePath, true);
      if (meta.nlink > 1) {
        const inodeKey = `${meta.dev}:${meta.ino}`;
        recordAliasCount(aliasCounts, inodeKey, meta.nlink);
        if (secret) {
          denied.add(protectedBoundary(rules, root, filePath));
          protectedInodes.add(inodeKey);
          if (!hasCandidate) {
            rootAliases.set(inodeKey, [...(rootAliases.get(inodeKey) ?? []), filePath]);
          }
        } else {
          rootAliases.set(inodeKey, [...(rootAliases.get(inodeKey) ?? []), filePath]);
          if (isReadOnlyRoot) readonlyInodes.add(inodeKey);
        }
        return;
      }
      if (secret) denied.add(protectedBoundary(rules, root, filePath));
    },
    onSymlink: async (linkPath) => {
      if (!matchesProtected(rules, linkPath, true)) return;
      denied.add(protectedBoundary(rules, root, linkPath));
      const targetStat = await runFsOrMissing(
        () => state.fsOps.stat(linkPath),
        state.signal,
      );
      if (!targetStat) return;
      const targetReal = safeResolveForProtectedCheck(linkPath);
      if (readable.some((r) => isWithinDir(r, targetReal, false))) {
        denied.add(targetReal);
      }
      if (targetStat.isFile() && targetStat.nlink > 1) {
        protectedInodes.add(`${targetStat.dev}:${targetStat.ino}`);
      }
    },
    onOther: (entryPath) => {
      if (matchesProtected(rules, entryPath, true)) {
        denied.add(protectedBoundary(rules, root, entryPath));
      }
    },
  });
}

async function scanExternalProtectedPaths(params: {
  readonly rules: NormalizedPolicyRules;
  readonly readable: readonly string[];
  readonly state: WalkState;
  readonly remainingTargets: Set<string>;
  readonly denied: Set<string>;
  readonly protectedInodes: Set<string>;
}): Promise<void> {
  const { rules, readable, state, remainingTargets, denied, protectedInodes } = params;
  const externalDirs: string[] = [];
  for (const rawTarget of rules.protectedPaths) {
    denied.add(path.resolve(rawTarget));
    const info = await runFsOrMissing(() => state.fsOps.stat(rawTarget), state.signal);
    if (!info) continue;
    const real = safeResolveForProtectedCheck(rawTarget);
    denied.add(real);
    if (info.isFile() && info.nlink > 1) {
      const key = `${info.dev}:${info.ino}`;
      protectedInodes.add(key);
      remainingTargets.delete(key);
    } else if (
      info.isDirectory() &&
      remainingTargets.size > 0 &&
      !readable.some((root) => isWithinDir(root, real, false))
    ) {
      externalDirs.push(real);
    }
  }
  if (externalDirs.length === 0 || remainingTargets.size === 0) return;
  await walkTrees(
    externalDirs,
    state,
    {
      onDirectory: () => true,
      onFile: (_filePath, meta) => {
        if (meta.nlink <= 1) return;
        const key = `${meta.dev}:${meta.ino}`;
        if (remainingTargets.delete(key)) protectedInodes.add(key);
      },
      onSymlink: async (linkPath) => {
        if (remainingTargets.size === 0) return;
        const targetInfo = await runFsOrMissing(
          () => state.fsOps.stat(linkPath),
          state.signal,
        );
        if (targetInfo?.isFile() && targetInfo.nlink > 1) {
          const key = `${targetInfo.dev}:${targetInfo.ino}`;
          if (remainingTargets.delete(key)) protectedInodes.add(key);
        }
      },
    },
    () => remainingTargets.size === 0,
  );
}

export async function runWorkspaceSecurityScan(
  rules: NormalizedPolicyRules,
  signal: AbortSignal,
  options?: {
    candidate?: string;
    extraRoots?: readonly string[];
    extraReadOnlyRoots?: readonly string[];
    fsOps?: WorkspaceScanFsOps;
  },
): Promise<WorkspaceSecurityScan> {
  const fsOps = options?.fsOps ?? DEFAULT_SCAN_FS_OPS;
  const workspace = realpathSync(rules.workspace);
  const allReadOnly = [...rules.readOnlyRoots, ...(options?.extraReadOnlyRoots ?? [])];
  const readOnlyReal = allReadOnly
    .filter((root) => existsSync(root))
    .map((root) => realpathSync(root));
  const readOnlySet = new Set(readOnlyReal);
  const extraReal = (options?.extraRoots ?? [])
    .filter((root) => existsSync(root))
    .map((root) => realpathSync(root));
  const readable = [...new Set([workspace, ...extraReal, ...readOnlyReal])];
  const denied = new Set<string>();
  const protectedInodes = new Set<string>();
  const readonlyInodes = new Set<string>();
  const rootAliases = new Map<string, string[]>();
  const aliasCounts = new Map<string, AliasLinkCounter>();
  const state: WalkState = {
    visited: 0,
    maxEntries: rules.maxScanEntries,
    signal,
    fsOps,
  };

  for (const root of readable) {
    await scanReadableRoot({
      root,
      isReadOnlyRoot: readOnlySet.has(root) && root !== workspace,
      readable,
      rules,
      state,
      hasCandidate: Boolean(options?.candidate),
      denied,
      protectedInodes,
      readonlyInodes,
      rootAliases,
      aliasCounts,
    });
  }

  const candidateStat = options?.candidate
    ? await runFsOrMissing(() => fsOps.stat(options.candidate ?? ''), signal)
    : undefined;
  // Only hardlinked inodes with unaccounted links outside readable roots can possibly
  // alias an external protected path; internal-only hardlink pairs need zero external I/O.
  const remainingTargets = new Set<string>();
  if (options?.candidate) {
    if (candidateStat?.isFile() && candidateStat.nlink > 1) {
      const key = `${candidateStat.dev}:${candidateStat.ino}`;
      const seen = aliasCounts.get(key)?.seen ?? 0;
      if (!protectedInodes.has(key) && seen < candidateStat.nlink) {
        remainingTargets.add(key);
      }
    }
  } else {
    for (const [key, counter] of aliasCounts) {
      if (!protectedInodes.has(key) && counter.seen < counter.nlink) {
        remainingTargets.add(key);
      }
    }
  }

  await scanExternalProtectedPaths({
    rules,
    readable,
    state,
    remainingTargets,
    denied,
    protectedInodes,
  });

  for (const key of protectedInodes) {
    for (const alias of rootAliases.get(key) ?? []) denied.add(alias);
  }
  signal.throwIfAborted();
  const denyWrite = new Set(denied);
  if (options?.candidate && candidateStat) {
    const key = `${candidateStat.dev}:${candidateStat.ino}`;
    if (protectedInodes.has(key)) {
      denied.add(options.candidate);
      denyWrite.add(options.candidate);
    }
    if (readonlyInodes.has(key)) denyWrite.add(options.candidate);
  }
  for (const key of readonlyInodes) {
    for (const alias of rootAliases.get(key) ?? []) denyWrite.add(alias);
  }
  return { denyRead: [...denied], denyWrite: [...denyWrite] };
}
