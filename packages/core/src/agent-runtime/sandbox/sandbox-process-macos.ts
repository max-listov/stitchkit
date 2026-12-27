import { statSync } from 'node:fs';
import { posix } from 'node:path';
import { SandboxError } from './sandbox-contract';
import {
  normalizeAbsolute,
  type ProcessSandboxCommandSpec,
  type ProcessSandboxSpec,
  ProcessSandboxSpecSchema,
  resolveProcessSandboxEnv,
  resolveRealOrAncestor,
} from './sandbox-process-spec';

const DEFAULT_SANDBOX_EXEC = '/usr/bin/sandbox-exec';

const DEFAULT_MACOS_SYSTEM_READ_PATHS = [
  '/usr',
  '/bin',
  '/sbin',
  '/System',
  '/Library',
  '/dev',
  '/etc',
  '/private/etc',
  '/private/var/db/dyld',
  '/private/var/select',
  '/opt/homebrew',
] as const;

function escapeSeatbeltString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function uniqueVariants(targetPath: string): string[] {
  const raw = normalizeAbsolute(targetPath);
  const set = new Set<string>([raw]);
  const resolved = resolveRealOrAncestor(raw);
  if (resolved.length > 0) set.add(normalizeAbsolute(resolved));
  return [...set];
}

function allowWriteSubpaths(
  lines: string[],
  paths: readonly string[],
  emitted: Set<string>,
): void {
  for (const raw of paths) {
    for (const variant of uniqueVariants(raw)) {
      if (emitted.has(variant)) continue;
      emitted.add(variant);
      lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(variant)}"))`);
    }
  }
}

function isRegularFileOnHost(targetPath: string): boolean {
  try {
    return statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function ancestorDirsOf(targetPath: string): string[] {
  const ancestors: string[] = [];
  let cursor = posix.dirname(normalizeAbsolute(targetPath));
  while (cursor.length > 0) {
    ancestors.push(cursor);
    if (cursor === '/') break;
    const parent = posix.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return ancestors;
}

function strictlyUnder(target: string, root: string): boolean {
  const normTarget = normalizeAbsolute(target);
  const normRoot = normalizeAbsolute(root);
  if (normTarget === normRoot) return false;
  return normRoot === '/'
    ? normTarget.startsWith('/')
    : normTarget.startsWith(`${normRoot}/`);
}

/**
 * Block renaming or removing any intermediate ancestor directory between a writable root
 * and a nested denied path so a sandboxed command cannot `mv apps apps2` to move
 * `apps/api/.env` out from under a path-based Seatbelt deny rule.
 */
function denyRenameOfNestedAncestors(
  lines: string[],
  deniedVariants: readonly string[],
  writableRoots: ReadonlySet<string>,
  emittedUnlinkDenies: Set<string>,
): void {
  for (const denied of deniedVariants) {
    for (const root of writableRoots) {
      if (!strictlyUnder(denied, root)) continue;
      let cursor = posix.dirname(denied);
      while (strictlyUnder(cursor, root)) {
        if (!emittedUnlinkDenies.has(cursor)) {
          emittedUnlinkDenies.add(cursor);
          lines.push(
            `(deny file-write-unlink (literal "${escapeSeatbeltString(cursor)}"))`,
          );
        }
        const parent = posix.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
  }
}

function appendAllowlistReads(lines: string[], parsed: ProcessSandboxSpec): void {
  lines.push('(deny file-read*)');
  // macOS dyld opens "/" itself during process launch; literal "/" permits only the root
  // directory inode (never "(subpath \"/\")") so sibling directories and secrets stay denied.
  const rootLiteralRead = '(allow file-read* (literal "/"))';
  lines.push(rootLiteralRead);
  lines.push('(deny signal (target others))');
  lines.push('(deny process-info* (target others))');
  lines.push('(deny appleevent-send)');
  lines.push('(deny user-preference-read user-preference-write)');
  lines.push('(deny ipc-sysv*)');

  const metadataAllowed = new Set<string>(['/']);
  const readAllowed = new Set<string>([rootLiteralRead]);
  const addAncestors = (targetPath: string): void => {
    for (const ancestor of ancestorDirsOf(targetPath)) metadataAllowed.add(ancestor);
  };
  const allowReadSubpath = (raw: string): void => {
    for (const variant of uniqueVariants(raw)) {
      addAncestors(variant);
      const rule = `(allow file-read* (subpath "${escapeSeatbeltString(variant)}"))`;
      if (!readAllowed.has(rule)) {
        readAllowed.add(rule);
        lines.push(rule);
      }
    }
  };
  const allowReadPath = (raw: string): void => {
    const fileLike = isRegularFileOnHost(raw);
    for (const variant of uniqueVariants(raw)) {
      addAncestors(variant);
      const matcher = fileLike ? 'literal' : 'subpath';
      const rule = `(allow file-read* (${matcher} "${escapeSeatbeltString(variant)}"))`;
      if (!readAllowed.has(rule)) {
        readAllowed.add(rule);
        lines.push(rule);
      }
    }
  };

  for (const sysPath of parsed.systemReadOnlyPaths ?? DEFAULT_MACOS_SYSTEM_READ_PATHS) {
    allowReadSubpath(sysPath);
  }
  allowReadSubpath(parsed.workspace);
  if (parsed.privateTmpDir !== undefined) allowReadSubpath(parsed.privateTmpDir);
  if (parsed.homeDir !== undefined) allowReadSubpath(parsed.homeDir);
  for (const dir of parsed.writableDirs ?? []) allowReadSubpath(dir);
  for (const ro of parsed.readOnlyPaths ?? []) allowReadPath(ro);
  for (const sock of parsed.unixSockets ?? []) {
    for (const variant of uniqueVariants(sock.hostPath)) addAncestors(variant);
  }

  for (const dir of [...metadataAllowed].sort()) {
    lines.push(`(allow file-read-metadata (literal "${escapeSeatbeltString(dir)}"))`);
  }
}

/**
 * Compile a macOS Seatbelt (SBPL) profile from a {@link ProcessSandboxSpec}.
 * Pure and safe to call on any OS for deterministic policy verification.
 */
export function buildSeatbeltProfile(spec: ProcessSandboxSpec): string {
  const parsed = ProcessSandboxSpecSchema.parse(spec);
  for (const sock of parsed.unixSockets ?? []) {
    if (
      sock.mountPath !== undefined &&
      posix.normalize(sock.mountPath) !== posix.normalize(sock.hostPath)
    ) {
      throw new SandboxError(
        'SANDBOX_UNAVAILABLE',
        `macOS Seatbelt cannot remap Unix socket mountPath "${sock.mountPath}" from hostPath "${sock.hostPath}"; omit mountPath or set it equal to hostPath`,
      );
    }
  }

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper"))',
  ];

  if (parsed.readPolicy === 'allowlist') {
    appendAllowlistReads(lines, parsed);
  }

  const writableEmitted = new Set<string>();
  if (parsed.privateTmpDir !== undefined) {
    allowWriteSubpaths(lines, [parsed.privateTmpDir], writableEmitted);
  }
  if (parsed.profile === 'workspace-strict') {
    allowWriteSubpaths(lines, [parsed.workspace], writableEmitted);
  }
  if (parsed.homeDir !== undefined) {
    allowWriteSubpaths(lines, [parsed.homeDir], writableEmitted);
  }
  if (parsed.writableDirs !== undefined && parsed.writableDirs.length > 0) {
    allowWriteSubpaths(lines, parsed.writableDirs, writableEmitted);
  }

  if (parsed.profile === 'workspace-readonly') {
    for (const variant of uniqueVariants(parsed.workspace)) {
      lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(variant)}"))`);
    }
  }

  const emittedUnlinkDenies = new Set<string>();
  const readOnlyNested = (parsed.readOnlyPaths ?? []).filter((ro) =>
    uniqueVariants(ro).some((variant) =>
      [...writableEmitted].some((root) => strictlyUnder(variant, root)),
    ),
  );
  const allDenyWrites = [...(parsed.denyWritePaths ?? []), ...readOnlyNested];
  if (allDenyWrites.length > 0) {
    const deniedWrite = new Set<string>();
    for (const denied of allDenyWrites) {
      const variants = uniqueVariants(denied);
      denyRenameOfNestedAncestors(lines, variants, writableEmitted, emittedUnlinkDenies);
      for (const variant of variants) {
        if (deniedWrite.has(variant)) continue;
        deniedWrite.add(variant);
        const escaped = escapeSeatbeltString(variant);
        lines.push(`(deny file-write* (literal "${escaped}") (subpath "${escaped}"))`);
      }
    }
  }

  if (parsed.unixSockets !== undefined && parsed.unixSockets.length > 0) {
    for (const sock of parsed.unixSockets) {
      for (const variant of uniqueVariants(sock.hostPath)) {
        lines.push(
          `(allow file-read* file-write* (literal "${escapeSeatbeltString(variant)}"))`,
        );
      }
    }
  }

  if ((parsed.network ?? 'deny') === 'deny') {
    lines.push('(deny network*)');
    if (parsed.unixSockets !== undefined && parsed.unixSockets.length > 0) {
      for (const sock of parsed.unixSockets) {
        for (const variant of uniqueVariants(sock.hostPath)) {
          lines.push(
            `(allow network-outbound (remote unix-socket (path-literal "${escapeSeatbeltString(variant)}")))`,
          );
        }
      }
    }
  }

  if (parsed.denyPaths !== undefined && parsed.denyPaths.length > 0) {
    const deniedEmitted = new Set<string>();
    for (const denied of parsed.denyPaths) {
      const variants = uniqueVariants(denied);
      denyRenameOfNestedAncestors(lines, variants, writableEmitted, emittedUnlinkDenies);
      for (const variant of variants) {
        if (deniedEmitted.has(variant)) continue;
        deniedEmitted.add(variant);
        const escaped = escapeSeatbeltString(variant);
        lines.push(
          `(deny file-read* file-write* (literal "${escaped}") (subpath "${escaped}"))`,
        );
        lines.push(
          `(deny network-outbound (remote unix-socket (path-literal "${escaped}")) (remote unix-socket (subpath "${escaped}")))`,
        );
        lines.push(
          `(deny network-bind network-inbound (local unix-socket (path-literal "${escaped}")) (local unix-socket (subpath "${escaped}")))`,
        );
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

/** Build the macOS `sandbox-exec` wrapped command for a long-lived process. */
export function buildMacOsSeatbeltCommand(
  spec: ProcessSandboxSpec,
  command: ProcessSandboxCommandSpec,
): ProcessSandboxCommandSpec {
  const executable = spec.sandboxExecExecutable ?? DEFAULT_SANDBOX_EXEC;
  const profile = buildSeatbeltProfile(spec);
  const env = resolveProcessSandboxEnv(spec, command.env);
  return {
    executable,
    args: ['-p', profile, '--', command.executable, ...command.args],
    cwd: command.cwd,
    env,
  };
}
