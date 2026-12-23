import {
  CODESIGN_PATH,
  createDefaultMacosCommandRunner,
  type MacosCommandRunner,
  SECURITY_PATH,
} from './runner';

const DEVELOPER_ID_PREFIX = 'Developer ID Application:';
const SHA1_PATTERN = /^[0-9A-Fa-f]{40}$/;
const TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;
const SAFE_REQUIREMENT_BUNDLE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const IDENTITY_LINE_PATTERN = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(.*)$/;
const TEAM_SUFFIX_PATTERN = /\(([A-Z0-9]{10})\)\s*$/;

/** Failure classifications thrown by {@link MacosCodesignError}. */
export type MacosCodesignErrorCode =
  | 'INVALID_IDENTITY'
  | 'NO_DEVELOPER_ID'
  | 'AMBIGUOUS_IDENTITY'
  | 'COMMAND_FAILED'
  | 'VERIFICATION_FAILED';

/** Structured error thrown by macOS code-signing and verification helpers. */
export class MacosCodesignError extends Error {
  constructor(
    readonly code: MacosCodesignErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'MacosCodesignError';
  }
}

/** Valid `Developer ID Application` certificate discovered in a macOS keychain. */
export interface DeveloperIdIdentity {
  sha1: string;
  commonName: string;
  teamId: string | null;
}

/** Options for {@link findDeveloperIds}. */
export interface FindDeveloperIdsOptions {
  keychain?: string;
  timeoutMs?: number;
  runner?: MacosCommandRunner;
}

/** Options for {@link resolveSigningIdentity}. */
export interface ResolveSigningIdentityOptions extends FindDeveloperIdsOptions {
  /** Explicit Developer ID Application identity (common name or 40-hex SHA-1). */
  identity?: string | null;
  /** Optional 10-character Apple TeamIdentifier used to pin identity selection and refuse team changes. */
  teamId?: string;
}

/** Options for {@link signBundle}. */
export interface SignBundleOptions {
  bundlePath: string;
  /** Developer ID Application identity (never ad-hoc `'-'`). */
  identity: string;
  /** Enable hardened runtime (`--options runtime`, default: `true`). */
  hardenedRuntime?: boolean;
  /** Include Apple secure timestamp (`--timestamp`, default: `true`; `false` passes `--timestamp=none`). */
  timestamp?: boolean;
  /** Pass `--deep` when signing nested helpers (default: `false`). */
  deep?: boolean;
  /** Optional explicit code-signing identifier passed via `--identifier`. */
  identifier?: string;
  /** Optional path to an entitlements plist passed via `--entitlements`. */
  entitlementsPath?: string;
  /** Optional keychain path forwarded when resolving a 40-hex SHA-1 identity. */
  keychain?: string;
  timeoutMs?: number;
  runner?: MacosCommandRunner;
}

/**
 * Parse `/usr/bin/security find-identity -v -p codesigning` stdout, keeping
 * only valid `Developer ID Application:` identities without `CSSMERR_*` flags.
 */
export function parseDeveloperIdsOutput(stdout: string): DeveloperIdIdentity[] {
  const identities: DeveloperIdIdentity[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split('\n')) {
    const match = IDENTITY_LINE_PATTERN.exec(rawLine.trimEnd());
    if (!match) continue;
    const sha1 = (match[1] ?? '').toUpperCase();
    const commonName = (match[2] ?? '').trim();
    const trailing = match[3] ?? '';
    if (trailing.includes('CSSMERR_') || commonName.includes('CSSMERR_')) continue;
    if (!commonName.startsWith(DEVELOPER_ID_PREFIX) || seen.has(sha1)) continue;
    seen.add(sha1);
    const teamMatch = TEAM_SUFFIX_PATTERN.exec(commonName);
    identities.push({ sha1, commonName, teamId: teamMatch?.[1] ?? null });
  }
  return identities;
}

/** Query valid `Developer ID Application` identities via `/usr/bin/security`. */
export async function findDeveloperIds(
  options?: FindDeveloperIdsOptions,
): Promise<DeveloperIdIdentity[]> {
  const runner = options?.runner ?? createDefaultMacosCommandRunner();
  const args = ['find-identity', '-v', '-p', 'codesigning'];
  if (options?.keychain !== undefined) {
    if (
      options.keychain.length === 0 ||
      options.keychain.startsWith('-') ||
      /[\0\r\n]/.test(options.keychain)
    ) {
      throw new MacosCodesignError('INVALID_IDENTITY', 'Invalid keychain path');
    }
    args.push(options.keychain);
  }
  const result = await runner.runCommand(SECURITY_PATH, args, {
    timeoutMs: options?.timeoutMs,
  });
  if (result.exitCode !== 0) {
    throw new MacosCodesignError(
      'COMMAND_FAILED',
      `security find-identity failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
    );
  }
  return parseDeveloperIdsOutput(result.stdout);
}

function failIdentity(message: string): never {
  throw new MacosCodesignError('INVALID_IDENTITY', message);
}

/**
 * Fail-closed resolution of a `Developer ID Application` signing identity.
 * Refuses `null`, empty/whitespace, ad-hoc `'-'`, `CSSMERR_*`, non-Developer-ID,
 * mismatched `teamId`, zero (`NO_DEVELOPER_ID`), and >1 (`AMBIGUOUS_IDENTITY`) certificates.
 */
export async function resolveSigningIdentity(
  options?: ResolveSigningIdentityOptions,
): Promise<string> {
  const teamId = options?.teamId;
  if (teamId !== undefined && !TEAM_ID_PATTERN.test(teamId)) {
    failIdentity(`Invalid signing teamId: ${JSON.stringify(teamId)}`);
  }

  if (options?.identity !== undefined) {
    if (options.identity === null) {
      failIdentity('Signing identity must not be null; ad-hoc signing is forbidden');
    }
    const trimmed = options.identity.trim();
    if (trimmed.length === 0 || trimmed === '-') {
      failIdentity('Empty or ad-hoc ("-") signing identity is forbidden');
    }
    if (trimmed.includes('CSSMERR_') || /[\0\r\n]/.test(trimmed)) {
      failIdentity(
        `Rejected invalid or flagged signing identity: ${JSON.stringify(trimmed)}`,
      );
    }
    if (SHA1_PATTERN.test(trimmed)) {
      const upper = trimmed.toUpperCase();
      const matched = (await findDeveloperIds(options)).find(
        (entry) => entry.sha1 === upper,
      );
      if (!matched) {
        failIdentity(
          `Signing certificate SHA-1 ${upper} is not a valid Developer ID Application identity`,
        );
      }
      if (teamId !== undefined && matched.teamId !== teamId) {
        failIdentity(
          `Signing certificate SHA-1 ${upper} belongs to team ${matched.teamId ?? 'unknown'}, expected ${teamId}`,
        );
      }
      return matched.sha1;
    }
    if (
      !trimmed.startsWith(DEVELOPER_ID_PREFIX) ||
      trimmed.slice(DEVELOPER_ID_PREFIX.length).trim().length === 0
    ) {
      failIdentity(
        `Signing identity must start with "${DEVELOPER_ID_PREFIX}" and name a subject (got ${JSON.stringify(trimmed)})`,
      );
    }
    if (teamId !== undefined) {
      const suffixTeam = TEAM_SUFFIX_PATTERN.exec(trimmed)?.[1];
      if (suffixTeam === undefined) {
        failIdentity(
          `Signing identity ${JSON.stringify(trimmed)} lacks a (TEAMID) suffix matching required team ${teamId}`,
        );
      }
      if (suffixTeam !== teamId) {
        failIdentity(
          `Signing identity ${JSON.stringify(trimmed)} belongs to team ${suffixTeam}, expected ${teamId}`,
        );
      }
    }
    return trimmed;
  }

  const allIdentities = await findDeveloperIds(options);
  const identities =
    teamId !== undefined
      ? allIdentities.filter((entry) => entry.teamId === teamId)
      : allIdentities;
  if (identities.length === 0) {
    throw new MacosCodesignError(
      'NO_DEVELOPER_ID',
      teamId !== undefined
        ? `No valid Developer ID Application certificate found for team ${teamId}`
        : 'No valid Developer ID Application certificate found in keychain',
    );
  }
  if (identities.length > 1) {
    const names = identities
      .map((entry) => `${entry.commonName} (${entry.sha1})`)
      .join(', ');
    throw new MacosCodesignError(
      'AMBIGUOUS_IDENTITY',
      `Multiple Developer ID Application certificates found; specify identity explicitly: ${names}`,
    );
  }
  const single = identities[0];
  if (!single) {
    throw new MacosCodesignError(
      'NO_DEVELOPER_ID',
      'No valid Developer ID Application certificate',
    );
  }
  return single.commonName;
}

/** Sign a macOS `.app` bundle or Mach-O executable with a validated `Developer ID Application` identity. */
export async function signBundle(options: SignBundleOptions): Promise<void> {
  if (!options.bundlePath.startsWith('/') || /[\0\r\n]/.test(options.bundlePath)) {
    throw new MacosCodesignError(
      'COMMAND_FAILED',
      `Invalid bundlePath: ${JSON.stringify(options.bundlePath)}`,
    );
  }
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const validatedIdentity = await resolveSigningIdentity({
    identity: options.identity,
    keychain: options.keychain,
    runner,
    timeoutMs: options.timeoutMs,
  });

  const args = ['--force', '--sign', validatedIdentity];
  if (options.hardenedRuntime ?? true) args.push('--options', 'runtime');
  args.push((options.timestamp ?? true) ? '--timestamp' : '--timestamp=none');
  if (options.deep === true) args.push('--deep');
  if (options.identifier !== undefined) {
    if (!SAFE_REQUIREMENT_BUNDLE_ID_PATTERN.test(options.identifier)) {
      throw new MacosCodesignError(
        'COMMAND_FAILED',
        `Invalid signing identifier: ${JSON.stringify(options.identifier)}`,
      );
    }
    args.push('--identifier', options.identifier);
  }
  if (options.entitlementsPath !== undefined) {
    if (
      !options.entitlementsPath.startsWith('/') ||
      /[\0\r\n]/.test(options.entitlementsPath)
    ) {
      throw new MacosCodesignError('COMMAND_FAILED', 'Invalid entitlementsPath');
    }
    args.push('--entitlements', options.entitlementsPath);
  }
  args.push(options.bundlePath);

  const result = await runner.runCommand(CODESIGN_PATH, args, {
    timeoutMs: options.timeoutMs,
  });
  if (result.exitCode !== 0) {
    throw new MacosCodesignError(
      'COMMAND_FAILED',
      `codesign failed for ${options.bundlePath} (exit ${result.exitCode}): ${result.stderr.trim()}`,
    );
  }
}
