/**
 * The two halves of self-update: an update *check* that can never hurt, and an
 * update *apply* that can never leave a broken binary behind.
 *
 * They are separate on purpose. A check that replaces the binary by itself turns
 * every invocation into a possible surprise, and a check that can fail loudly
 * turns an unreachable network into a broken tool. So: the check is bounded, at
 * most once per interval, and silent on every failure; replacing the binary is
 * an explicit command.
 */
import { unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { isSafeFetchPrivacyRefusal } from '../../internal/safe-fetch-error';
import { fetchGuarded, readCapped } from '../../internal/secure-fetch';
import {
  type CliBuildAsset,
  type CliBuildManifest,
  CliBuildManifestSchema,
  type CliBuildTarget,
  currentCliBuildTarget,
  selectCliBuildAsset,
} from './manifest';
import { downloadCliAsset } from './resumable-download';
import {
  type CliSignatureVerdict,
  type CliTrustRoot,
  CliTrustRootSchema,
  cliSignatureAccepted,
  freezeTrustRoot,
  isUnenforcedEmptyTrustRoot,
  verifyCliManifest,
} from './signature';
import {
  decodeCliAssetFile,
  keepReplacedBinary,
  publishStagedBinary,
  restoreBackupStreamingSync,
  type StagedCliBinary,
  verifyStagedCandidate,
} from './streaming-stage';
import {
  type CliUpdateDeltaConfig,
  resolveCliUpdateDeltaConfig,
  tryApplyCliUpdateDelta,
} from './update-delta';

export type { CliUpdateDeltaConfig };

const DEFAULT_CHECK_TIMEOUT_MS = 2_000;
const DEFAULT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1_000;
/** A build is tens of megabytes; on a slow link that is minutes, and silence is what ends it. */
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const MANIFEST_MAX_BYTES = 256 * 1_024;
/** A compiled single-platform CLI is tens of megabytes; this is the ceiling. */
const DEFAULT_MAX_ASSET_BYTES = 256 * 1_024 * 1_024;

export interface CliUpdateCheckConfig {
  manifestUrl: string;
  currentVersion: string;
  /** At most one network check per interval; default 24 h. */
  intervalMs?: number;
  /** When the last check happened, from the application's own state. */
  lastCheckedAt?: number;
  now?: number;
  /** Header+body deadline for the check; default 2 s. */
  timeoutMs?: number;
  target?: CliBuildTarget;
  allowPrivateHosts?: boolean;
  /**
   * Keys this build trusts. With none, nothing is enforced and the verdict says
   * so out loud (`unenforced`) rather than leaving "checked" to be assumed.
   */
  trust?: CliTrustRoot;
}

/**
 * Four answers, never three. "Could not ask" is not "up to date": collapsing
 * them is how a tool goes quiet about its own staleness for months.
 */
export type CliUpdateCheck =
  | { status: 'skipped'; nextCheckAt: number }
  | { status: 'current'; version: string; signature?: CliSignatureVerdict }
  | {
      status: 'outdated';
      version: string;
      manifest: CliBuildManifest;
      asset?: CliBuildAsset;
      /** What the signature check concluded — always present once it ran. */
      signature?: CliSignatureVerdict;
    }
  | { status: 'unknown'; reason: string };

interface ParsedVersion {
  numbers: readonly number[];
  prerelease: string | undefined;
}

const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseVersion(value: string): ParsedVersion | undefined {
  const match = SEMVER_PATTERN.exec(value.trim());
  if (!match) return undefined;
  const numbers = [match[1], match[2], match[3]].map((part) => Number(part));
  if (numbers.some((part) => !Number.isSafeInteger(part))) return undefined;
  const prerelease = match[4];
  if (prerelease?.split('.').some((part) => /^0\d+$/.test(part))) {
    return undefined;
  }
  return { numbers, prerelease };
}

/**
 * Compare two versions, or refuse to. `undefined` means "these are not
 * comparable", which the caller reports as unknown rather than guessing an
 * order — an update prompt derived from a guess is worse than no prompt.
 */
export function compareCliVersions(left: string, right: string): number | undefined {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return undefined;
  for (let index = 0; index < 3; index++) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  // A prerelease precedes its own release: 1.2.0-rc.1 < 1.2.0.
  if (a.prerelease === undefined) return 1;
  if (b.prerelease === undefined) return -1;
  const leftParts = a.prerelease.split('.');
  const rightParts = b.prerelease.split('.');
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === rightPart) continue;
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    if (leftNumeric) {
      // Numeric prerelease identifiers can exceed Number's exact range.
      const leftDigits = leftPart.replace(/^0+(?=\d)/, '');
      const rightDigits = rightPart.replace(/^0+(?=\d)/, '');
      if (leftDigits.length !== rightDigits.length)
        return leftDigits.length < rightDigits.length ? -1 : 1;
      if (leftDigits === rightDigits) continue;
      return leftDigits < rightDigits ? -1 : 1;
    }
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

/** Ask whether a newer build exists. Never throws; never blocks for long. */
export async function checkCliUpdate(config: CliUpdateCheckConfig): Promise<CliUpdateCheck> {
  const now = config.now ?? Date.now();
  const interval = config.intervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  if (config.lastCheckedAt !== undefined && now - config.lastCheckedAt < interval) {
    return { status: 'skipped', nextCheckAt: config.lastCheckedAt + interval };
  }
  try {
    const response = await fetchGuarded(
      config.manifestUrl,
      config.allowPrivateHosts ?? false,
      {
        timeoutMs: config.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
        bodyTimeoutMs: config.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
        maxResponseBytes: MANIFEST_MAX_BYTES,
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'unknown', reason: `manifest responded ${response.status}` };
    }
    const body = await readCapped(response, MANIFEST_MAX_BYTES);
    if (!body) return { status: 'unknown', reason: 'manifest is larger than expected' };
    const parsed = CliBuildManifestSchema.safeParse(JSON.parse(body.toString('utf8')));
    if (!parsed.success) return { status: 'unknown', reason: 'manifest did not validate' };
    const manifest = parsed.data;
    const order = compareCliVersions(config.currentVersion, manifest.version);
    if (order === undefined) {
      return {
        status: 'unknown',
        reason: `cannot compare ${config.currentVersion} with ${manifest.version}`,
      };
    }
    const verdict = verifyCliManifest(manifest, manifest.signature, config.trust);
    if (order >= 0)
      return { status: 'current', version: manifest.version, signature: verdict };
    if (!cliSignatureAccepted(verdict)) {
      // Not a fifth status. `outdated` is an instruction to install, and we have
      // not established that there is a newer build worth installing — only that
      // a document claims one. "Could not ask" is the honest class for that, and
      // the reason names which check refused, so it is never mistaken for a
      // network failure.
      return { status: 'unknown', reason: `manifest signature: ${verdict}` };
    }
    const asset = selectCliBuildAsset(manifest, config.target ?? currentCliBuildTarget());
    return {
      status: 'outdated',
      version: manifest.version,
      manifest,
      ...(asset && { asset }),
      signature: verdict,
    };
  } catch (error) {
    // The boundary refusing an address and the network failing are both
    // "could not ask", and only one of them has a switch. Relaying the guard's
    // own sentence made a self-hosted endpoint look like a timeout, so the
    // remedy is named here, where the field that holds it is declared.
    if (isSafeFetchPrivacyRefusal(error)) {
      return {
        status: 'unknown',
        reason:
          `${error.message} — the manifest endpoint is not public. Set ` +
          '`allowPrivateHosts` if it is your own deployment; the download keeps ' +
          'its own setting, because an asset URL comes from the document.',
      };
    }
    return {
      status: 'unknown',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface CliUpdateApplyConfig {
  asset: CliBuildAsset;
  /** The file to replace; defaults to the running executable. */
  targetPath?: string;
  /**
   * How long the download may take, in milliseconds — bounding the response headers and,
   * separately, the body. Default 1 800 000 (30 minutes).
   */
  timeoutMs?: number;
  /**
   * End the download when nothing arrives for this many milliseconds — no response yet, or no
   * chunk since the last one. Default 30 000 when `timeoutMs` is not set either; with a
   * declared `timeoutMs` there is none unless set.
   */
  idleTimeoutMs?: number;
  /**
   * Keep the transfer in this file between attempts so an interrupted download continues via
   * `Range`/`If-Range`. `<partialPath>.json` and `<partialPath>.lock` sit beside it and are
   * removed once decoded. Unset: streams into a temporary staging file beside `targetPath`.
   */
  partialPath?: string;
  maxBytes?: number;
  allowPrivateHosts?: boolean;
  /** Signed manifest the asset came from, checked with `trust` before any download. */
  manifest?: CliBuildManifest;
  /**
   * Keys this build trusts. When non-empty, validated with {@link CliTrustRootSchema}, frozen,
   * and verified against `manifest` and every signed asset field before any fetch; `{ keys: {} }`
   * retains documented `'unenforced'` behaviour (ADR 0193).
   */
  trust?: CliTrustRoot;
  /** Save the replaced executable here (with its mode) after verification and before rename. */
  backupPath?: string;
  /**
   * Run against an isolated executable copy beside `targetPath` before backup/replacement.
   * Throwing or exceeding `verifyTimeoutMs` removes both candidate and staging and leaves the
   * target and any previous backup untouched.
   */
  verify?: (candidatePath: string, signal: AbortSignal) => void | Promise<void>;
  /** How long `verify` may take, in milliseconds; its `signal` aborts at the deadline. Default 30 000. */
  verifyTimeoutMs?: number;
  /** Opt-in `zstd --patch-from` delta delivery with transparent fallback to the full asset. */
  delta?: boolean | CliUpdateDeltaConfig;
}

export interface AppliedCliUpdate {
  path: string;
  bytes: number;
  sha256: string;
  /** Where the replaced bytes were kept, when a backup was asked for and there was one. */
  backupPath?: string;
  /** Digest of the replaced bytes — what `rollbackCliUpdate` expects to find. */
  backupSha256?: string;
  /** Whether the installed binary arrived as a binary delta or a full asset download. */
  delivery?: 'full' | 'delta';
}

function assertTrustedManifest(config: CliUpdateApplyConfig): void {
  if (config.trust === undefined || isUnenforcedEmptyTrustRoot(config.trust)) return;
  // Before the fetch, deliberately. A signature checked after the download is
  // a signature checked after the bytes were already on the machine, and the
  // refusal it produces is a cleanup problem rather than a refusal.
  const parsedTrust = CliTrustRootSchema.safeParse(config.trust);
  if (!parsedTrust.success) {
    throw new Error(
      '[stitchkit] update: refusing to install — trust root must contain valid Ed25519 keys',
      { cause: parsedTrust.error },
    );
  }
  if (!config.manifest) {
    throw new Error('[stitchkit] update: a trust root needs the manifest the asset came from');
  }
  const trust = freezeTrustRoot(parsedTrust.data);
  const verdict = verifyCliManifest(config.manifest, config.manifest.signature, trust);
  if (verdict !== 'valid') {
    throw new Error(`[stitchkit] update: refusing to install — manifest signature ${verdict}`);
  }
  if (
    !config.manifest.assets.some(
      (asset) =>
        asset.sha256 === config.asset.sha256 &&
        asset.size === config.asset.size &&
        asset.compression === config.asset.compression &&
        asset.platform === config.asset.platform &&
        asset.arch === config.asset.arch,
    )
  ) {
    // The signature covers the manifest's assets (target, compression, size, digest).
    // An asset whose signed fields disagree is outside everything that was proven.
    throw new Error('[stitchkit] update: the asset is not one the signed manifest names');
  }
}

/**
 * Download, verify and replace the binary without buffering the whole binary in RAM.
 *
 * The digest is taken over the decompressed bytes — the file that will be executed —
 * while streaming into a staging file in the target's directory, and the last step is
 * an atomic rename inside that directory, so the executable on the PATH is either the
 * old one or the new one and never a partial write.
 */
export async function applyCliUpdate(config: CliUpdateApplyConfig): Promise<AppliedCliUpdate> {
  const target = config.targetPath ?? process.execPath;
  // Before any filesystem or HTTP I/O: invalid options refuse cleanly up front.
  assertTimerMs('[stitchkit] update: timeoutMs', config.timeoutMs);
  assertTimerMs('[stitchkit] update: idleTimeoutMs', config.idleTimeoutMs);
  assertTimerMs('[stitchkit] update: verifyTimeoutMs', config.verifyTimeoutMs);
  assertPositiveSafeInteger('[stitchkit] update: maxBytes', config.maxBytes, RangeError);
  const deltaConfig = resolveCliUpdateDeltaConfig(config.delta);
  assertTrustedManifest(config);

  const maxBytes = config.maxBytes ?? DEFAULT_MAX_ASSET_BYTES;
  // The defaults are a pair: a declared `timeoutMs` keeps meaning exactly what it did.
  const idleTimeoutMs =
    config.idleTimeoutMs !== undefined || config.timeoutMs === undefined
      ? (config.idleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS)
      : undefined;

  let staged: StagedCliBinary | undefined;
  let delivery: 'full' | 'delta' = 'full';
  if (deltaConfig !== undefined) {
    staged = await tryApplyCliUpdateDelta({
      target,
      asset: config.asset,
      maxBytes,
      allowPrivateHosts: config.allowPrivateHosts ?? false,
      idleTimeoutMs,
      deltaConfig,
    });
    if (staged !== undefined) delivery = 'delta';
  }
  if (staged === undefined) {
    // Bounded by the size the manifest declares — which, with a trust root, is a
    // signed number. Unbounded, a small archive expands past the budget before any
    // digest can disagree with it.
    staged = await downloadCliAsset(
      {
        url: new URL(config.asset.url),
        sha256: config.asset.sha256,
        allowPrivateHosts: config.allowPrivateHosts ?? false,
        maxBytes,
        timeoutMs: config.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS,
        stagingDir: dirname(target),
        ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
        ...(config.partialPath !== undefined && { partialPath: config.partialPath }),
      },
      (filePath) => decodeCliAssetFile(filePath, target, config.asset, maxBytes),
    );
  }

  let published = false;
  try {
    if (config.verify) {
      await verifyStagedCandidate(
        target,
        staged.stagedPath,
        config.verify,
        config.verifyTimeoutMs,
      );
    }
    const backup = config.backupPath
      ? await keepReplacedBinary(target, config.backupPath)
      : undefined;
    await publishStagedBinary(staged.stagedPath, target);
    published = true;
    return {
      path: target,
      bytes: staged.bytes,
      sha256: staged.sha256,
      delivery,
      ...(backup && { backupPath: backup.path, backupSha256: backup.sha256 }),
    };
  } finally {
    if (!published) {
      await unlink(staged.stagedPath).catch(() => undefined);
    }
  }
}

export interface CliRollbackConfig {
  /** The file to restore onto; defaults to the running executable. */
  targetPath?: string;
  /** The copy kept by a previous `applyCliUpdate({ backupPath })`. */
  backupPath: string;
  /**
   * The digest the backup must have — `backupSha256` from that update.
   *
   * Required, not optional. A rollback that installs whatever happens to be at
   * the backup path is a second install of an unverified binary, and the moment
   * it is used is the moment nobody is in a position to check.
   */
  expectedSha256: string;
}

export interface RolledBackCliUpdate {
  path: string;
  bytes: number;
  sha256: string;
}

/**
 * Put the previous build back synchronously in 64 KiB chunks.
 *
 * Rolling back is a property of updating, not of the application: the same
 * attention to atomicity and file mode the replacement gets, applied in the
 * other direction. The digest is checked before the atomic rename, so a
 * corrupted or swapped backup is a refusal rather than an unbootable tool.
 */
export function rollbackCliUpdate(config: CliRollbackConfig): RolledBackCliUpdate {
  const target = config.targetPath ?? process.execPath;
  return restoreBackupStreamingSync(config.backupPath, target, config.expectedSha256);
}
