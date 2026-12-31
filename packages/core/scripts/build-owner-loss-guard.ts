#!/usr/bin/env bun
/**
 * Compile the native POSIX C11 owner-loss guard (`native-guard/owner_loss_guard.c`).
 *
 * - Linux targets (`linux-x64`, `linux-arm64`) compile statically against musl via `zig cc`
 *   so the binary runs across glibc versions with zero dynamic library dependencies.
 * - macOS targets (`darwin-arm64`, `darwin-x64`) compile with the same `zig cc`, which carries the headers
 *   of the system, so any machine builds them. The one for Apple silicon gets the signature without
 *   a developer that macOS asks of every program; `buildBunProgram` signs it like the program.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export type OwnerLossGuardTarget =
  | 'linux-x64'
  | 'linux-arm64'
  | 'darwin-arm64'
  | 'darwin-x64';

const ALL_LINUX_TARGETS: readonly OwnerLossGuardTarget[] = ['linux-x64', 'linux-arm64'];
const ALL_DARWIN_TARGETS: readonly OwnerLossGuardTarget[] = [
  'darwin-arm64',
  'darwin-x64',
];

const ZIG_TARGETS: Readonly<Record<OwnerLossGuardTarget, string>> = {
  'linux-x64': 'x86_64-linux-musl',
  'linux-arm64': 'aarch64-linux-musl',
  'darwin-arm64': 'aarch64-macos.13.0',
  'darwin-x64': 'x86_64-macos.13.0',
};

const PACKAGE_ROOT = resolve(import.meta.dir, '..');
const SOURCE_PATH = join(PACKAGE_ROOT, 'native-guard/owner_loss_guard.c');
const DEFAULT_BIN_DIR = join(PACKAGE_ROOT, 'native-guard/bin');

function findZig(): string | undefined {
  const explicit = process.env.STITCHKIT_ZIG_PATH;
  if (explicit && existsSync(explicit)) return explicit;
  const probe = spawnSync('which', ['zig'], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout.trim().length > 0) return probe.stdout.trim();
  // Fall back to `uvx --from ziglang zig` if installed in uv's cache or available via uvx.
  const uvProbe = spawnSync('which', ['uvx'], { encoding: 'utf8' });
  if (uvProbe.status === 0) return 'uvx';
  return undefined;
}

function compileCommand(
  target: OwnerLossGuardTarget,
  outputPath: string,
): { readonly executable: string; readonly args: string[] } {
  const zig = findZig();
  if (!zig) {
    throw new Error(
      `Cannot compile ${target}: neither "zig" nor "uvx" was found on PATH (set STITCHKIT_ZIG_PATH)`,
    );
  }
  const ccArgs = [
    ...['cc', '-target', ZIG_TARGETS[target]],
    ...['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-s'],
    // A program for a Mac needs room for the signature of whoever ships it.
    ...(target.startsWith('linux-') ? ['-static'] : ['-Wl,-headerpad,0x400']),
    ...['-o', outputPath, SOURCE_PATH],
  ];
  // The package calls its command `python-zig`.
  return zig === 'uvx'
    ? { executable: 'uvx', args: ['--from', 'ziglang', 'python-zig', ...ccArgs] }
    : { executable: zig, args: ccArgs };
}

export function buildOwnerLossGuardTarget(
  target: OwnerLossGuardTarget,
  outputPath = join(DEFAULT_BIN_DIR, `owner-loss-guard-${target}`),
): {
  readonly target: OwnerLossGuardTarget;
  readonly path: string;
  readonly bytes: number;
} {
  mkdirSync(dirname(outputPath), { recursive: true });
  const { executable, args } = compileCommand(target, outputPath);
  const result = spawnSync(executable, args, { encoding: 'utf8', stdio: 'pipe' });
  if (result.status !== 0) {
    throw new Error(
      `Failed to compile owner-loss guard for ${target} (${executable} exit ${String(result.status)}):\n${result.stderr || result.stdout}`,
    );
  }
  const bytes = statSync(outputPath).size;
  return { target, path: outputPath, bytes };
}

function parseTargets(argv: readonly string[]): {
  targets: OwnerLossGuardTarget[];
  output?: string;
} {
  const targets: OwnerLossGuardTarget[] = [];
  let output: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) {
      const val = argv[++i];
      if (
        val !== 'linux-x64' &&
        val !== 'linux-arm64' &&
        val !== 'darwin-arm64' &&
        val !== 'darwin-x64'
      ) {
        throw new Error(`Unsupported target: ${String(val)}`);
      }
      targets.push(val);
    } else if (arg === '--output' && argv[i + 1]) {
      output = resolve(argv[++i] ?? '');
    } else if (arg === '--all-linux') {
      targets.push(...ALL_LINUX_TARGETS);
    } else if (arg === '--all-darwin') {
      targets.push(...ALL_DARWIN_TARGETS);
    }
  }
  if (targets.length === 0) {
    targets.push(...ALL_LINUX_TARGETS, ...ALL_DARWIN_TARGETS);
  }
  if (output !== undefined && targets.length !== 1) {
    throw new Error('--output requires exactly one --target');
  }
  return { targets, ...(output !== undefined && { output }) };
}

if (import.meta.main) {
  const { targets, output } = parseTargets(process.argv.slice(2));
  for (const target of targets) {
    const built = buildOwnerLossGuardTarget(target, output);
    console.log(
      `[owner-loss-guard] ${built.target}: ${built.path} (${built.bytes} bytes)`,
    );
  }
}
