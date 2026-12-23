import type { UnixPeer } from '../../internal/local-peer';
import { verifyDeveloperIdArtifact } from './codesign-verify';
import type { MacosCommandRunner } from './runner';

/** Which app a running process has to be. */
export interface VerifyPeerAppOptions {
  readonly bundleIdentifier: string;
  /** The ten characters of the developer's Team ID. */
  readonly teamIdentifier: string;
  readonly timeoutMs?: number;
  readonly runner?: MacosCommandRunner;
}

/** The signature of a running process that is the expected app. */
export interface VerifiedPeerApp {
  readonly pid: number;
  readonly identifier: string;
  readonly teamIdentifier: string;
  /** Names this very build of the app. */
  readonly cdHash: string;
}

/**
 * Checks that a running process is the app `bundleIdentifier` signed with a Developer ID of
 * `teamIdentifier`. Throws `MacosCodesignError` with `VERIFICATION_FAILED` when it is not.
 *
 * It asks `codesign` about the process and not about its file: an update replaces the file while
 * the old program still runs, and a file says nothing about what another process loaded. A name,
 * a path or a copied bundle does not pass, because the requirement is anchored in Apple's root.
 */
export async function verifyPeerApp(
  peer: Pick<UnixPeer, 'pid'>,
  options: VerifyPeerAppOptions,
): Promise<VerifiedPeerApp> {
  const { teamIdentifier, cdHash } = await verifyDeveloperIdArtifact({
    targetPath: peer.pid,
    expectedIdentifier: options.bundleIdentifier,
    expectedTeamId: options.teamIdentifier,
    requireHardenedRuntime: true,
    deep: false,
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
    ...(options.runner && { runner: options.runner }),
  });
  return { pid: peer.pid, identifier: options.bundleIdentifier, teamIdentifier, cdHash };
}
