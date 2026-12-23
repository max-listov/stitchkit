import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertTimerMs } from '../../internal/deadline';
import { messageOf } from '../../internal/error-message';
import {
  type AppBundleSigningComponent,
  type PreparedBundleComponent,
  type PreparedBundleSigningPlan,
  prepareBundleSigningPlan,
  type SignedAppBundleComponentResult,
} from './bundle-sign-plan';
import { MacosCodesignError, resolveSigningIdentity, signBundle } from './codesign';
import {
  type VerifiedBundleSignature,
  verifyDeveloperIdArtifact,
  verifySignedBundle,
} from './codesign-verify';
import {
  assertEntitlementsExactMatch,
  findForbiddenEntitlements,
  readSignedEntitlements,
} from './entitlements';
import type { CodesignEntitlementValue } from './entitlements-xml';
import { createDefaultMacosCommandRunner, type MacosCommandRunner } from './runner';

const DEFAULT_SMOKE_TIMEOUT_MS = 15_000;

/** Options for {@link signMultiComponentAppBundle}. */
export interface SignMultiComponentAppBundleOptions {
  /** Absolute path to an existing, non-symlink `.app` bundle directory. */
  bundlePath: string;
  /** Expected `CFBundleIdentifier` of the outer `.app` bundle. */
  expectedBundleId: string;
  /** Explicit Developer ID Application identity (common name or 40-hex SHA-1); omitted discovers one fail-closed. */
  identity?: string | null;
  /** Optional 10-character Apple TeamIdentifier pinning identity selection and verification across every component. */
  expectedTeamId?: string;
  /** Explicit list of nested components signed inside-out (deepest-first) without `--deep` before the outer `.app`. */
  components: readonly AppBundleSigningComponent[];
  /** Optional absolute path to an XML entitlements plist for the outer `.app`; omitting requires zero outer entitlements. */
  bundleEntitlementsPath?: string;
  /** Entitlement keys forbidden on the outer `.app` and every component (default: `DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS`). */
  forbiddenEntitlements?: readonly string[];
  /** Enable hardened runtime (`--options runtime`, default: `true`). */
  hardenedRuntime?: boolean;
  /** Include Apple secure timestamp (`--timestamp`, default: `true`; `false` passes `--timestamp=none`). */
  timestamp?: boolean;
  /** Optional keychain path passed to `/usr/bin/security find-identity` during identity discovery. */
  keychain?: string;
  /** Command timeout in milliseconds for `security` and `codesign` invocations. */
  timeoutMs?: number;
  /** Injectable macOS command runner. */
  runner?: MacosCommandRunner;
}

/** Outcome returned by {@link signMultiComponentAppBundle}. */
export interface SignMultiComponentAppBundleResult {
  bundlePath: string;
  identity: string;
  /** Exact bundle-relative signing order executed (deepest nested components first, `'.'` outer bundle last). */
  signingOrder: readonly string[];
  signature: VerifiedBundleSignature;
  bundleEntitlements: Record<string, CodesignEntitlementValue>;
  components: readonly SignedAppBundleComponentResult[];
}

/** Options for {@link verifyMultiComponentAppBundle}. */
export interface VerifyMultiComponentAppBundleOptions {
  /** Absolute path to an existing, non-symlink signed `.app` bundle directory. */
  bundlePath: string;
  /** Expected `CFBundleIdentifier` of the outer `.app` bundle. */
  expectedBundleId: string;
  /** Optional 10-character Apple TeamIdentifier required on the outer `.app` and every component. */
  expectedTeamId?: string;
  /** Nested components audited for Developer ID signatures, entitlements isolation, and optional smoke execution. */
  components: readonly AppBundleSigningComponent[];
  /** Optional absolute path to the expected XML entitlements plist of the outer `.app`; omitting requires zero outer entitlements. */
  bundleEntitlementsPath?: string;
  /** Entitlement keys forbidden on the outer `.app` and every component (default: `DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS`). */
  forbiddenEntitlements?: readonly string[];
  /** Require hardened runtime on the outer `.app` and components unless overridden per component (default: `true`). */
  requireHardenedRuntime?: boolean;
  /** Command timeout in milliseconds for `codesign` invocations. */
  timeoutMs?: number;
  /** Injectable macOS command runner. */
  runner?: MacosCommandRunner;
}

/** Outcome returned by {@link verifyMultiComponentAppBundle}. */
export interface VerifyMultiComponentAppBundleResult {
  bundlePath: string;
  signature: VerifiedBundleSignature;
  bundleEntitlements: Record<string, CodesignEntitlementValue>;
  components: readonly SignedAppBundleComponentResult[];
}

async function runComponentSmoke(
  component: PreparedBundleComponent,
  runner: MacosCommandRunner,
): Promise<{ exitCode: number; stdout: string } | null> {
  const smoke = component.smoke;
  if (smoke === undefined) return null;
  let result: Awaited<ReturnType<MacosCommandRunner['runCommand']>>;
  try {
    result = await runner.runCommand(component.fullPath, smoke.args, {
      timeoutMs: smoke.timeoutMs ?? DEFAULT_SMOKE_TIMEOUT_MS,
      ...(smoke.env !== undefined ? { env: smoke.env } : {}),
    });
  } catch (cause) {
    throw new MacosCodesignError(
      'VERIFICATION_FAILED',
      `Post-sign smoke execution error for ${component.relativePath}: ${messageOf(cause)}`,
      { cause },
    );
  }
  const expectedExit = smoke.expectedExitCode ?? 0;
  if (result.exitCode !== expectedExit) {
    throw new MacosCodesignError(
      'VERIFICATION_FAILED',
      `Post-sign smoke failed for ${component.relativePath}: expected exit ${expectedExit}, observed ${result.exitCode}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`,
    );
  }
  if (smoke.expectedStdout !== undefined) {
    const matched =
      typeof smoke.expectedStdout === 'string'
        ? result.stdout.includes(smoke.expectedStdout)
        : new RegExp(
            smoke.expectedStdout.source,
            smoke.expectedStdout.flags.replace(/[gy]/g, ''),
          ).test(result.stdout);
    if (!matched) {
      throw new MacosCodesignError(
        'VERIFICATION_FAILED',
        `Post-sign smoke stdout mismatch for ${component.relativePath}`,
      );
    }
  }
  return { exitCode: result.exitCode, stdout: result.stdout };
}

async function verifyPreparedMultiComponentBundle(params: {
  plan: PreparedBundleSigningPlan;
  expectedBundleId: string;
  expectedTeamId: string | undefined;
  requireHardenedRuntime: boolean;
  timeoutMs: number | undefined;
  runner: MacosCommandRunner;
}): Promise<VerifyMultiComponentAppBundleResult> {
  const { plan, runner, timeoutMs } = params;
  const signature = await verifySignedBundle({
    bundlePath: plan.bundlePath,
    expectedBundleId: params.expectedBundleId,
    expectedTeamId: params.expectedTeamId,
    requireHardenedRuntime: params.requireHardenedRuntime,
    timeoutMs,
    runner,
  });

  const observedBundleEntitlements = await readSignedEntitlements({
    targetPath: plan.bundlePath,
    timeoutMs,
    runner,
  });
  const bundleForbidden = findForbiddenEntitlements(
    observedBundleEntitlements,
    plan.forbiddenKeys,
  );
  if (bundleForbidden.length > 0) {
    throw new MacosCodesignError(
      'VERIFICATION_FAILED',
      `Signed bundle ${plan.bundlePath} enables forbidden entitlement(s): ${bundleForbidden.join(', ')}`,
    );
  }
  assertEntitlementsExactMatch(
    plan.bundlePath,
    observedBundleEntitlements,
    plan.bundleEntitlements.expected,
  );

  const pinnedTeamId = params.expectedTeamId ?? signature.teamIdentifier;
  const verifiedComponents: SignedAppBundleComponentResult[] = [];
  for (const component of plan.components) {
    const compSig = await verifyDeveloperIdArtifact({
      targetPath: component.fullPath,
      expectedIdentifier: component.identifier,
      expectedTeamId: pinnedTeamId,
      requireHardenedRuntime: component.hardenedRuntime ?? params.requireHardenedRuntime,
      deep: false,
      timeoutMs,
      runner,
    });
    if (compSig.identifier === null || compSig.identifier.length === 0) {
      throw new MacosCodesignError(
        'VERIFICATION_FAILED',
        `Signed component ${component.relativePath} has no CodeDirectory identifier`,
      );
    }
    const observedEntitlements = await readSignedEntitlements({
      targetPath: component.fullPath,
      timeoutMs,
      runner,
    });
    const compForbidden = findForbiddenEntitlements(
      observedEntitlements,
      plan.forbiddenKeys,
    );
    if (compForbidden.length > 0) {
      throw new MacosCodesignError(
        'VERIFICATION_FAILED',
        `Signed component ${component.relativePath} enables forbidden entitlement(s): ${compForbidden.join(', ')}`,
      );
    }
    assertEntitlementsExactMatch(
      component.relativePath,
      observedEntitlements,
      component.entitlements.expected,
    );
    verifiedComponents.push({
      relativePath: component.relativePath,
      fullPath: component.fullPath,
      identifier: compSig.identifier,
      teamIdentifier: compSig.teamIdentifier,
      cdHash: compSig.cdHash,
      hasHardenedRuntime: compSig.hasHardenedRuntime,
      entitlements: observedEntitlements,
      smoke: null,
    });
  }

  for (const [index, component] of plan.components.entries()) {
    const smokeOutcome = await runComponentSmoke(component, runner);
    const entry = verifiedComponents[index];
    if (entry !== undefined) entry.smoke = smokeOutcome;
  }

  return {
    bundlePath: plan.bundlePath,
    signature,
    bundleEntitlements: observedBundleEntitlements,
    components: verifiedComponents,
  };
}

/**
 * Sign a multi-component macOS `.app` bundle strictly inside-out (deepest nested
 * components first, outer `.app` bundle last, never passing `--deep` during signing)
 * with per-component staged `0o600` entitlements, then verify `codesign --verify --deep --strict`,
 * audit entitlements isolation on the outer `.app` and every component, and run optional
 * post-sign execution smoke checks.
 */
export async function signMultiComponentAppBundle(
  options: SignMultiComponentAppBundleOptions,
): Promise<SignMultiComponentAppBundleResult> {
  assertTimerMs('SignMultiComponentAppBundleOptions.timeoutMs', options.timeoutMs);
  const plan = await prepareBundleSigningPlan({
    bundlePath: options.bundlePath,
    expectedBundleId: options.expectedBundleId,
    components: options.components,
    bundleEntitlementsPath: options.bundleEntitlementsPath,
    forbiddenEntitlements: options.forbiddenEntitlements,
  });
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const identity = await resolveSigningIdentity({
    identity: options.identity,
    teamId: options.expectedTeamId,
    keychain: options.keychain,
    timeoutMs: options.timeoutMs,
    runner,
  });

  const defaultHardenedRuntime = options.hardenedRuntime ?? true;
  const timestamp = options.timestamp ?? true;
  const needsEntitlementStaging =
    plan.bundleEntitlements.bytes !== null ||
    plan.components.some((comp) => comp.entitlements.bytes !== null);

  let stagingDir: string | undefined;
  try {
    const stagedPaths = new Map<Uint8Array, string>();
    if (needsEntitlementStaging) {
      stagingDir = await mkdtemp(join(tmpdir(), 'stitchkit-codesign-'));
      let counter = 0;
      const stageBytes = async (
        bytes: Uint8Array | null,
      ): Promise<string | undefined> => {
        if (bytes === null || stagingDir === undefined) return undefined;
        const existing = stagedPaths.get(bytes);
        if (existing !== undefined) return existing;
        counter += 1;
        const stagedPath = join(stagingDir, `entitlements-${counter}.plist`);
        await writeFile(stagedPath, bytes, { mode: 0o600 });
        stagedPaths.set(bytes, stagedPath);
        return stagedPath;
      };
      await stageBytes(plan.bundleEntitlements.bytes);
      for (const component of plan.components) {
        await stageBytes(component.entitlements.bytes);
      }
    }

    const signingOrder: string[] = [];
    for (const component of plan.components) {
      await signBundle({
        bundlePath: component.fullPath,
        identity,
        hardenedRuntime: component.hardenedRuntime ?? defaultHardenedRuntime,
        timestamp,
        deep: false,
        identifier: component.identifier,
        entitlementsPath:
          component.entitlements.bytes !== null
            ? stagedPaths.get(component.entitlements.bytes)
            : undefined,
        keychain: options.keychain,
        timeoutMs: options.timeoutMs,
        runner,
      });
      signingOrder.push(component.relativePath);
    }

    await signBundle({
      bundlePath: plan.bundlePath,
      identity,
      hardenedRuntime: defaultHardenedRuntime,
      timestamp,
      deep: false,
      entitlementsPath:
        plan.bundleEntitlements.bytes !== null
          ? stagedPaths.get(plan.bundleEntitlements.bytes)
          : undefined,
      keychain: options.keychain,
      timeoutMs: options.timeoutMs,
      runner,
    });
    signingOrder.push('.');

    const verified = await verifyPreparedMultiComponentBundle({
      plan,
      expectedBundleId: options.expectedBundleId,
      expectedTeamId: options.expectedTeamId,
      requireHardenedRuntime: defaultHardenedRuntime,
      timeoutMs: options.timeoutMs,
      runner,
    });

    return {
      bundlePath: verified.bundlePath,
      identity,
      signingOrder,
      signature: verified.signature,
      bundleEntitlements: verified.bundleEntitlements,
      components: verified.components,
    };
  } finally {
    if (stagingDir !== undefined) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * Verify an already-signed multi-component macOS `.app` bundle via
 * `codesign --verify --deep --strict`, per-component Apple-anchored Developer ID
 * signature checks, strict entitlements isolation audits, and optional post-sign
 * execution smoke checks.
 */
export async function verifyMultiComponentAppBundle(
  options: VerifyMultiComponentAppBundleOptions,
): Promise<VerifyMultiComponentAppBundleResult> {
  assertTimerMs('VerifyMultiComponentAppBundleOptions.timeoutMs', options.timeoutMs);
  const plan = await prepareBundleSigningPlan({
    bundlePath: options.bundlePath,
    expectedBundleId: options.expectedBundleId,
    components: options.components,
    bundleEntitlementsPath: options.bundleEntitlementsPath,
    forbiddenEntitlements: options.forbiddenEntitlements,
  });
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  return verifyPreparedMultiComponentBundle({
    plan,
    expectedBundleId: options.expectedBundleId,
    expectedTeamId: options.expectedTeamId,
    requireHardenedRuntime: options.requireHardenedRuntime ?? true,
    timeoutMs: options.timeoutMs,
    runner,
  });
}
