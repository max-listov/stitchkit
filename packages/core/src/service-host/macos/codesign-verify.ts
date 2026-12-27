import { isPositiveSafeInteger } from '../../internal/positive-integer';
import { MacosCodesignError } from './codesign';
import {
  CODESIGN_PATH,
  createDefaultMacosCommandRunner,
  type MacosCommandRunner,
} from './runner';

const DEVELOPER_ID_PREFIX = 'Developer ID Application:';
const DEVELOPER_ID_INTERMEDIATE_AUTHORITY = 'Developer ID Certification Authority';
const APPLE_ROOT_AUTHORITY = 'Apple Root CA';
const TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;
const SAFE_REQUIREMENT_BUNDLE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const CDHASH_PATTERN = /^[0-9a-fA-F]{40,64}$/;
const HARDENED_RUNTIME_FLAG = 0x10000;

/** Structured fields parsed from the `stderr` output of `codesign -dvvv`. */
export interface ParsedCodesignDetails {
  identifier: string | null;
  teamIdentifier: string | null;
  cdHash: string | null;
  signature: string | null;
  flags: string | null;
  hasHardenedRuntime: boolean;
  authorities: readonly string[];
}

/** Verified Developer ID signature metadata for a signed macOS `.app` bundle. */
export interface VerifiedBundleSignature {
  bundlePath: string;
  identifier: string;
  teamIdentifier: string;
  cdHash: string;
  authorities: readonly string[];
  hasHardenedRuntime: boolean;
}

/** Options for {@link verifySignedBundle}. */
export interface VerifySignedBundleOptions {
  bundlePath: string;
  expectedBundleId: string;
  expectedTeamId?: string;
  /** Require the hardened runtime flag (`0x10000(runtime)`) in `CodeDirectory` (default: `true`). */
  requireHardenedRuntime?: boolean;
  timeoutMs?: number;
  runner?: MacosCommandRunner;
}

/** Internal structured result returned by {@link verifyDeveloperIdArtifact}. */
export interface VerifiedCodeObjectSignature {
  targetPath: string;
  identifier: string | null;
  teamIdentifier: string;
  cdHash: string;
  authorities: readonly string[];
  hasHardenedRuntime: boolean;
}

/** Internal options accepted by {@link verifyDeveloperIdArtifact}. */
export interface VerifyDeveloperIdArtifactOptions {
  /** An absolute path, or the ID of a running process, which codesign checks in memory. */
  targetPath: string | number;
  expectedIdentifier?: string;
  expectedTeamId?: string;
  requireHardenedRuntime: boolean;
  deep: boolean;
  timeoutMs?: number;
  runner?: MacosCommandRunner;
}

function failVerify(message: string): never {
  throw new MacosCodesignError('VERIFICATION_FAILED', message);
}

/** codesign(1) writes `not set` for a signature without a developer, which is no Team ID. */
const teamOf = (written: string) => (TEAM_ID_PATTERN.test(written) ? written : null);

/** Parse `stderr` emitted by `/usr/bin/codesign -dvvv <path>`. */
export function parseCodesignDetails(stderr: string): ParsedCodesignDetails {
  let identifier: string | null = null;
  let teamIdentifier: string | null = null;
  let cdHash: string | null = null;
  let signature: string | null = null;
  let flags: string | null = null;
  let hasHardenedRuntime = false;
  const authorities: string[] = [];

  for (const rawLine of stderr.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith('Identifier='))
      identifier = line.slice('Identifier='.length).trim();
    else if (line.startsWith('TeamIdentifier='))
      teamIdentifier = teamOf(line.slice('TeamIdentifier='.length).trim());
    else if (line.startsWith('CDHash='))
      cdHash = line.slice('CDHash='.length).trim().toLowerCase();
    else if (line.startsWith('Signature='))
      signature = line.slice('Signature='.length).trim();
    else if (line.startsWith('Authority=')) {
      const authority = line.slice('Authority='.length).trim();
      if (authority.length > 0) authorities.push(authority);
    } else if (line.startsWith('CodeDirectory ')) {
      const flagMatch = /\bflags=(0x[0-9a-fA-F]+(?:\([^)]*\))?)/.exec(line);
      if (flagMatch?.[1] !== undefined) {
        flags = flagMatch[1];
        const hexMatch = /^0x([0-9a-fA-F]+)/.exec(flags);
        const numeric =
          hexMatch?.[1] !== undefined ? Number.parseInt(hexMatch[1], 16) : 0;
        hasHardenedRuntime =
          (numeric & HARDENED_RUNTIME_FLAG) !== 0 ||
          /\([^)]*\bruntime\b[^)]*\)/.test(flags);
      }
    }
  }

  return {
    identifier,
    teamIdentifier,
    cdHash,
    signature,
    flags,
    hasHardenedRuntime,
    authorities,
  };
}

/**
 * Build the Apple-anchored designated code requirement for a Developer ID Application
 * signature of `teamId` (and optional `expectedIdentifier`), verifying the Apple root
 * anchor, Developer ID intermediate marker (`1.2.840.113635.100.6.2.6`), Developer ID
 * Application leaf marker (`1.2.840.113635.100.6.1.13`), and `subject.OU`.
 */
export function buildDeveloperIdRequirement(
  teamId: string,
  expectedIdentifier?: string,
): string {
  if (!TEAM_ID_PATTERN.test(teamId))
    failVerify(`Invalid TeamIdentifier: ${JSON.stringify(teamId)}`);
  const base = `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${teamId}"`;
  if (expectedIdentifier === undefined) return base;
  if (!SAFE_REQUIREMENT_BUNDLE_ID_PATTERN.test(expectedIdentifier)) {
    failVerify(
      `Invalid expectedBundleId for code requirement: ${JSON.stringify(expectedIdentifier)}`,
    );
  }
  return `identifier "${expectedIdentifier}" and ${base}`;
}

function assertValidAuthorityChain(authorities: readonly string[]): void {
  const leaf = authorities[0] ?? '';
  const intermediate = authorities[1] ?? '';
  const root = authorities[2] ?? '';
  if (
    authorities.length !== 3 ||
    !leaf.startsWith(DEVELOPER_ID_PREFIX) ||
    leaf.slice(DEVELOPER_ID_PREFIX.length).trim().length === 0 ||
    intermediate !== DEVELOPER_ID_INTERMEDIATE_AUTHORITY ||
    root !== APPLE_ROOT_AUTHORITY
  ) {
    failVerify(`Invalid Developer ID certificate chain: [${authorities.join(' -> ')}]`);
  }
}

/** What a file says it is signed as, unchecked; `null` when it is not signed. */
export async function signingIdentifierOf(
  path: string,
  runner: MacosCommandRunner,
): Promise<string | null> {
  const { stderr, exitCode } = await runner.runCommand(CODESIGN_PATH, ['-dvvv', path]);
  return exitCode === 0 ? parseCodesignDetails(stderr).identifier : null;
}

/** Shared Apple-anchored Developer ID verifier for `.app` bundles, nested helpers, and `.dmg` images. */
export async function verifyDeveloperIdArtifact(
  options: VerifyDeveloperIdArtifactOptions,
): Promise<VerifiedCodeObjectSignature> {
  const { targetPath: target } = options;
  if (
    typeof target === 'number'
      ? !isPositiveSafeInteger(target)
      : !target.startsWith('/') || /[\0\r\n]/.test(target)
  ) {
    failVerify(`Invalid targetPath: ${JSON.stringify(target)}`);
  }
  // codesign(1) reads a number as the ID of a process.
  const targetPath = String(target);
  if (
    options.expectedIdentifier !== undefined &&
    !SAFE_REQUIREMENT_BUNDLE_ID_PATTERN.test(options.expectedIdentifier)
  ) {
    failVerify(
      `Invalid expectedBundleId for code requirement: ${JSON.stringify(options.expectedIdentifier)}`,
    );
  }
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const cmdOpts = { timeoutMs: options.timeoutMs };

  const displayResult = await runner.runCommand(
    CODESIGN_PATH,
    ['-dvvv', targetPath],
    cmdOpts,
  );
  if (displayResult.exitCode !== 0) {
    failVerify(
      `codesign -dvvv failed for ${targetPath} (exit ${displayResult.exitCode}): ${displayResult.stderr.trim()}`,
    );
  }

  const details = parseCodesignDetails(displayResult.stderr);
  if (details.signature?.toLowerCase() === 'adhoc') {
    failVerify(`Signed object ${targetPath} has an ad-hoc signature`);
  }
  if (
    options.expectedIdentifier !== undefined &&
    details.identifier !== options.expectedIdentifier
  ) {
    failVerify(
      `Identifier mismatch for ${targetPath}: expected ${options.expectedIdentifier}, observed ${details.identifier ?? 'none'}`,
    );
  }
  if (
    details.teamIdentifier === null ||
    details.teamIdentifier === 'not set' ||
    !TEAM_ID_PATTERN.test(details.teamIdentifier)
  ) {
    failVerify(
      `Invalid or missing TeamIdentifier for ${targetPath}: ${details.teamIdentifier ?? 'none'}`,
    );
  }
  if (
    options.expectedTeamId !== undefined &&
    details.teamIdentifier !== options.expectedTeamId
  ) {
    failVerify(
      `TeamIdentifier mismatch for ${targetPath}: expected ${options.expectedTeamId}, observed ${details.teamIdentifier}`,
    );
  }
  if (details.cdHash === null || !CDHASH_PATTERN.test(details.cdHash)) {
    failVerify(
      `Missing or malformed CDHash for ${targetPath}: ${details.cdHash ?? 'none'}`,
    );
  }
  assertValidAuthorityChain(details.authorities);
  if (options.requireHardenedRuntime && !details.hasHardenedRuntime) {
    failVerify(`Signed object ${targetPath} is missing the hardened runtime flag`);
  }

  const verifyArgs = ['--verify'];
  if (options.deep) verifyArgs.push('--deep');
  verifyArgs.push(
    '--strict',
    '--verbose=2',
    `-R=${buildDeveloperIdRequirement(details.teamIdentifier, options.expectedIdentifier)}`,
    targetPath,
  );
  const verifyResult = await runner.runCommand(CODESIGN_PATH, verifyArgs, cmdOpts);
  if (verifyResult.exitCode !== 0) {
    failVerify(
      `codesign --verify failed for ${targetPath} (exit ${verifyResult.exitCode}): ${verifyResult.stderr.trim()}`,
    );
  }

  return {
    targetPath,
    identifier: details.identifier,
    teamIdentifier: details.teamIdentifier,
    cdHash: details.cdHash,
    authorities: details.authorities,
    hasHardenedRuntime: details.hasHardenedRuntime,
  };
}

/**
 * Strictly verify a signed macOS `.app` bundle via `codesign -dvvv` and
 * `codesign --verify --deep --strict` against {@link buildDeveloperIdRequirement},
 * enforcing a Developer ID Application chain anchored in Apple's root, non-adhoc signature,
 * 10-char `TeamIdentifier`, exact `Identifier`, valid hex `CDHash`, and hardened runtime (default: `true`).
 */
export async function verifySignedBundle(
  options: VerifySignedBundleOptions,
): Promise<VerifiedBundleSignature> {
  const verified = await verifyDeveloperIdArtifact({
    targetPath: options.bundlePath,
    expectedIdentifier: options.expectedBundleId,
    expectedTeamId: options.expectedTeamId,
    requireHardenedRuntime: options.requireHardenedRuntime ?? true,
    deep: true,
    timeoutMs: options.timeoutMs,
    runner: options.runner,
  });
  return {
    bundlePath: verified.targetPath,
    identifier: options.expectedBundleId,
    teamIdentifier: verified.teamIdentifier,
    cdHash: verified.cdHash,
    authorities: verified.authorities,
    hasHardenedRuntime: verified.hasHardenedRuntime,
  };
}
