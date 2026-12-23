import { serializeCanonicalJson } from '../../internal/canonical-json';
import { assertTimerMs } from '../../internal/deadline';
import { hasAsciiControlChar } from './bundle-staging';
import { MacosCodesignError } from './codesign';
import {
  type CodesignEntitlementValue,
  parseCodesignEntitlements,
} from './entitlements-xml';
import {
  CODESIGN_PATH,
  createDefaultMacosCommandRunner,
  type MacosCommandRunner,
} from './runner';

/**
 * Entitlement keys forbidden by default when signing or auditing hardened
 * Developer ID macOS bundles (`com.apple.security.cs.allow-dyld-environment-variables`
 * allows arbitrary dylib injection via `DYLD_INSERT_LIBRARIES`).
 */
export const DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS: readonly string[] = Object.freeze([
  'com.apple.security.cs.allow-dyld-environment-variables',
]);

/** Options for {@link readSignedEntitlements}. */
export interface ReadSignedEntitlementsOptions {
  /** Absolute path to a signed Mach-O binary or `.app` bundle. */
  targetPath: string;
  /** Command timeout in milliseconds (validated via `assertTimerMs`). */
  timeoutMs?: number;
  /** Injectable macOS command runner. */
  runner?: MacosCommandRunner;
}

/**
 * Inspect embedded entitlements of a signed macOS binary or `.app` bundle via
 * `/usr/bin/codesign -d --entitlements - --xml <targetPath>`.
 */
export async function readSignedEntitlements(
  options: ReadSignedEntitlementsOptions,
): Promise<Record<string, CodesignEntitlementValue>> {
  if (
    !options.targetPath.startsWith('/') ||
    hasAsciiControlChar(options.targetPath) ||
    options.targetPath.split('/').includes('..')
  ) {
    throw new MacosCodesignError(
      'VERIFICATION_FAILED',
      `Invalid targetPath: ${JSON.stringify(options.targetPath)}`,
    );
  }
  assertTimerMs('ReadSignedEntitlementsOptions.timeoutMs', options.timeoutMs);
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const result = await runner.runCommand(
    CODESIGN_PATH,
    ['-d', '--entitlements', '-', '--xml', options.targetPath],
    { timeoutMs: options.timeoutMs },
  );
  if (result.exitCode !== 0) {
    throw new MacosCodesignError(
      'VERIFICATION_FAILED',
      `codesign -d --entitlements failed for ${options.targetPath} (exit ${result.exitCode}): ${result.stderr.trim()}`,
    );
  }
  return parseCodesignEntitlements(result.stdout);
}

/** Return any keys from `forbiddenKeys` that are enabled (present and not `false`) in `entitlements`. */
export function findForbiddenEntitlements(
  entitlements: Readonly<Record<string, CodesignEntitlementValue>>,
  forbiddenKeys: readonly string[],
): string[] {
  const found: string[] = [];
  for (const key of forbiddenKeys) {
    if (Object.hasOwn(entitlements, key) && entitlements[key] !== false) {
      found.push(key);
    }
  }
  return found;
}

/** Fail closed unless `observed` matches `expected` exactly (keys and canonical values). */
export function assertEntitlementsExactMatch(
  targetLabel: string,
  observed: Readonly<Record<string, CodesignEntitlementValue>>,
  expected: Readonly<Record<string, CodesignEntitlementValue>>,
): void {
  if (serializeCanonicalJson(observed) === serializeCanonicalJson(expected)) return;
  const observedKeys = Object.keys(observed).sort();
  const expectedKeys = Object.keys(expected).sort();
  const missing = expectedKeys.filter((key) => !Object.hasOwn(observed, key));
  const unexpected = observedKeys.filter((key) => !Object.hasOwn(expected, key));
  const mismatched = expectedKeys.filter(
    (key) =>
      Object.hasOwn(observed, key) &&
      serializeCanonicalJson(observed[key]) !== serializeCanonicalJson(expected[key]),
  );
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`missing=[${missing.join(', ')}]`);
  if (unexpected.length > 0) parts.push(`unexpected=[${unexpected.join(', ')}]`);
  if (mismatched.length > 0) parts.push(`mismatched=[${mismatched.join(', ')}]`);
  throw new MacosCodesignError(
    'VERIFICATION_FAILED',
    `Entitlements mismatch for ${targetLabel}: ${parts.join('; ') || 'canonical diff'}`,
  );
}
