/**
 * On-demand `zstd --patch-from` binary delta generation, content-addressed caching,
 * single-flight deduplication, bounded concurrency and eviction for `createCliDistributionRoutes`.
 */

import { mkdtemp, readdir, realpath, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJsonBytes, readRegularFile } from '../../files/regular-file';
import { writeFileAtomic } from '../../internal/atomic-file';
import { publishAtomicFile } from '../../internal/atomic-publication';
import { openRegularFile } from '../../internal/bounded-file-read';
import type { RawRoute } from '../../server/types';
import {
  assetMatchesUrl,
  type CliDistributionUnavailableEvent,
  extractAssetFilename,
  hasUsableTrustKeys,
  type ResolvedDistributionConfig,
  type ResolvedDistributionDeltasConfig,
  resolveSafeDeltaCacheDir,
  SAFE_ASSET_SEGMENT,
} from './distribution-config';
import {
  type CliBuildAsset,
  type CliBuildManifest,
  CliBuildManifestSchema,
} from './manifest';
import { PublicationVersionSchema } from './publication-contract';
import { verifyCliManifest } from './signature';
import { decodeCliAssetFile, streamDescriptorFile } from './streaming-stage';
import {
  type DeltaCacheMeta,
  deltaResponseHeaders,
  encodeZstdDelta,
  evictOldCachedDeltas,
  readCachedDeltaMeta,
  SHA256_HEX,
  ZSTD_DELTA_FORMAT,
  ZSTD_MAX_PATCH_BYTES,
  ZstdDeltaError,
  zstdWindowLog,
} from './zstd-delta';

const MAX_VERSION_SCAN = 128;
const MAX_NEGATIVE_ENTRIES = 512;
const ZSTD_UNAVAILABLE_TTL_MS = 30_000;

export interface DistributionDeltaDeps {
  readonly readVerifiedManifest: (
    config: ResolvedDistributionConfig,
    route: CliDistributionUnavailableEvent['route'],
    channel: string,
    version?: string,
    asset?: string,
  ) => Promise<
    | {
        readonly ok: true;
        readonly bytes: Uint8Array;
        readonly manifest: CliBuildManifest;
        readonly canonicalParent: string;
      }
    | { readonly ok: false; readonly reason: CliDistributionUnavailableEvent['reason'] }
  >;
  readonly resolveDistributionParent: (
    root: string,
    parts: readonly string[],
  ) => Promise<
    | { readonly ok: true; readonly canonicalParent: string }
    | { readonly ok: false; readonly reason: 'missing' | 'unsafe-path' | 'io-error' }
  >;
  readonly notifyUnavailable: (
    config: ResolvedDistributionConfig,
    event: CliDistributionUnavailableEvent,
  ) => void;
  readonly unavailableResponse: () => Response;
  readonly notFoundResponse: (body: string) => Response;
  readonly isServiceUnavailable: (
    reason: CliDistributionUnavailableEvent['reason'],
  ) => boolean;
  readonly routeServiceMeta: (
    config: ResolvedDistributionConfig,
    action: string,
  ) => { readonly serviceName: string; readonly action: string } | Record<string, never>;
}

type DeltaOutcome =
  | { readonly ok: true; readonly meta: DeltaCacheMeta; readonly deltaPath: string }
  | { readonly ok: false };

/** Per-instance concurrency limiter, single-flight map, negative cache, and serialized eviction. */
export class DistributionDeltaService {
  private active = 0;
  private readonly waitQueue: Array<() => void> = [];
  private readonly inFlight = new Map<string, Promise<DeltaOutcome>>();
  private readonly ratioExceeded = new Set<string>();
  private readonly protectedCounts = new Map<string, number>();
  private readonly deferredEvictions = new Map<string, number>();
  private evictionChain: Promise<void> = Promise.resolve();
  private zstdUnavailableUntil = 0;
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;

  constructor(deltas: ResolvedDistributionDeltasConfig) {
    this.maxConcurrent = deltas.maxConcurrent;
    this.maxQueued = deltas.maxConcurrent * 4;
  }

  markZstdUnavailable(): void {
    this.zstdUnavailableUntil = Date.now() + ZSTD_UNAVAILABLE_TTL_MS;
  }

  markRatioExceeded(cacheKey: string): void {
    if (this.ratioExceeded.size >= MAX_NEGATIVE_ENTRIES) {
      const oldest = this.ratioExceeded.values().next().value;
      if (oldest !== undefined) this.ratioExceeded.delete(oldest);
    }
    this.ratioExceeded.add(cacheKey);
  }

  protectStem(stem: string): () => void {
    this.protectedCounts.set(stem, (this.protectedCounts.get(stem) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.protectedCounts.get(stem) ?? 1) - 1;
      if (next <= 0) this.protectedCounts.delete(stem);
      else this.protectedCounts.set(stem, next);
    };
  }

  scheduleEviction(
    cacheDir: string,
    maxCachedDeltas: number,
    keepStem?: string,
  ): Promise<void> {
    const run = async () => {
      const protectedStems = new Set<string>(this.protectedCounts.keys());
      if (keepStem !== undefined) protectedStems.add(keepStem);
      const deferred = await evictOldCachedDeltas(
        cacheDir,
        maxCachedDeltas,
        protectedStems,
      );
      if (deferred) this.deferredEvictions.set(cacheDir, maxCachedDeltas);
      else this.deferredEvictions.delete(cacheDir);
    };
    const next = this.evictionChain.then(run, run);
    this.evictionChain = next.catch(() => undefined);
    return next;
  }

  async flushDeferredEviction(cacheDir: string): Promise<void> {
    const maxCached = this.deferredEvictions.get(cacheDir);
    if (maxCached !== undefined) await this.scheduleEviction(cacheDir, maxCached);
  }

  runSingleFlight(
    cacheKey: string,
    work: () => Promise<DeltaOutcome>,
  ): Promise<DeltaOutcome> {
    if (Date.now() < this.zstdUnavailableUntil || this.ratioExceeded.has(cacheKey)) {
      return Promise.resolve({ ok: false });
    }
    const existing = this.inFlight.get(cacheKey);
    if (existing) return existing;

    let acquired: Promise<void>;
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      acquired = Promise.resolve();
    } else if (this.waitQueue.length < this.maxQueued) {
      acquired = new Promise<void>((resolveWait) => this.waitQueue.push(resolveWait));
    } else {
      return Promise.resolve({ ok: false });
    }

    const job = (async (): Promise<DeltaOutcome> => {
      await acquired;
      try {
        return await work();
      } finally {
        const next = this.waitQueue.shift();
        if (next) next();
        else this.active -= 1;
      }
    })().finally(() => {
      this.inFlight.delete(cacheKey);
    });
    this.inFlight.set(cacheKey, job);
    return job;
  }
}

export function createDistributionDeltaService(
  deltas: ResolvedDistributionDeltasConfig,
): DistributionDeltaService {
  return new DistributionDeltaService(deltas);
}

function safeAssetFilename(entryUrl: string): string | undefined {
  const name = extractAssetFilename(entryUrl);
  return name && SAFE_ASSET_SEGMENT.test(name) && name !== '.' && name !== '..'
    ? name
    : undefined;
}

async function regularFileSize(filePath: string): Promise<number | undefined> {
  try {
    const { handle, before } = await openRegularFile(filePath, { rejectSymlinks: true });
    await handle.close().catch(() => undefined);
    return before.size;
  } catch {
    return undefined;
  }
}

async function findVerifiedBaseAsset(
  config: ResolvedDistributionConfig,
  deps: DistributionDeltaDeps,
  channel: string,
  targetVersion: string,
  targetAsset: CliBuildAsset,
  baseSha256: string,
): Promise<{ readonly asset: CliBuildAsset; readonly filePath: string } | undefined> {
  if (config.root === undefined) return undefined;
  const channelDir = await deps.resolveDistributionParent(config.root, [
    'channels',
    channel,
  ]);
  if (!channelDir.ok) return undefined;
  const entries = await readdir(channelDir.canonicalParent).catch(() => undefined);
  if (!entries) return undefined;
  const versions = entries
    .filter(
      (entry) =>
        entry !== targetVersion && PublicationVersionSchema.safeParse(entry).success,
    )
    .slice(0, MAX_VERSION_SCAN);

  for (const version of versions) {
    const dir = await deps.resolveDistributionParent(config.root, [
      'channels',
      channel,
      version,
    ]);
    if (!dir.ok) continue;
    const raw = await readRegularFile(join(dir.canonicalParent, 'manifest.json'), {
      limit: config.maxManifestBytes,
      noFollow: true,
    }).catch(() => undefined);
    if (!raw) continue;
    let parsedJson: unknown;
    try {
      parsedJson = parseJsonBytes(raw);
    } catch {
      continue;
    }
    const parsed = CliBuildManifestSchema.safeParse(parsedJson);
    if (!parsed.success) continue;
    const manifest = parsed.data;
    if (manifest.name !== config.name || manifest.version !== version) continue;
    if (verifyCliManifest(manifest, manifest.signature, config.trust) !== 'valid')
      continue;
    const candidate = manifest.assets.find(
      (entry) =>
        entry.sha256 === baseSha256 &&
        entry.platform === targetAsset.platform &&
        entry.arch === targetAsset.arch &&
        entry.size > 0 &&
        entry.size <= ZSTD_MAX_PATCH_BYTES,
    );
    const filename = candidate ? safeAssetFilename(candidate.url) : undefined;
    if (!candidate || !filename) continue;
    const filePath = join(dir.canonicalParent, filename);
    const size = await regularFileSize(filePath);
    if (size && size > 0) return { asset: candidate, filePath };
  }
  return undefined;
}

interface DeltaPlan {
  readonly cacheDir: string;
  readonly cacheKey: string;
  readonly stem: string;
  readonly deltaPath: string;
  readonly metaPath: string;
  readonly base: { readonly asset: CliBuildAsset; readonly filePath: string };
  readonly target: { readonly asset: CliBuildAsset; readonly filePath: string };
  readonly windowLog: number;
  readonly maxDeltaBytes: number;
}

async function generateAndCacheDelta(
  service: DistributionDeltaService,
  deltas: ResolvedDistributionDeltasConfig,
  plan: DeltaPlan,
): Promise<DeltaOutcome> {
  const expected = {
    baseSha256: plan.base.asset.sha256,
    targetSha256: plan.target.asset.sha256,
    windowLog: plan.windowLog,
    maxDeltaBytes: plan.maxDeltaBytes,
  };
  const cached = await readCachedDeltaMeta(plan.metaPath, expected);
  if (cached) {
    if ((await regularFileSize(plan.deltaPath)) === cached.deltaSize) {
      return { ok: true, meta: cached, deltaPath: plan.deltaPath };
    }
    await unlink(plan.metaPath).catch(() => undefined);
  }

  const workDir = await mkdtemp(join(plan.cacheDir, '.work-'));
  try {
    const decodeAbort = new AbortController();
    const decodeOne = (
      src: { readonly asset: CliBuildAsset; readonly filePath: string },
      name: string,
    ) =>
      decodeCliAssetFile(
        src.filePath,
        join(workDir, name),
        src.asset,
        ZSTD_MAX_PATCH_BYTES,
        decodeAbort.signal,
      ).catch((error: unknown) => {
        decodeAbort.abort(error);
        throw error;
      });
    const [baseResult, targetResult] = await Promise.allSettled([
      decodeOne(plan.base, 'base.bin'),
      decodeOne(plan.target, 'target.bin'),
    ]);
    if (baseResult.status === 'rejected') throw baseResult.reason;
    if (targetResult.status === 'rejected') throw targetResult.reason;

    const workDeltaPath = join(workDir, 'delta.zst');
    const encoded = await encodeZstdDelta({
      baseRawPath: baseResult.value.stagedPath,
      targetRawPath: targetResult.value.stagedPath,
      outputPath: workDeltaPath,
      windowLog: plan.windowLog,
      maxDeltaBytes: plan.maxDeltaBytes,
      timeoutMs: deltas.encodeTimeoutMs,
      zstdPath: deltas.zstdPath,
    });
    if (encoded.bytes >= plan.maxDeltaBytes) {
      service.markRatioExceeded(plan.cacheKey);
      return { ok: false };
    }
    const meta: DeltaCacheMeta = {
      format: ZSTD_DELTA_FORMAT,
      baseSha256: plan.base.asset.sha256,
      targetSha256: plan.target.asset.sha256,
      windowLog: plan.windowLog,
      deltaSha256: encoded.sha256,
      deltaSize: encoded.bytes,
    };
    const opts: { readonly replace: true; readonly durability: 'file' } = {
      replace: true,
      durability: 'file',
    };
    await publishAtomicFile(workDeltaPath, plan.deltaPath, opts);
    await writeFileAtomic(plan.metaPath, JSON.stringify(meta), { mode: 0o600, ...opts });
    await service.scheduleEviction(plan.cacheDir, deltas.maxCachedDeltas, plan.stem);
    return { ok: true, meta, deltaPath: plan.deltaPath };
  } catch (error) {
    if (error instanceof ZstdDeltaError) {
      if (error.code === 'ZSTD_UNAVAILABLE') service.markZstdUnavailable();
      else if (error.code === 'ZSTD_RATIO_EXCEEDED')
        service.markRatioExceeded(plan.cacheKey);
    }
    return { ok: false };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function handleDeltaRequest(
  config: ResolvedDistributionConfig,
  channel: string,
  deltas: ResolvedDistributionDeltasConfig,
  service: DistributionDeltaService,
  deps: DistributionDeltaDeps,
  params: Readonly<Record<string, string>>,
): Promise<Response> {
  const { version, asset, baseSha256 } = params;
  const notFound = () => deps.notFoundResponse('CLI delta not found');
  if (
    !version ||
    !asset ||
    !baseSha256 ||
    !PublicationVersionSchema.safeParse(version).success ||
    !SAFE_ASSET_SEGMENT.test(asset) ||
    asset === '.' ||
    asset === '..' ||
    !SHA256_HEX.test(baseSha256)
  ) {
    return new Response('Invalid delta path', {
      status: 400,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }
  const emit = (reason: CliDistributionUnavailableEvent['reason']) =>
    deps.notifyUnavailable(config, { route: 'delta', channel, version, asset, reason });
  if (config.root === undefined) {
    emit('unconfigured-root');
    return deps.unavailableResponse();
  }
  if (!hasUsableTrustKeys(config.trust)) {
    emit('empty-trust-root');
    return deps.unavailableResponse();
  }
  if (asset === 'manifest.json') return notFound();

  const record = await deps.readVerifiedManifest(
    config,
    'delta',
    channel,
    version,
    asset,
  );
  if (!record.ok) {
    return deps.isServiceUnavailable(record.reason)
      ? deps.unavailableResponse()
      : notFound();
  }
  const targetAsset = record.manifest.assets.find((entry) =>
    assetMatchesUrl(entry.url, asset),
  );
  if (!targetAsset) {
    emit('unlisted-asset');
    return notFound();
  }
  if (baseSha256 === targetAsset.sha256 || targetAsset.size > ZSTD_MAX_PATCH_BYTES) {
    return notFound();
  }
  const targetAssetPath = join(record.canonicalParent, asset);
  const fullSize = await regularFileSize(targetAssetPath);
  const maxDeltaBytes =
    fullSize && fullSize > 0 ? Math.floor(fullSize * deltas.maxRatio) : 0;
  if (maxDeltaBytes <= 0) return notFound();

  const base = await findVerifiedBaseAsset(
    config,
    deps,
    channel,
    version,
    targetAsset,
    baseSha256,
  );
  if (!base) return notFound();

  const canonicalRoot = await realpath(config.root).catch(() => undefined);
  if (!canonicalRoot) return notFound();
  const cacheDir = await resolveSafeDeltaCacheDir(canonicalRoot, deltas.cacheDir);
  if (!cacheDir) {
    emit('unsafe-path');
    return notFound();
  }

  const windowLog = zstdWindowLog(base.asset.size, targetAsset.size);
  const stem = `${baseSha256}-${targetAsset.sha256}-w${windowLog}`;
  const plan: DeltaPlan = {
    cacheDir,
    cacheKey: `${cacheDir}::${stem}`,
    stem,
    deltaPath: join(cacheDir, `${stem}.zst`),
    metaPath: join(cacheDir, `${stem}.json`),
    base,
    target: { asset: targetAsset, filePath: targetAssetPath },
    windowLog,
    maxDeltaBytes,
  };
  const streamMeta = (meta: DeltaCacheMeta, path: string) =>
    streamDescriptorFile(path, deltaResponseHeaders(meta), {
      expectedSize: meta.deltaSize,
    });

  const releaseStem = service.protectStem(stem);
  try {
    const cached = await readCachedDeltaMeta(plan.metaPath, {
      baseSha256,
      targetSha256: targetAsset.sha256,
      windowLog,
      maxDeltaBytes,
    });
    if (cached) {
      const hit = await streamMeta(cached, plan.deltaPath).catch(() => undefined);
      if (hit) return hit;
    }
    const outcome = await service.runSingleFlight(plan.cacheKey, () =>
      generateAndCacheDelta(service, deltas, plan),
    );
    if (!outcome.ok) return notFound();
    return await streamMeta(outcome.meta, outcome.deltaPath).catch(() => notFound());
  } finally {
    releaseStem();
    await service.flushDeferredEviction(cacheDir);
  }
}

/** Build the opt-in `GET .../channels/<channel>/:version/:asset/delta/:baseSha256` route. */
export function buildChannelDeltaRoute(
  config: ResolvedDistributionConfig,
  channel: string,
  deltas: ResolvedDistributionDeltasConfig,
  service: DistributionDeltaService,
  deps: DistributionDeltaDeps,
): RawRoute {
  return {
    method: 'GET',
    ...deps.routeServiceMeta(config, 'delta'),
    path: `${config.basePath}/channels/${channel}/:version/:asset/delta/:baseSha256`,
    handler: (_req, context) =>
      handleDeltaRequest(config, channel, deltas, service, deps, context.params),
  };
}
