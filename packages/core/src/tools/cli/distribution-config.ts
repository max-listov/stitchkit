/**
 * Configuration validation and safe path matching for `createCliDistributionRoutes`.
 */

import { isAbsolute } from 'node:path';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { isRecord } from '../../internal/typed';
import {
  type CliSignatureVerdict,
  type CliTrustRoot,
  CliTrustRootSchema,
  isUnsafeTrustKeyId,
} from './signature';

const DEFAULT_CHANNELS: readonly string[] = ['stable', 'beta'];
const DEFAULT_BASE_PATH = '/cli';
const DEFAULT_INSTALL_DIR = '$HOME/.local/bin';
const DEFAULT_MAX_MANIFEST_BYTES = 256 * 1024;

const SAFE_COMPONENT = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_BINARY_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const SAFE_ASSET_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: explicitly refuses control chars in shell/URL inputs
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const UNSAFE_INSTALL_DIR_CHARS = /["'`$\\;|&<>(){}!*?[\]]/;

/** Diagnostic event emitted when a CLI distribution route responds with 503 or 404. */
export interface CliDistributionUnavailableEvent {
  readonly route: 'manifest' | 'version-manifest' | 'asset' | 'installer';
  readonly channel: string;
  readonly version?: string;
  readonly asset?: string;
  readonly reason:
    | 'unconfigured-root'
    | 'empty-trust-root'
    | 'missing'
    | 'unsafe-path'
    | 'too-large'
    | 'invalid-manifest'
    | 'identity-mismatch'
    | 'untrusted-signature'
    | 'unlisted-asset'
    | 'io-error';
  readonly verdict?: CliSignatureVerdict;
  readonly error?: unknown;
}

/** Configuration for {@link createCliDistributionRoutes}. */
export interface CliDistributionRoutesOptions {
  /** Absolute path to the CLI distribution root directory, or `undefined` to serve 503 fail-closed. */
  readonly root: string | undefined;
  /** Expected `manifest.name` verified against the signed manifest on every request. */
  readonly name: string;
  /** Trust root whose Ed25519 public keys verify manifest signatures; empty `keys` fails closed with 503. */
  readonly trust: CliTrustRoot;
  /** Release channels mounted under `${basePath}/channels/<channel>/...` (default `['stable', 'beta']`). */
  readonly channels?: readonly string[];
  /** Channel served by `${basePath}/install.sh` (defaults to the first entry of `channels`). */
  readonly installerChannel?: string;
  /** URL path prefix for the routes (default `'/cli'`; `'/'` mounts at root). */
  readonly basePath?: string;
  /** Binary filename written into `install.sh` (defaults to `name`). */
  readonly binaryName?: string;
  /** Default `INSTALL_DIR` in `install.sh` (default `'$HOME/.local/bin'`). */
  readonly installDir?: string;
  /** Maximum byte size read for any manifest file (default `256 * 1024`). */
  readonly maxManifestBytes?: number;
  /** Optional `RawRoute.serviceName` attached to every returned route for observability. */
  readonly serviceName?: string;
  /** Optional observer invoked when a manifest or asset is unavailable or refused; throws are isolated. */
  readonly onUnavailable?: (event: CliDistributionUnavailableEvent) => void;
}

export interface ResolvedDistributionConfig {
  readonly root: string | undefined;
  readonly name: string;
  readonly trust: CliTrustRoot;
  readonly channels: readonly string[];
  readonly installerChannel: string;
  readonly basePath: string;
  readonly binaryName: string;
  readonly installDir: string;
  readonly maxManifestBytes: number;
  readonly serviceName: string | undefined;
  readonly onUnavailable: ((event: CliDistributionUnavailableEvent) => void) | undefined;
}

function normalizeBasePath(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new TypeError('basePath must be a path starting with "/"');
  }
  if (
    CONTROL_CHAR_PATTERN.test(value) ||
    /\s/.test(value) ||
    value.includes('//') ||
    value.includes(':') ||
    value.includes('*') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes('\\')
  ) {
    throw new TypeError(`basePath contains unsafe characters: ${value}`);
  }
  const trimmed = value === '/' ? '' : value.replace(/\/+$/, '');
  if (trimmed.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new TypeError(`basePath must not contain "." or ".." segments: ${value}`);
  }
  return trimmed;
}

function validateChannels(channels: unknown): readonly string[] {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new TypeError('channels must be a non-empty array of channel names');
  }
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const entry of channels) {
    if (typeof entry !== 'string' || !SAFE_COMPONENT.test(entry)) {
      throw new TypeError(`Invalid CLI distribution channel name: ${String(entry)}`);
    }
    if (seen.has(entry)) {
      throw new TypeError(`Duplicate CLI distribution channel name: ${entry}`);
    }
    seen.add(entry);
    validated.push(entry);
  }
  return validated;
}

function validateTrust(trust: unknown): CliTrustRoot {
  if (!isRecord(trust) || !isRecord(trust.keys)) {
    throw new TypeError('trust must be a CliTrustRoot with a keys map');
  }
  const keys: Record<string, string> = Object.create(null);
  for (const [keyId, publicKey] of Object.entries(trust.keys)) {
    if (isUnsafeTrustKeyId(keyId)) {
      throw new TypeError(`trust.keys contains an unsafe key id: ${keyId}`);
    }
    if (typeof publicKey !== 'string') {
      throw new TypeError(`trust.keys.${keyId} must be a PEM or base64 public key string`);
    }
    keys[keyId] = publicKey;
  }
  return Object.freeze({ keys: Object.freeze(keys) });
}

function validateInstallDir(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || CONTROL_CHAR_PATTERN.test(value)) {
    throw new TypeError('installDir must be a safe POSIX path expression');
  }
  const hasHomePrefix = value === '$HOME' || value.startsWith('$HOME/');
  const remainder = hasHomePrefix ? value.slice('$HOME'.length) : value;
  if (!hasHomePrefix && !remainder.startsWith('/')) {
    throw new TypeError('installDir must start with "$HOME" or "/"');
  }
  if (
    UNSAFE_INSTALL_DIR_CHARS.test(remainder) ||
    remainder.split('/').some((segment) => segment === '..')
  ) {
    throw new TypeError('installDir contains unsafe shell or traversal characters');
  }
  return value;
}

export function resolveDistributionConfig(
  options: CliDistributionRoutesOptions,
): ResolvedDistributionConfig {
  if (typeof options.name !== 'string' || !SAFE_COMPONENT.test(options.name)) {
    throw new TypeError(`Invalid CLI distribution name: ${String(options.name)}`);
  }
  if (
    options.root !== undefined &&
    (typeof options.root !== 'string' || !isAbsolute(options.root))
  ) {
    throw new TypeError('root must be an absolute directory path or undefined');
  }
  const trust = validateTrust(options.trust);
  const channels = validateChannels(options.channels ?? DEFAULT_CHANNELS);
  const installerChannel = options.installerChannel ?? channels[0] ?? 'stable';
  if (!channels.includes(installerChannel)) {
    throw new TypeError(
      `installerChannel "${installerChannel}" must be included in channels (${channels.join(', ')})`,
    );
  }
  const basePath = normalizeBasePath(options.basePath ?? DEFAULT_BASE_PATH);
  const binaryName = options.binaryName ?? options.name;
  if (typeof binaryName !== 'string' || !SAFE_BINARY_NAME.test(binaryName)) {
    throw new TypeError(`Invalid CLI distribution binaryName: ${String(binaryName)}`);
  }
  const installDir = validateInstallDir(options.installDir ?? DEFAULT_INSTALL_DIR);
  const maxManifestBytes = options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
  assertPositiveSafeInteger('maxManifestBytes', maxManifestBytes);
  if (
    options.serviceName !== undefined &&
    (typeof options.serviceName !== 'string' || options.serviceName.trim().length === 0)
  ) {
    throw new TypeError('serviceName must be a non-empty string when provided');
  }
  if (options.onUnavailable !== undefined && typeof options.onUnavailable !== 'function') {
    throw new TypeError('onUnavailable must be a function when provided');
  }
  return {
    root: options.root,
    name: options.name,
    trust,
    channels,
    installerChannel,
    basePath,
    binaryName,
    installDir,
    maxManifestBytes,
    serviceName: options.serviceName,
    onUnavailable: options.onUnavailable,
  };
}

export const DISTRIBUTION_STATE_HEADER = 'x-stitchkit-cli-distribution-state';
export const UNPUBLISHED_STATE = 'unpublished';
export const UNAVAILABLE_STATE = 'unavailable';
export const UNPUBLISHED_BODY = 'No verified CLI build is published';
export const UNAVAILABLE_BODY = 'CLI distribution is unavailable';

/**
 * Wire contract returned by {@link createCliDistributionRoutes} on channel manifest and installer
 * routes when a channel has no published manifest yet (`reason: 'missing'`).
 *
 * Integrity, signature, path, I/O and configuration failures deliberately return a distinct `503`
 * response without `headerValue: 'unpublished'` so external probes and gates never mistake a
 * broken or tampered channel for an empty one.
 */
export interface CliDistributionUnpublishedResponse {
  readonly status: 503;
  readonly header: 'x-stitchkit-cli-distribution-state';
  readonly headerValue: 'unpublished';
  readonly body: 'No verified CLI build is published';
}

/**
 * Canonical HTTP response contract for an unpublished (empty) CLI distribution channel.
 */
export const CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE: CliDistributionUnpublishedResponse =
  Object.freeze({
    status: 503,
    header: DISTRIBUTION_STATE_HEADER,
    headerValue: UNPUBLISHED_STATE,
    body: UNPUBLISHED_BODY,
  });

/**
 * True when an HTTP response carries the exact status and state header emitted by
 * {@link createCliDistributionRoutes} for a genuinely empty (not yet published) CLI channel.
 *
 * Synchronous and body-free: never consumes `response.body`, and returns `false` for all
 * integrity, signature, path, configuration, proxy or generic `503` responses.
 */
export function isCliDistributionUnpublishedResponse(response: {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
}): boolean {
  return (
    response.status === CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.status &&
    response.headers
      .get(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.header)
      ?.trim()
      .toLowerCase() === CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.headerValue
  );
}

/** True when `trust` passes {@link CliTrustRootSchema} (non-empty valid Ed25519 keys). */
export function hasUsableTrustKeys(trust: CliTrustRoot): boolean {
  return CliTrustRootSchema.safeParse(trust).success;
}

export function assetMatchesUrl(entryUrl: string, asset: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(entryUrl).pathname;
  } catch {
    return false;
  }
  if (pathname.endsWith('/')) return false;
  const segment = pathname.slice(pathname.lastIndexOf('/') + 1);
  if (segment.length === 0) return false;
  try {
    return decodeURIComponent(segment) === asset;
  } catch {
    return false;
  }
}
