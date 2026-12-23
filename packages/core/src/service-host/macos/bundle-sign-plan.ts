import { lstat, realpath } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import { readRegularFile } from '../../files/regular-file';
import { assertTimerMs } from '../../internal/deadline';
import { messageOf } from '../../internal/error-message';
import { assertNonNegativeSafeInteger } from '../../internal/positive-integer';
import { hasAsciiControlChar } from './bundle-staging';
import { MacosCodesignError } from './codesign';
import {
  DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS,
  findForbiddenEntitlements,
} from './entitlements';
import {
  type CodesignEntitlementValue,
  parseCodesignEntitlements,
} from './entitlements-xml';
import { isPathWithinDirectory, macosPathKey } from './runner';

const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]+$/;
const EMPTY_ENTITLEMENTS: Readonly<Record<string, CodesignEntitlementValue>> =
  Object.freeze({});

/** Post-sign execution smoke check verifying a signed helper starts intact (for example, Bun `__BUN` payload integrity). */
export interface AppBundleComponentSmoke {
  /** Arguments passed to the signed executable (for example, `['--version']`). */
  args: readonly string[];
  /** Expected process exit code (`0..255`, default: `0`). */
  expectedExitCode?: number;
  /** Optional substring or pattern that `stdout` must match. */
  expectedStdout?: string | RegExp;
  /** Execution timeout in milliseconds (default: `15_000`). */
  timeoutMs?: number;
  /** Additional environment variables added on top of the command runner's declared environment. */
  env?: Record<string, string>;
}

/** One nested executable or sub-bundle inside an `.app` signed before the outer bundle. */
export interface AppBundleSigningComponent {
  /** Clean bundle-relative path (for example, `'Contents/Helpers/app-server'`), strictly inside the `.app` root. */
  relativePath: string;
  /** Optional absolute path to an XML entitlements plist; omitting requires zero embedded entitlements. */
  entitlementsPath?: string;
  /** Optional explicit code-signing identifier (`codesign --identifier`) also enforced during verification. */
  identifier?: string;
  /** Enable or require hardened runtime for this component (default: inherits bundle option, which defaults to `true`). */
  hardenedRuntime?: boolean;
  /** Optional post-sign smoke command executed after signature and entitlements verification pass. */
  smoke?: AppBundleComponentSmoke;
}

/** Verified signature, entitlements, and optional smoke outcome for one nested `.app` component. */
export interface SignedAppBundleComponentResult {
  relativePath: string;
  fullPath: string;
  identifier: string;
  teamIdentifier: string;
  cdHash: string;
  hasHardenedRuntime: boolean;
  entitlements: Record<string, CodesignEntitlementValue>;
  smoke: { exitCode: number; stdout: string } | null;
}

/** Internal parsed entitlements payload prepared prior to signing or auditing. */
export interface PreparedEntitlements {
  bytes: Uint8Array | null;
  expected: Readonly<Record<string, CodesignEntitlementValue>>;
}

/** Internal validated component ready for inside-out signing and auditing. */
export interface PreparedBundleComponent {
  relativePath: string;
  fullPath: string;
  depth: number;
  originalIndex: number;
  identifier: string | undefined;
  hardenedRuntime: boolean | undefined;
  entitlements: PreparedEntitlements;
  smoke: AppBundleComponentSmoke | undefined;
}

/** Internal validated bundle signing/verification plan sorted strictly deepest-first. */
export interface PreparedBundleSigningPlan {
  bundlePath: string;
  forbiddenKeys: readonly string[];
  bundleEntitlements: PreparedEntitlements;
  components: readonly PreparedBundleComponent[];
}

function failCommand(message: string, cause?: unknown): never {
  throw new MacosCodesignError(
    'COMMAND_FAILED',
    message,
    cause !== undefined ? { cause } : undefined,
  );
}

function assertCleanAbsolutePath(label: string, targetPath: string): string {
  if (
    !targetPath.startsWith('/') ||
    hasAsciiControlChar(targetPath) ||
    targetPath.split('/').includes('..')
  ) {
    failCommand(`${label} must be a clean absolute path: ${JSON.stringify(targetPath)}`);
  }
  return posix.normalize(targetPath).replace(/\/+$/, '') || '/';
}

async function validateAppBundleDir(rawBundlePath: string): Promise<{
  bundlePath: string;
  canonicalBundlePath: string;
}> {
  const bundlePath = assertCleanAbsolutePath('bundlePath', rawBundlePath);
  const lowered = bundlePath.toLowerCase();
  if (!lowered.endsWith('.app') || basename(lowered) === '.app') {
    failCommand(`bundlePath must end with ".app": ${JSON.stringify(rawBundlePath)}`);
  }
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(bundlePath);
  } catch (cause) {
    failCommand(
      `Bundle directory does not exist at ${bundlePath}: ${messageOf(cause)}`,
      cause,
    );
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    failCommand(`bundlePath must be a non-symlink directory: ${bundlePath}`);
  }
  const canonicalBundlePath = await realpath(bundlePath);
  return { bundlePath, canonicalBundlePath };
}

function validateRelativeComponentPath(rawRelativePath: string): string {
  if (
    rawRelativePath.length === 0 ||
    rawRelativePath.startsWith('/') ||
    rawRelativePath.includes('\\') ||
    hasAsciiControlChar(rawRelativePath)
  ) {
    failCommand(
      `Component relativePath must be a clean bundle-relative path: ${JSON.stringify(rawRelativePath)}`,
    );
  }
  const segments = rawRelativePath.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      failCommand(
        `Component relativePath must not contain empty, ".", or ".." segments: ${JSON.stringify(rawRelativePath)}`,
      );
    }
  }
  return segments.join('/');
}

function validateForbiddenEntitlementKeys(
  keys: readonly string[] | undefined,
): readonly string[] {
  const list = keys ?? DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS;
  for (const key of list) {
    if (key.length === 0 || hasAsciiControlChar(key)) {
      failCommand(`Invalid forbidden entitlement key: ${JSON.stringify(key)}`);
    }
  }
  return list;
}

async function prepareEntitlements(
  label: string,
  entitlementsPath: string | undefined,
  forbiddenKeys: readonly string[],
  cache: Map<string, PreparedEntitlements>,
): Promise<PreparedEntitlements> {
  if (entitlementsPath === undefined) {
    return { bytes: null, expected: EMPTY_ENTITLEMENTS };
  }
  const cleanPath = assertCleanAbsolutePath(
    `${label}.entitlementsPath`,
    entitlementsPath,
  );
  const cached = cache.get(cleanPath);
  if (cached !== undefined) return cached;

  let bytes: Uint8Array;
  try {
    bytes = await readRegularFile(cleanPath);
  } catch (cause) {
    failCommand(
      `Unable to read entitlements file ${cleanPath}: ${messageOf(cause)}`,
      cause,
    );
  }
  const expected = parseCodesignEntitlements(new TextDecoder().decode(bytes));
  const forbidden = findForbiddenEntitlements(expected, forbiddenKeys);
  if (forbidden.length > 0) {
    throw new MacosCodesignError(
      'VERIFICATION_FAILED',
      `Entitlements file ${cleanPath} for ${label} enables forbidden entitlement(s): ${forbidden.join(', ')}`,
    );
  }
  const prepared: PreparedEntitlements = { bytes, expected };
  cache.set(cleanPath, prepared);
  return prepared;
}

function validateSmokeConfig(label: string, smoke: AppBundleComponentSmoke): void {
  assertTimerMs(`${label}.smoke.timeoutMs`, smoke.timeoutMs);
  assertNonNegativeSafeInteger(`${label}.smoke.expectedExitCode`, smoke.expectedExitCode);
  if (smoke.expectedExitCode !== undefined && smoke.expectedExitCode > 255) {
    throw new RangeError(
      `${label}.smoke.expectedExitCode must be between 0 and 255, received ${smoke.expectedExitCode}`,
    );
  }
  for (const arg of smoke.args) {
    if (arg.includes('\0')) {
      failCommand(`${label}.smoke.args must not contain NUL bytes`);
    }
  }
}

/** Validate a multi-component `.app` bundle, stage-load entitlements, and sort components strictly deepest-first. */
export async function prepareBundleSigningPlan(options: {
  bundlePath: string;
  expectedBundleId: string;
  components: readonly AppBundleSigningComponent[];
  bundleEntitlementsPath: string | undefined;
  forbiddenEntitlements: readonly string[] | undefined;
}): Promise<PreparedBundleSigningPlan> {
  if (!SAFE_IDENTIFIER_PATTERN.test(options.expectedBundleId)) {
    throw new MacosCodesignError(
      'VERIFICATION_FAILED',
      `Invalid expectedBundleId for code requirement: ${JSON.stringify(options.expectedBundleId)}`,
    );
  }
  const forbiddenKeys = validateForbiddenEntitlementKeys(options.forbiddenEntitlements);
  const { bundlePath, canonicalBundlePath } = await validateAppBundleDir(
    options.bundlePath,
  );
  const entitlementsCache = new Map<string, PreparedEntitlements>();
  const bundleEntitlements = await prepareEntitlements(
    'bundle',
    options.bundleEntitlementsPath,
    forbiddenKeys,
    entitlementsCache,
  );

  const seen = new Set<string>();
  const realSeen = new Set<string>();
  const prepared: PreparedBundleComponent[] = [];
  for (const [originalIndex, component] of options.components.entries()) {
    const relativePath = validateRelativeComponentPath(component.relativePath);
    const dedupeKey = macosPathKey(relativePath);
    if (seen.has(dedupeKey)) {
      failCommand(`Duplicate component path in bundle signing plan: ${relativePath}`);
    }
    seen.add(dedupeKey);

    if (
      component.identifier !== undefined &&
      !SAFE_IDENTIFIER_PATTERN.test(component.identifier)
    ) {
      failCommand(
        `Invalid signing identifier for ${relativePath}: ${JSON.stringify(component.identifier)}`,
      );
    }

    const fullPath = join(bundlePath, relativePath);
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(fullPath);
    } catch (cause) {
      failCommand(
        `Declared bundle component does not exist at ${fullPath}: ${messageOf(cause)}`,
        cause,
      );
    }
    if (stats.isSymbolicLink() || (!stats.isFile() && !stats.isDirectory())) {
      failCommand(
        `Declared bundle component must be a regular file or nested bundle directory (never a symlink): ${relativePath}`,
      );
    }
    const realComponentPath = await realpath(fullPath);
    if (
      !isPathWithinDirectory(realComponentPath, canonicalBundlePath) ||
      macosPathKey(realComponentPath) === macosPathKey(canonicalBundlePath)
    ) {
      failCommand(
        `Declared bundle component resolves outside ${bundlePath}: ${relativePath}`,
      );
    }
    const realDedupeKey = macosPathKey(realComponentPath);
    if (realSeen.has(realDedupeKey)) {
      failCommand(
        `Duplicate canonical component path in bundle signing plan: ${relativePath}`,
      );
    }
    realSeen.add(realDedupeKey);
    if (component.smoke !== undefined) {
      if (!stats.isFile()) {
        failCommand(
          `Post-sign smoke check requires a regular executable file, but ${relativePath} is a directory`,
        );
      }
      validateSmokeConfig(relativePath, component.smoke);
    }

    const entitlements = await prepareEntitlements(
      relativePath,
      component.entitlementsPath,
      forbiddenKeys,
      entitlementsCache,
    );
    prepared.push({
      relativePath,
      fullPath,
      depth: relativePath.split('/').length,
      originalIndex,
      identifier: component.identifier,
      hardenedRuntime: component.hardenedRuntime,
      entitlements,
      smoke: component.smoke,
    });
  }

  // Strictly inside-out: deeper nested components first, preserving declaration order on ties.
  prepared.sort(
    (left, right) => right.depth - left.depth || left.originalIndex - right.originalIndex,
  );
  return {
    bundlePath,
    forbiddenKeys,
    bundleEntitlements,
    components: prepared,
  };
}
