import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
} from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';
import { assertTimerMs } from '../../internal/deadline';
import { errnoOf } from '../../internal/errno';
import { messageOf } from '../../internal/error-message';
import { hasAsciiControlChar } from './bundle-staging';
import { resolveSigningIdentity, signBundle } from './codesign';
import { verifyDeveloperIdArtifact } from './codesign-verify';
import { dmgWindowProblem, type MacosDmgWindow, stageDmgWindow } from './dmg-window';
import {
  canonicalizeMacosPath,
  createDefaultMacosCommandRunner,
  HDIUTIL_PATH,
  isPathWithinDirectory,
  isProtectedMacosSystemPath,
  type MacosCommandRunner,
} from './runner';

const DEFAULT_DMG_TIMEOUT_MS = 180_000;

/** Supported compressed read-only `hdiutil create -format` disk image formats. */
export const MACOS_DMG_FORMATS = ['UDZO', 'ULFO', 'UDBZ'] as const;

/** Disk image format passed to `/usr/bin/hdiutil create -format`. */
export type MacosDmgFormat = (typeof MACOS_DMG_FORMATS)[number];

/** Failure classifications thrown by {@link MacosDmgError}. */
export type MacosDmgErrorCode =
  | 'INVALID_PATH'
  | 'INVALID_CONFIG'
  | 'STAGING_FAILED'
  | 'HDIUTIL_FAILED'
  | 'PUBLISH_FAILED';

/** Structured error thrown by macOS `.dmg` staging, creation, and atomic publish helpers. */
export class MacosDmgError extends Error {
  constructor(
    readonly code: MacosDmgErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'MacosDmgError';
  }
}

/** Verified Developer ID signature metadata for a signed macOS `.dmg` disk image. */
export interface VerifiedDmgSignature {
  dmgPath: string;
  identifier: string | null;
  teamIdentifier: string;
  cdHash: string;
  authorities: readonly string[];
}

/** Options for {@link verifySignedDmg}. */
export interface VerifySignedDmgOptions {
  /** Absolute path to a signed `.dmg` disk image. */
  dmgPath: string;
  /** Optional 10-character Apple TeamIdentifier required on the signature. */
  expectedTeamId?: string;
  /** Command timeout in milliseconds for `codesign` invocations. */
  timeoutMs?: number;
  /** Injectable macOS command runner. */
  runner?: MacosCommandRunner;
}

/** Options for {@link buildSignedDmg}. */
export interface BuildSignedDmgOptions {
  /** Absolute path to an existing, non-symlink `.app` bundle directory to package. */
  appPath: string;
  /** Absolute destination path ending in `.dmg` (never a symlink, directory, or protected system root). */
  outputPath: string;
  /** Mounted volume name passed to `hdiutil create -volname` (defaults to the `.app` name without `.app`). */
  volumeName?: string;
  /** Explicit Developer ID Application identity (common name or 40-hex SHA-1); omitted discovers one fail-closed. */
  signingIdentity?: string | null;
  /** Optional 10-character Apple TeamIdentifier pinning identity selection and post-sign verification. */
  expectedTeamId?: string;
  /** Optional keychain path forwarded when resolving the signing identity. */
  keychain?: string;
  /** Create an `Applications -> /Applications` symlink at the DMG root (default: `true`). */
  includeApplicationsSymlink?: boolean;
  /** How Finder shows the image when a person opens it. Without it Finder decides. */
  window?: MacosDmgWindow;
  /** Read-only disk image compression format for `hdiutil create -format` (default: `'UDZO'`). */
  format?: MacosDmgFormat;
  /** Include Apple secure timestamp (`--timestamp`, default: `true`; `false` passes `--timestamp=none`) when signing the `.dmg`. */
  timestamp?: boolean;
  /** Timeout in milliseconds for `security`, `hdiutil`, and `codesign` invocations (default: `180_000`). */
  timeoutMs?: number;
  /** Injectable macOS command runner. */
  runner?: MacosCommandRunner;
}

/** Outcome returned by {@link buildSignedDmg}. */
export interface BuildSignedDmgResult {
  dmgPath: string;
  volumeName: string;
  format: MacosDmgFormat;
  byteLength: number;
  sha256: string;
  signature: VerifiedDmgSignature;
}

function failDmgPath(message: string, cause?: unknown): never {
  throw new MacosDmgError(
    'INVALID_PATH',
    message,
    cause !== undefined ? { cause } : undefined,
  );
}

function normalizeCleanAbsolutePath(label: string, rawPath: string): string {
  if (
    !rawPath.startsWith('/') ||
    hasAsciiControlChar(rawPath) ||
    rawPath.split('/').includes('..')
  ) {
    failDmgPath(`${label} must be a clean absolute path: ${JSON.stringify(rawPath)}`);
  }
  return posix.normalize(rawPath).replace(/\/+$/, '') || '/';
}

function validateDmgFilePath(label: string, rawPath: string): string {
  const normalized = normalizeCleanAbsolutePath(label, rawPath);
  const lowered = normalized.toLowerCase();
  if (!lowered.endsWith('.dmg') || basename(lowered) === '.dmg') {
    failDmgPath(`${label} must end with ".dmg": ${JSON.stringify(rawPath)}`);
  }
  return normalized;
}

function validateVolumeName(rawVolumeName: string | undefined, appPath: string): string {
  const candidate = rawVolumeName ?? basename(appPath).replace(/\.app$/i, '');
  if (
    candidate.trim().length === 0 ||
    candidate.startsWith('-') ||
    candidate.includes('/') ||
    candidate.includes('\\') ||
    hasAsciiControlChar(candidate)
  ) {
    throw new MacosDmgError(
      'INVALID_CONFIG',
      `Invalid DMG volumeName: ${JSON.stringify(candidate)}`,
    );
  }
  return candidate;
}

function validateDmgFormat(format: MacosDmgFormat | undefined): MacosDmgFormat {
  const resolved = format ?? 'UDZO';
  if (!MACOS_DMG_FORMATS.includes(resolved)) {
    throw new MacosDmgError(
      'INVALID_CONFIG',
      `Unsupported DMG format ${JSON.stringify(resolved)}; expected one of ${MACOS_DMG_FORMATS.join(', ')}`,
    );
  }
  return resolved;
}

async function assertOutputPathSafeToOverwrite(outputPath: string): Promise<void> {
  try {
    const stats = await lstat(outputPath);
    if (stats.isSymbolicLink()) {
      failDmgPath(`Refusing to overwrite symlink at outputPath: ${outputPath}`);
    }
    if (!stats.isFile()) {
      failDmgPath(`Existing outputPath is not a regular file: ${outputPath}`);
    }
  } catch (cause) {
    if (cause instanceof MacosDmgError) throw cause;
    if (errnoOf(cause) === 'ENOENT') return;
    failDmgPath(`Unable to inspect outputPath ${outputPath}: ${messageOf(cause)}`, cause);
  }
}

async function measureRegularFile(
  filePath: string,
): Promise<{ byteLength: number; sha256: string }> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new MacosDmgError(
      'HDIUTIL_FAILED',
      `Staged DMG is not a regular file: ${filePath}`,
    );
  }
  const hash = createHash('sha256');
  let byteLength = 0;
  for await (const chunk of createReadStream(filePath)) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    byteLength += bytes.byteLength;
    hash.update(bytes);
  }
  return { byteLength, sha256: hash.digest('hex') };
}

/**
 * Strictly verify a signed macOS `.dmg` disk image via `codesign -dvvv` and
 * `codesign --verify --strict` against an Apple-anchored Developer ID requirement.
 */
export async function verifySignedDmg(
  options: VerifySignedDmgOptions,
): Promise<VerifiedDmgSignature> {
  assertTimerMs('VerifySignedDmgOptions.timeoutMs', options.timeoutMs);
  const dmgPath = validateDmgFilePath('dmgPath', options.dmgPath);
  const verified = await verifyDeveloperIdArtifact({
    targetPath: dmgPath,
    expectedTeamId: options.expectedTeamId,
    requireHardenedRuntime: false,
    deep: false,
    timeoutMs: options.timeoutMs,
    runner: options.runner,
  });
  return {
    dmgPath: verified.targetPath,
    identifier: verified.identifier,
    teamIdentifier: verified.teamIdentifier,
    cdHash: verified.cdHash,
    authorities: verified.authorities,
  };
}

/**
 * Atomically stage, build, Developer ID sign, verify, and publish a macOS `.dmg`
 * disk image: copies `appPath` into a `*.noindex` staging folder inside a same-volume
 * `mkdtemp` directory, adds an optional `/Applications` symlink, invokes `/usr/bin/hdiutil create`,
 * signs and verifies the temporary `.dmg` before atomically renaming it into `outputPath`,
 * and cleans up all temporary staging directories in `finally`.
 */
export async function buildSignedDmg(
  options: BuildSignedDmgOptions,
): Promise<BuildSignedDmgResult> {
  assertTimerMs('BuildSignedDmgOptions.timeoutMs', options.timeoutMs);
  const timeoutMs = options.timeoutMs ?? DEFAULT_DMG_TIMEOUT_MS;
  const format = validateDmgFormat(options.format);

  const appPath = normalizeCleanAbsolutePath('appPath', options.appPath);
  const appLower = appPath.toLowerCase();
  if (!appLower.endsWith('.app') || basename(appLower) === '.app') {
    failDmgPath(`appPath must end with ".app": ${JSON.stringify(options.appPath)}`);
  }
  let appStats: Awaited<ReturnType<typeof lstat>>;
  try {
    appStats = await lstat(appPath);
  } catch (cause) {
    failDmgPath(
      `Source .app bundle does not exist at ${appPath}: ${messageOf(cause)}`,
      cause,
    );
  }
  if (appStats.isSymbolicLink() || !appStats.isDirectory()) {
    failDmgPath(`appPath must be a non-symlink directory: ${appPath}`);
  }
  const canonicalAppPath = await realpath(appPath);

  const outputPath = validateDmgFilePath('outputPath', options.outputPath);
  if (isProtectedMacosSystemPath(outputPath)) {
    failDmgPath(`Refusing to write DMG inside protected macOS path: ${outputPath}`);
  }
  const outputDir = dirname(outputPath);
  let canonicalOutputParent: string;
  try {
    canonicalOutputParent = await canonicalizeMacosPath(outputDir, realpath, {
      rejectDanglingSymlink: true,
      failClosedOnError: true,
    });
  } catch (cause) {
    failDmgPath(
      `Unable to resolve canonical output directory for ${outputPath}: ${messageOf(cause)}`,
      cause,
    );
  }
  const canonicalOutputPath = join(canonicalOutputParent, basename(outputPath));
  if (isProtectedMacosSystemPath(canonicalOutputPath)) {
    failDmgPath(`Refusing to write DMG through protected parent path: ${outputPath}`);
  }
  if (isPathWithinDirectory(canonicalOutputPath, canonicalAppPath)) {
    failDmgPath(`Refusing to write DMG inside source app bundle: ${outputPath}`);
  }
  await assertOutputPathSafeToOverwrite(outputPath);

  const volumeName = validateVolumeName(options.volumeName, appPath);
  const hasApplications = options.includeApplicationsSymlink ?? true;
  const { window } = options;
  const problem = window && dmgWindowProblem(window, hasApplications);
  if (problem) throw new MacosDmgError('INVALID_CONFIG', problem);
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const identity = await resolveSigningIdentity({
    identity: options.signingIdentity,
    teamId: options.expectedTeamId,
    keychain: options.keychain,
    timeoutMs,
    runner,
  });

  await mkdir(outputDir, { recursive: true });
  const resolvedOutputDir = await realpath(outputDir);
  if (isProtectedMacosSystemPath(resolvedOutputDir)) {
    failDmgPath(`Refusing to stage DMG inside protected directory: ${resolvedOutputDir}`);
  }

  const workDir = await mkdtemp(join(outputDir, '.stitchkit-dmg-'));
  const stageDir = join(workDir, 'stage.noindex');
  const tempDmgPath = join(workDir, basename(outputPath));
  try {
    try {
      await mkdir(stageDir, { mode: 0o700 });
      await cp(appPath, join(stageDir, basename(appPath)), {
        recursive: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
      });
      if (hasApplications) {
        await symlink('/Applications', join(stageDir, 'Applications'));
      }
      if (window) {
        await stageDmgWindow({ window, stageDir, volumeName, app: basename(appPath) });
      }
    } catch (cause) {
      throw new MacosDmgError(
        'STAGING_FAILED',
        `Failed to stage DMG contents for ${appPath}: ${messageOf(cause)}`,
        { cause },
      );
    }

    const createResult = await runner.runCommand(
      HDIUTIL_PATH,
      [
        'create',
        '-volname',
        volumeName,
        '-srcfolder',
        stageDir,
        '-ov',
        '-format',
        format,
        tempDmgPath,
      ],
      { timeoutMs },
    );
    if (createResult.exitCode !== 0) {
      throw new MacosDmgError(
        'HDIUTIL_FAILED',
        `hdiutil create failed (exit ${createResult.exitCode}): ${(createResult.stderr || createResult.stdout).trim()}`,
      );
    }

    let tempStats: Awaited<ReturnType<typeof lstat>>;
    try {
      tempStats = await lstat(tempDmgPath);
    } catch (cause) {
      throw new MacosDmgError(
        'HDIUTIL_FAILED',
        `hdiutil create succeeded without producing ${tempDmgPath}: ${messageOf(cause)}`,
        { cause },
      );
    }
    if (tempStats.isSymbolicLink() || !tempStats.isFile()) {
      throw new MacosDmgError(
        'HDIUTIL_FAILED',
        `hdiutil create did not produce a regular file at ${tempDmgPath}`,
      );
    }

    await signBundle({
      bundlePath: tempDmgPath,
      identity,
      hardenedRuntime: false,
      timestamp: options.timestamp ?? true,
      deep: false,
      keychain: options.keychain,
      timeoutMs,
      runner,
    });

    const verified = await verifySignedDmg({
      dmgPath: tempDmgPath,
      expectedTeamId: options.expectedTeamId,
      timeoutMs,
      runner,
    });

    const { byteLength, sha256 } = await measureRegularFile(tempDmgPath);
    await assertOutputPathSafeToOverwrite(outputPath);
    try {
      await rename(tempDmgPath, outputPath);
    } catch (cause) {
      throw new MacosDmgError(
        'PUBLISH_FAILED',
        `Failed to atomically publish DMG to ${outputPath}: ${messageOf(cause)}`,
        { cause },
      );
    }

    return {
      dmgPath: outputPath,
      volumeName,
      format,
      byteLength,
      sha256,
      signature: {
        ...verified,
        dmgPath: outputPath,
      },
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
