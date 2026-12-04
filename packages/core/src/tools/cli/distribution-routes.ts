/**
 * Portable HTTP distribution routes for a published CLI channel (`stitchkit/cli/publish`).
 *
 * Serves signed channel manifests, immutable versioned manifests and binary assets, and the
 * generated shell installer as portable `RawRoute[]` (compatible with `stitchkit/handler`,
 * `stitchkit/server` and `stitchkit/node`). Every read verifies
 * ancestor directory containment (`realpath` + `isWithinDir`), leaf `O_NOFOLLOW`, strict UTF-8
 * JSON without `__proto__`, exact manifest identity and Ed25519 signature (`verdict === 'valid'`),
 * and streams binaries directly from an open descriptor without `Bun.file`.
 */

import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJsonBytes, RegularFileError, readRegularFile } from '../../files/regular-file';
import { BoundedFileReadError, openRegularFile } from '../../internal/bounded-file-read';
import { errnoOf } from '../../internal/errno';
import { isWithinDir } from '../../internal/within-dir';
import type { RawRoute } from '../../server/types';
import {
  assetMatchesUrl,
  CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE,
  type CliDistributionRoutesOptions,
  type CliDistributionUnavailableEvent,
  DISTRIBUTION_STATE_HEADER,
  hasUsableTrustKeys,
  type ResolvedDistributionConfig,
  resolveDistributionConfig,
  SAFE_ASSET_SEGMENT,
  UNAVAILABLE_BODY,
  UNAVAILABLE_STATE,
} from './distribution-config';
import { renderCliInstaller } from './installer';
import { type CliBuildManifest, CliBuildManifestSchema } from './manifest';
import { PublicationVersionSchema } from './publication-contract';
import { type CliSignatureVerdict, verifyCliManifest } from './signature';

const STREAM_CHUNK_BYTES = 64 * 1024;

type ManifestLookup =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly manifest: CliBuildManifest;
      readonly canonicalParent: string;
    }
  | {
      readonly ok: false;
      readonly reason: CliDistributionUnavailableEvent['reason'];
    };

function notifyUnavailable(
  config: ResolvedDistributionConfig,
  event: CliDistributionUnavailableEvent,
): void {
  if (!config.onUnavailable) return;
  try {
    config.onUnavailable(event);
  } catch {
    // Observer failures must never turn a clean 503/404 refusal into a 500.
  }
}

function unpublishedResponse(): Response {
  return new Response(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.body, {
    status: CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      [CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.header]:
        CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.headerValue,
    },
  });
}

function unavailableResponse(): Response {
  return new Response(UNAVAILABLE_BODY, {
    status: 503,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      [DISTRIBUTION_STATE_HEADER]: UNAVAILABLE_STATE,
    },
  });
}

function channelUnavailableResponse(
  reason: CliDistributionUnavailableEvent['reason'],
): Response {
  return reason === 'missing' ? unpublishedResponse() : unavailableResponse();
}

type ParentLookup =
  | { readonly ok: true; readonly canonicalParent: string }
  | {
      readonly ok: false;
      readonly reason: 'missing' | 'unsafe-path' | 'io-error';
      readonly error?: unknown;
    };

async function resolveDistributionParent(
  root: string,
  parts: readonly string[],
): Promise<ParentLookup> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(root);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') {
      try {
        const rootLink = await lstat(root);
        if (rootLink.isSymbolicLink()) return { ok: false, reason: 'unsafe-path', error };
      } catch {
        // Missing root directory is a configuration/mount fault, never an empty channel.
      }
      return { ok: false, reason: 'io-error', error };
    }
    return { ok: false, reason: 'io-error', error };
  }
  try {
    const rootStat = await lstat(canonicalRoot);
    if (!rootStat.isDirectory()) return { ok: false, reason: 'unsafe-path' };
  } catch (error) {
    return { ok: false, reason: 'io-error', error };
  }
  let currentDir = canonicalRoot;
  for (const segment of parts) {
    currentDir = join(currentDir, segment);
    try {
      const entryStat = await lstat(currentDir);
      if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        return { ok: false, reason: 'unsafe-path' };
      }
    } catch (error) {
      return {
        ok: false,
        reason: errnoOf(error) === 'ENOENT' ? 'missing' : 'io-error',
        error,
      };
    }
  }
  let canonicalParent: string;
  try {
    canonicalParent = await realpath(currentDir);
  } catch (error) {
    return { ok: false, reason: errnoOf(error) === 'ENOENT' ? 'missing' : 'io-error', error };
  }
  const expectedParent = join(canonicalRoot, ...parts);
  if (!isWithinDir(canonicalRoot, canonicalParent) || canonicalParent !== expectedParent) {
    return { ok: false, reason: 'unsafe-path' };
  }
  return { ok: true, canonicalParent };
}

function notFoundResponse(body: string): Response {
  return new Response(body, {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function mapManifestReadError(error: unknown): CliDistributionUnavailableEvent['reason'] {
  if (errnoOf(error) === 'ENOENT') return 'missing';
  if (error instanceof RegularFileError) {
    if (error.reason === 'too-large') return 'too-large';
    if (error.reason === 'symbolic-link' || error.reason === 'not-regular')
      return 'unsafe-path';
  }
  return 'io-error';
}

async function readVerifiedManifest(
  config: ResolvedDistributionConfig,
  route: CliDistributionUnavailableEvent['route'],
  channel: string,
  version?: string,
  asset?: string,
): Promise<ManifestLookup> {
  const fail = (
    reason: CliDistributionUnavailableEvent['reason'],
    extra?: { readonly verdict?: CliSignatureVerdict; readonly error?: unknown },
  ): ManifestLookup => {
    notifyUnavailable(config, {
      route,
      channel,
      ...(version !== undefined && { version }),
      ...(asset !== undefined && { asset }),
      reason,
      ...extra,
    });
    return { ok: false, reason };
  };
  if (config.root === undefined) return fail('unconfigured-root');
  if (!hasUsableTrustKeys(config.trust)) return fail('empty-trust-root');

  const parts = ['channels', channel, ...(version !== undefined ? [version] : [])];
  const parent = await resolveDistributionParent(config.root, parts);
  if (!parent.ok) {
    return fail(
      parent.reason,
      ...(parent.error !== undefined ? [{ error: parent.error }] : []),
    );
  }
  const { canonicalParent } = parent;
  let bytes: Uint8Array;
  try {
    bytes = await readRegularFile(join(canonicalParent, 'manifest.json'), {
      limit: config.maxManifestBytes,
      noFollow: true,
    });
  } catch (error) {
    return fail(mapManifestReadError(error), { error });
  }
  let parsedJson: unknown;
  try {
    parsedJson = parseJsonBytes(bytes);
  } catch (error) {
    return fail('invalid-manifest', { error });
  }
  const parsed = CliBuildManifestSchema.safeParse(parsedJson);
  if (!parsed.success) return fail('invalid-manifest', { error: parsed.error });
  const manifest = parsed.data;
  if (
    manifest.name !== config.name ||
    (version !== undefined && manifest.version !== version)
  ) {
    return fail('identity-mismatch');
  }
  const verdict = verifyCliManifest(manifest, manifest.signature, config.trust);
  if (verdict !== 'valid') return fail('untrusted-signature', { verdict });
  return { ok: true, bytes, manifest, canonicalParent };
}

async function streamDescriptorAsset(assetPath: string, assetName: string): Promise<Response> {
  const { handle, before } = await openRegularFile(assetPath, { rejectSymlinks: true });
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(before.size),
    'Content-Disposition': `attachment; filename="${assetName}"`,
    'Cache-Control': 'public, max-age=31536000, immutable',
  };
  if (before.size === 0) {
    await handle.close();
    return new Response(null, { status: 200, headers });
  }
  let closed = false;
  let cancelled = false;
  let bytesSent = 0;
  let closePromise: Promise<void> | undefined;
  const closeOnce = (): Promise<void> => {
    closed = true;
    closePromise ??= handle.close().catch(() => undefined);
    return closePromise;
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled || closed) return;
      const remaining = before.size - bytesSent;
      if (remaining <= 0) {
        await closeOnce();
        if (!cancelled) controller.close();
        return;
      }
      const chunk = new Uint8Array(Math.min(STREAM_CHUNK_BYTES, remaining));
      let bytesRead: number;
      try {
        ({ bytesRead } = await handle.read(chunk, 0, chunk.byteLength));
      } catch (error) {
        await closeOnce();
        if (!cancelled) controller.error(error);
        return;
      }
      if (cancelled || closed) return;
      if (bytesRead === 0) {
        await closeOnce();
        if (!cancelled) controller.error(new Error('CLI asset truncated while streaming'));
        return;
      }
      bytesSent += bytesRead;
      controller.enqueue(
        bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead),
      );
      if (bytesSent >= before.size) {
        await closeOnce();
        if (!cancelled) controller.close();
      }
    },
    async cancel() {
      cancelled = true;
      await closeOnce();
    },
  });
  return new Response(body, { status: 200, headers });
}

function isServiceUnavailable(reason: CliDistributionUnavailableEvent['reason']): boolean {
  return reason === 'unconfigured-root' || reason === 'empty-trust-root';
}

function routeServiceMeta(
  config: ResolvedDistributionConfig,
  action: string,
): { readonly serviceName: string; readonly action: string } | Record<string, never> {
  return config.serviceName !== undefined ? { serviceName: config.serviceName, action } : {};
}

function buildChannelRoutes(config: ResolvedDistributionConfig, channel: string): RawRoute[] {
  return [
    {
      method: 'GET',
      ...routeServiceMeta(config, 'manifest'),
      path: `${config.basePath}/channels/${channel}/manifest.json`,
      handler: async () => {
        const current = await readVerifiedManifest(config, 'manifest', channel);
        if (!current.ok) return channelUnavailableResponse(current.reason);
        return new Response(new Uint8Array(current.bytes), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      },
    },
    {
      method: 'GET',
      ...routeServiceMeta(config, 'asset'),
      path: `${config.basePath}/channels/${channel}/:version/:asset`,
      handler: async (_req, context) => {
        const { version, asset } = context.params;
        if (
          version === undefined ||
          asset === undefined ||
          !PublicationVersionSchema.safeParse(version).success ||
          !SAFE_ASSET_SEGMENT.test(asset) ||
          asset === '.' ||
          asset === '..'
        ) {
          return new Response('Invalid asset path', {
            status: 400,
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          });
        }
        if (asset === 'manifest.json') {
          const record = await readVerifiedManifest(
            config,
            'version-manifest',
            channel,
            version,
            asset,
          );
          if (!record.ok) {
            return isServiceUnavailable(record.reason)
              ? unavailableResponse()
              : notFoundResponse('CLI build not found');
          }
          return new Response(new Uint8Array(record.bytes), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=31536000, immutable',
            },
          });
        }
        const record = await readVerifiedManifest(config, 'asset', channel, version, asset);
        if (!record.ok) {
          return isServiceUnavailable(record.reason)
            ? unavailableResponse()
            : notFoundResponse('CLI asset not found');
        }
        if (!record.manifest.assets.some((entry) => assetMatchesUrl(entry.url, asset))) {
          notifyUnavailable(config, {
            route: 'asset',
            channel,
            version,
            asset,
            reason: 'unlisted-asset',
          });
          return notFoundResponse('CLI asset not found');
        }
        try {
          return await streamDescriptorAsset(join(record.canonicalParent, asset), asset);
        } catch (error) {
          const reason: CliDistributionUnavailableEvent['reason'] =
            errnoOf(error) === 'ENOENT'
              ? 'missing'
              : error instanceof BoundedFileReadError &&
                  (error.code === 'FILE_UNSAFE_LINK' || error.code === 'FILE_NOT_REGULAR')
                ? 'unsafe-path'
                : 'io-error';
          notifyUnavailable(config, {
            route: 'asset',
            channel,
            version,
            asset,
            reason,
            error,
          });
          return notFoundResponse('CLI asset not found');
        }
      },
    },
  ];
}

/**
 * Create portable `RawRoute[]` handlers serving signed CLI channel manifests, immutable
 * versioned manifests and binary assets, and `install.sh` (`GET` only, full-body descriptor
 * streaming). Returns {@link CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE} (`503` with
 * `x-stitchkit-cli-distribution-state: unpublished`) only when a channel has no published
 * manifest yet (`reason: 'missing'`); all configuration, path, integrity and signature
 * failures fail closed with a distinct `503` (`x-stitchkit-cli-distribution-state: unavailable`).
 */
export function createCliDistributionRoutes(
  options: CliDistributionRoutesOptions,
): RawRoute[] {
  const config = resolveDistributionConfig(options);
  return [
    ...config.channels.flatMap((channel) => buildChannelRoutes(config, channel)),
    {
      method: 'GET',
      ...routeServiceMeta(config, 'installer'),
      path: `${config.basePath}/install.sh`,
      handler: async () => {
        const current = await readVerifiedManifest(
          config,
          'installer',
          config.installerChannel,
        );
        if (!current.ok) return channelUnavailableResponse(current.reason);
        if (current.manifest.assets.length === 0) {
          notifyUnavailable(config, {
            route: 'installer',
            channel: config.installerChannel,
            reason: 'invalid-manifest',
          });
          return unavailableResponse();
        }
        return new Response(
          renderCliInstaller({
            manifest: current.manifest,
            binaryName: config.binaryName,
            installDir: config.installDir,
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'text/x-shellscript; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          },
        );
      },
    },
  ];
}
