/**
 * Streaming on-disk staging, candidate isolation, synchronous 64 KiB rollback,
 * and opt-in `zstd --patch-from` binary deltas for `stitchkit/cli` and `stitchkit/cli/publish`.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  applyCliUpdate,
  type CliBuildAsset,
  type CliBuildManifest,
  type CliTrustRoot,
  currentCliBuildTarget,
  rollbackCliUpdate,
  signCliManifest,
} from '../src/entrypoints/cli';
import {
  type CliDistributionUnavailableEvent,
  createCliDistributionRoutes,
  publishCli,
} from '../src/entrypoints/cli/publish';
import { createHandler } from '../src/entrypoints/handler';
import { isAtomicStagingName } from '../src/internal/atomic-staging';
import { SafeFetchError } from '../src/internal/safe-fetch-error';
import {
  encodeZstdDelta,
  ZSTD_DELTA_CONTENT_TYPE,
  ZSTD_DELTA_FORMAT,
  ZSTD_DELTA_HEADER_BASE_SHA256,
  ZSTD_DELTA_HEADER_FORMAT,
  ZSTD_DELTA_HEADER_SHA256,
  ZSTD_DELTA_HEADER_TARGET_SHA256,
  ZSTD_DELTA_HEADER_WINDOW_LOG,
  zstdWindowLog,
} from '../src/tools/cli/zstd-delta';
import { reapAfterEachTest, trackPidFile } from './support/process-reaper';

reapAfterEachTest();

const tempDirs: string[] = [];
const servers: Array<{ stop: (close?: boolean) => void }> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeSigningPair(): {
  readonly trust: CliTrustRoot;
  readonly signing: { readonly keyId: string; readonly privateKey: string };
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    trust: {
      keys: { release: publicKey.export({ format: 'pem', type: 'spki' }).toString() },
    },
    signing: {
      keyId: 'release',
      privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    },
  };
}

/** Build a realistic compiled-binary fixture: shared random core + tiny patchable tail. */
function makePatchablePair(coreBytes = 512 * 1024) {
  const sharedCore = randomBytes(coreBytes);
  const makeVersion = (tag: string) => {
    const tail = Buffer.from(`\n# version=${tag}\n${tag.repeat(64)}\n`);
    return Buffer.concat([sharedCore, tail]);
  };
  return { v1: makeVersion('1.0.0'), v2: makeVersion('1.1.0'), v3: makeVersion('1.2.0') };
}

async function publishVersion(
  root: string,
  opts: {
    readonly channel?: string;
    readonly version: string;
    readonly commit: string;
    readonly payload: Uint8Array;
    readonly baseUrl: string;
    readonly retention?: number;
    readonly signing: { readonly keyId: string; readonly privateKey: string };
    readonly trust: CliTrustRoot;
  },
) {
  const channel = opts.channel ?? 'stable';
  const storageRoot = join(root, 'channels', channel);
  mkdirSync(storageRoot, { recursive: true });
  return publishCli({
    name: 'demo-cli',
    version: opts.version,
    commit: opts.commit,
    storageRoot,
    baseUrl: opts.baseUrl,
    targets: [currentCliBuildTarget()],
    ...(opts.retention !== undefined && { retention: opts.retention }),
    signing: opts.signing,
    trust: opts.trust,
    admit: () => undefined,
    build: () => opts.payload,
  });
}

function startHttpHandler(
  handler: (request: Request) => Promise<Response> | Response,
  onRequest?: (pathname: string) => void,
): { readonly origin: string; readonly requests: string[] } {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      requests.push(pathname);
      onRequest?.(pathname);
      return handler(request);
    },
  });
  servers.push(server);
  return { origin: `http://127.0.0.1:${server.port}`, requests };
}

describe('streaming staging, candidate isolation, and synchronous rollback', () => {
  test('streaming update stages to disk, isolates verify candidate mutation, and leaves zero leftovers', async () => {
    const dir = makeTempDir('stitchkit-stream-stage-');
    const binary = Buffer.concat([
      Buffer.from('#!/bin/sh\necho ok\n'),
      randomBytes(256 * 1024),
    ]);
    const digest = sha256Of(binary);
    const gzipped = gzipSync(binary);
    const { origin } = startHttpHandler(() => new Response(gzipped));

    const target = join(dir, 'app');
    let sawMutatedCandidate = false;
    const applied = await applyCliUpdate({
      asset: {
        ...currentCliBuildTarget(),
        url: `${origin}/app.gz`,
        compression: 'gzip',
        size: binary.byteLength,
        sha256: digest,
      },
      targetPath: target,
      allowPrivateHosts: true,
      verify: (candidatePath) => {
        expect(statSync(candidatePath).mode & 0o777).toBe(0o755);
        // Mutating the isolated candidate copy must never affect the staged file installed at target.
        writeFileSync(candidatePath, 'corrupted-by-candidate');
        sawMutatedCandidate = true;
      },
    });
    expect(sawMutatedCandidate).toBe(true);
    expect(applied.delivery).toBe('full');
    expect(applied.bytes).toBe(binary.byteLength);
    expect(applied.sha256).toBe(digest);
    expect(readFileSync(target)).toEqual(binary);
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(readdirSync(dir)).toEqual(['app']);

    // Verify failure cleans up BOTH candidate and verified staged file (zero leftovers).
    const failDir = makeTempDir('stitchkit-stream-fail-');
    await expect(
      applyCliUpdate({
        asset: {
          ...currentCliBuildTarget(),
          url: `${origin}/app.gz`,
          compression: 'gzip',
          size: binary.byteLength,
          sha256: digest,
        },
        targetPath: join(failDir, 'app'),
        allowPrivateHosts: true,
        verify: () => {
          throw new Error('probe refused');
        },
      }),
    ).rejects.toThrow('failed verification — probe refused');
    expect(readdirSync(failDir)).toEqual([]);

    // Gzip bomb (4 MiB zeros compressed to ~4 KiB, declared size 128) is aborted immediately with zero leftovers.
    const bomb = Buffer.alloc(4 * 1024 * 1024, 0x41);
    const bombGz = gzipSync(bomb);
    const bombServer = startHttpHandler(() => new Response(bombGz));
    const bombDir = makeTempDir('stitchkit-gzip-bomb-');
    await expect(
      applyCliUpdate({
        asset: {
          ...currentCliBuildTarget(),
          url: `${bombServer.origin}/bomb.gz`,
          compression: 'gzip',
          size: 128,
          sha256: sha256Of(bomb),
        },
        targetPath: join(bombDir, 'app'),
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow(/exceeds 128 bytes/);
    expect(readdirSync(bombDir)).toEqual([]);

    // Pre-download refusal (private host) creates neither target dir nor staging files.
    const untouchedParent = join(makeTempDir('stitchkit-no-mkdir-'), 'nested', 'bin');
    await expect(
      applyCliUpdate({
        asset: {
          ...currentCliBuildTarget(),
          url: `${origin}/app.gz`,
          compression: 'gzip',
          size: binary.byteLength,
          sha256: digest,
        },
        targetPath: join(untouchedParent, 'app'),
      }),
    ).rejects.toThrow(/private address/);
    expect(existsSync(untouchedParent)).toBe(false);
  });

  test('synchronous rollbackCliUpdate streams multi-chunk backup and refuses tampered backups cleanly', async () => {
    const dir = makeTempDir('stitchkit-sync-rollback-');
    const v1 = randomBytes(220 * 1024);
    const v2 = randomBytes(220 * 1024);
    const v1Sha = sha256Of(v1);
    const v2Sha = sha256Of(v2);
    const target = join(dir, 'tool');
    const backup = join(dir, 'tool.prev');
    writeFileSync(target, v1);
    chmodSync(target, 0o700);

    const { origin } = startHttpHandler(() => new Response(gzipSync(v2)));
    const applied = await applyCliUpdate({
      asset: {
        ...currentCliBuildTarget(),
        url: `${origin}/v2.gz`,
        compression: 'gzip',
        size: v2.byteLength,
        sha256: v2Sha,
      },
      targetPath: target,
      backupPath: backup,
      allowPrivateHosts: true,
    });
    expect(applied.backupSha256).toBe(v1Sha);
    expect(statSync(backup).mode & 0o777).toBe(0o700);

    // Rollback must remain synchronous (plain object return, never a Promise).
    const restored = rollbackCliUpdate({
      targetPath: target,
      backupPath: backup,
      expectedSha256: v1Sha,
    });
    expect(restored).not.toBeInstanceOf(Promise);
    expect(restored).toEqual({ path: target, bytes: v1.byteLength, sha256: v1Sha });
    expect(readFileSync(target)).toEqual(v1);
    expect(statSync(target).mode & 0o777).toBe(0o700);
    expect(readdirSync(dir).sort()).toEqual(['tool', 'tool.prev']);

    // Tampered backup leaves target untouched and leaves zero staging files behind.
    writeFileSync(backup, randomBytes(128 * 1024));
    expect(() =>
      rollbackCliUpdate({
        targetPath: target,
        backupPath: backup,
        expectedSha256: v1Sha,
      }),
    ).toThrow(/does not match the expected/);
    expect(readFileSync(target)).toEqual(v1);
    expect(readdirSync(dir).sort()).toEqual(['tool', 'tool.prev']);
  });

  test('resumable download refuses symlinked partialPath without overwriting its target', async () => {
    const dir = makeTempDir('stitchkit-partial-symlink-');
    const outside = makeTempDir('stitchkit-partial-outside-');
    const victim = join(outside, 'keep.txt');
    writeFileSync(victim, 'untouched-secret');

    const binary = randomBytes(96 * 1024);
    const { origin } = startHttpHandler(() => new Response(gzipSync(binary)));
    const stateDir = join(dir, 'state');
    mkdirSync(stateDir, { recursive: true });
    const part = join(stateDir, 'update.part');
    symlinkSync(victim, part);
    writeFileSync(
      `${part}.json`,
      JSON.stringify({ url: `${origin}/app.gz`, sha256: sha256Of(binary) }),
    );

    const applied = await applyCliUpdate({
      asset: {
        ...currentCliBuildTarget(),
        url: `${origin}/app.gz`,
        compression: 'gzip',
        size: binary.byteLength,
        sha256: sha256Of(binary),
      },
      targetPath: join(dir, 'app'),
      partialPath: part,
      allowPrivateHosts: true,
    });
    expect(applied.sha256).toBe(sha256Of(binary));
    expect(readFileSync(victim, 'utf8')).toBe('untouched-secret');
  });

  test('streams mid-transfer onto disk before completion, exposes staged and candidate files during verify, and enforces ephemeral and eager maxBytes', async () => {
    const dir = makeTempDir('stitchkit-stream-mid-');
    const binary = randomBytes(256 * 1024);
    const digest = sha256Of(binary);
    const gzipped = gzipSync(binary);
    const splitAt = 128 * 1024;
    const chunk1 = gzipped.subarray(0, splitAt);
    const chunk2 = gzipped.subarray(splitAt);

    const chunk1Sent = Promise.withResolvers<void>();
    const releaseChunk2 = Promise.withResolvers<void>();
    const { origin, requests } = startHttpHandler((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === '/gated.gz') {
        let stage = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (stage === 0) {
              stage = 1;
              controller.enqueue(chunk1);
              chunk1Sent.resolve();
              return;
            }
            if (stage === 1) {
              stage = 2;
              await releaseChunk2.promise;
              controller.enqueue(chunk2);
              controller.close();
            }
          },
        });
        return new Response(body);
      }
      return new Response(gzipped);
    });

    const target = join(dir, 'app');
    let sawStagedAndCandidate = false;
    const pending = applyCliUpdate({
      asset: {
        ...currentCliBuildTarget(),
        url: `${origin}/gated.gz`,
        compression: 'gzip',
        size: binary.byteLength,
        sha256: digest,
      },
      targetPath: target,
      allowPrivateHosts: true,
      verify: (candidatePath) => {
        const entries = readdirSync(dir);
        const stagedNames = entries.filter((name) => isAtomicStagingName(name));
        expect(stagedNames).toHaveLength(1);
        expect(entries.some((name) => join(dir, name) === candidatePath)).toBe(true);
        sawStagedAndCandidate = true;
      },
    });

    // Wait until chunk 1 arrived and flushed onto the ephemeral staging file on disk.
    await chunk1Sent.promise;
    const deadline = Date.now() + 2_000;
    let midStagingName: string | undefined;
    while (Date.now() < deadline) {
      const candidate = readdirSync(dir).find((name) => isAtomicStagingName(name));
      if (candidate && statSync(join(dir, candidate)).size >= chunk1.byteLength) {
        midStagingName = candidate;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(midStagingName).toBeDefined();
    if (midStagingName) {
      const info = statSync(join(dir, midStagingName));
      expect(info.mode & 0o777).toBe(0o600);
      expect(info.size).toBeGreaterThanOrEqual(chunk1.byteLength);
    }

    releaseChunk2.resolve();
    const applied = await pending;
    expect(sawStagedAndCandidate).toBe(true);
    expect(applied.sha256).toBe(digest);
    expect(readFileSync(target)).toEqual(binary);
    expect(readdirSync(dir)).toEqual(['app']);

    // Ephemeral download without partialPath enforces maxBytes and leaves zero leftovers.
    const capDir = makeTempDir('stitchkit-ephemeral-cap-');
    await expect(
      applyCliUpdate({
        asset: {
          ...currentCliBuildTarget(),
          url: `${origin}/full.gz`,
          compression: 'gzip',
          size: 1024,
          sha256: digest,
        },
        targetPath: join(capDir, 'app'),
        maxBytes: gzipped.byteLength - 1,
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow(/size ceiling/);
    expect(readdirSync(capDir)).toEqual([]);

    // Eager validation refuses invalid maxBytes BEFORE making any HTTP request.
    requests.length = 0;
    for (const badMax of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      await expect(
        applyCliUpdate({
          asset: {
            ...currentCliBuildTarget(),
            url: `${origin}/full.gz`,
            compression: 'gzip',
            size: binary.byteLength,
            sha256: digest,
          },
          targetPath: join(capDir, 'app'),
          maxBytes: badMax,
          allowPrivateHosts: true,
        }),
      ).rejects.toThrow(RangeError);
    }
    expect(requests).toEqual([]);
  });
});

describe('zstdWindowLog bounds', () => {
  test('computes dynamic window log and refuses non-positive or >= 1 GiB sizes', () => {
    expect(zstdWindowLog(100, 200)).toBe(20);
    expect(zstdWindowLog(141_000_000, 142_000_000)).toBe(28);
    expect(zstdWindowLog(2 ** 30 - 1, 1024)).toBe(30);
    expect(() => zstdWindowLog(0, 100)).toThrow(RangeError);
    expect(() => zstdWindowLog(-5, 100)).toThrow(RangeError);
    expect(() => zstdWindowLog(2 ** 30, 100)).toThrow(RangeError);
    expect(() => zstdWindowLog(100, 2 ** 30)).toThrow(RangeError);
  });
});

describe('createCliDistributionRoutes binary deltas', () => {
  test('deltas option serves verified zstd delta smaller than full gzip, caches in .deltas outside channels, and keeps publishCli intact', async () => {
    const root = makeTempDir('stitchkit-dist-delta-');
    const { trust, signing } = makeSigningPair();
    const { v1, v2, v3 } = makePatchablePair();
    const baseUrl = 'https://example.test/cli/channels/stable/';
    const target = currentCliBuildTarget();
    const assetName = `demo-cli-${target.platform}-${target.arch}.gz`;

    await publishVersion(root, {
      version: '1.0.0',
      commit: '1'.repeat(40),
      payload: v1,
      baseUrl,
      retention: 3,
      signing,
      trust,
    });
    await publishVersion(root, {
      version: '1.1.0',
      commit: '2'.repeat(40),
      payload: v2,
      baseUrl,
      retention: 3,
      signing,
      trust,
    });

    const routes = createCliDistributionRoutes({
      root,
      name: 'demo-cli',
      trust,
      serviceName: 'cli-dist',
      deltas: true,
    });
    expect(routes.some((route) => route.action === 'delta')).toBe(true);
    expect(routes.every((route) => route.serviceName === 'cli-dist')).toBe(true);
    const handler = createHandler({ rawRoutes: routes });

    const fullRes = await handler(
      new Request(`https://example.test/cli/channels/stable/1.1.0/${assetName}`),
    );
    expect(fullRes.status).toBe(200);
    const fullSize = Number(fullRes.headers.get('content-length'));
    await fullRes.arrayBuffer();

    const v1Sha = sha256Of(v1);
    const v2Sha = sha256Of(v2);
    const deltaUrl = `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${v1Sha}`;

    // Opt-in default: omitted deltas or deltas: false mounts NO delta route and returns 404.
    for (const disabledRoutes of [
      createCliDistributionRoutes({ root, name: 'demo-cli', trust }),
      createCliDistributionRoutes({ root, name: 'demo-cli', trust, deltas: false }),
    ]) {
      expect(disabledRoutes.some((route) => route.action === 'delta')).toBe(false);
      const disabledHandler = createHandler({ rawRoutes: disabledRoutes });
      expect((await disabledHandler(new Request(deltaUrl))).status).toBe(404);
    }

    const res1 = await handler(new Request(deltaUrl));
    expect(res1.status).toBe(200);
    expect(res1.headers.get('content-type')).toBe(ZSTD_DELTA_CONTENT_TYPE);
    expect(res1.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res1.headers.get(ZSTD_DELTA_HEADER_FORMAT)).toBe(ZSTD_DELTA_FORMAT);
    expect(res1.headers.get(ZSTD_DELTA_HEADER_BASE_SHA256)).toBe(v1Sha);
    expect(res1.headers.get(ZSTD_DELTA_HEADER_TARGET_SHA256)).toBe(v2Sha);
    expect(res1.headers.get(ZSTD_DELTA_HEADER_WINDOW_LOG)).toBe(
      String(zstdWindowLog(v1.byteLength, v2.byteLength)),
    );
    const deltaBytes = new Uint8Array(await res1.arrayBuffer());
    expect(sha256Of(deltaBytes)).toBe(res1.headers.get(ZSTD_DELTA_HEADER_SHA256) ?? '');
    expect(deltaBytes.byteLength).toBeLessThan(Math.floor(fullSize * 0.2));

    // Cache files live strictly outside <root>/channels/.
    expect(existsSync(join(root, '.deltas'))).toBe(true);
    expect(readdirSync(join(root, 'channels', 'stable')).includes('.deltas')).toBe(false);

    // Second request serves identical cached bytes.
    const res2 = await handler(new Request(deltaUrl));
    expect(res2.status).toBe(200);
    expect(new Uint8Array(await res2.arrayBuffer())).toEqual(deltaBytes);

    // Publishing another version via publishCli still passes layout checks cleanly.
    const pub3 = await publishVersion(root, {
      version: '1.2.0',
      commit: '3'.repeat(40),
      payload: v3,
      baseUrl,
      retention: 3,
      signing,
      trust,
    });
    expect(pub3.outcome).toBe('published');
  });

  test('cacheDir option stores deltas outside root and refuses a symlinked cacheDir pointing into channels', async () => {
    const root = makeTempDir('stitchkit-delta-cachedir-root-');
    const externalCache = makeTempDir('stitchkit-delta-cachedir-ext-');
    const { trust, signing } = makeSigningPair();
    const { v1, v2 } = makePatchablePair(256 * 1024);
    const baseUrl = 'https://example.test/cli/channels/stable/';
    const target = currentCliBuildTarget();
    const assetName = `demo-cli-${target.platform}-${target.arch}.gz`;

    await publishVersion(root, {
      version: '1.0.0',
      commit: '1'.repeat(40),
      payload: v1,
      baseUrl,
      signing,
      trust,
    });
    await publishVersion(root, {
      version: '1.1.0',
      commit: '2'.repeat(40),
      payload: v2,
      baseUrl,
      signing,
      trust,
    });

    const handler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        deltas: { cacheDir: externalCache },
      }),
    });
    const deltaUrl = `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${sha256Of(v1)}`;
    const res = await handler(new Request(deltaUrl));
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(readdirSync(externalCache).some((name) => name.endsWith('.zst'))).toBe(true);
    expect(existsSync(join(root, '.deltas'))).toBe(false);

    // Symlinked cacheDir pointing into <root>/channels/stable must be refused fail-closed.
    const symlinkDirParent = makeTempDir('stitchkit-delta-symlink-cache-');
    const symlinkCache = join(symlinkDirParent, 'linked-cache');
    symlinkSync(join(root, 'channels', 'stable'), symlinkCache);
    const events: CliDistributionUnavailableEvent[] = [];
    const escapeHandler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        onUnavailable: (event) => events.push(event),
        deltas: { cacheDir: symlinkCache },
      }),
    });
    const escapeRes = await escapeHandler(new Request(deltaUrl));
    expect(escapeRes.status).toBe(404);
    expect(events.at(-1)?.route).toBe('delta');
    expect(events.at(-1)?.reason).toBe('unsafe-path');

    // Non-existent child under a symlink pointing into <root>/channels/1.0.0 must be refused BEFORE mkdir.
    const versionLink = join(symlinkDirParent, 'linked-version');
    symlinkSync(join(root, 'channels', 'stable', '1.0.0'), versionLink);
    const nestedEscapeHandler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        onUnavailable: (event) => events.push(event),
        deltas: { cacheDir: join(versionLink, 'sub', 'deep') },
      }),
    });
    const nestedEscapeRes = await nestedEscapeHandler(new Request(deltaUrl));
    expect(nestedEscapeRes.status).toBe(404);
    expect(events.at(-1)?.route).toBe('delta');
    expect(events.at(-1)?.reason).toBe('unsafe-path');
    expect(existsSync(join(root, 'channels', 'stable', '1.0.0', 'sub'))).toBe(false);
  });

  test('maxRatio option refuses deltas at or above the configured ratio', async () => {
    const root = makeTempDir('stitchkit-delta-ratio-');
    const { trust, signing } = makeSigningPair();
    const { v1, v2 } = makePatchablePair(256 * 1024);
    const baseUrl = 'https://example.test/cli/channels/stable/';
    const target = currentCliBuildTarget();
    const assetName = `demo-cli-${target.platform}-${target.arch}.gz`;

    await publishVersion(root, {
      version: '1.0.0',
      commit: '1'.repeat(40),
      payload: v1,
      baseUrl,
      signing,
      trust,
    });
    await publishVersion(root, {
      version: '1.1.0',
      commit: '2'.repeat(40),
      payload: v2,
      baseUrl,
      signing,
      trust,
    });

    const strictHandler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        deltas: { maxRatio: 0.0001 },
      }),
    });
    const res = await strictHandler(
      new Request(
        `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${sha256Of(v1)}`,
      ),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('maxCachedDeltas option evicts oldest cached deltas by mtime while keeping the newest', async () => {
    const root = makeTempDir('stitchkit-delta-evict-');
    const cacheDir = makeTempDir('stitchkit-delta-evict-cache-');
    const { trust, signing } = makeSigningPair();
    const { v1, v2, v3 } = makePatchablePair(256 * 1024);
    const baseUrl = 'https://example.test/cli/channels/stable/';
    const target = currentCliBuildTarget();
    const assetName = `demo-cli-${target.platform}-${target.arch}.gz`;

    await publishVersion(root, {
      version: '1.0.0',
      commit: '1'.repeat(40),
      payload: v1,
      baseUrl,
      retention: 3,
      signing,
      trust,
    });
    await publishVersion(root, {
      version: '1.1.0',
      commit: '2'.repeat(40),
      payload: v2,
      baseUrl,
      retention: 3,
      signing,
      trust,
    });
    await publishVersion(root, {
      version: '1.2.0',
      commit: '3'.repeat(40),
      payload: v3,
      baseUrl,
      retention: 3,
      signing,
      trust,
    });

    const handler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        deltas: { cacheDir, maxCachedDeltas: 1 },
      }),
    });
    const v1Sha = sha256Of(v1);
    const v2Sha = sha256Of(v2);

    const first = await handler(
      new Request(
        `https://example.test/cli/channels/stable/1.2.0/${assetName}/delta/${v1Sha}`,
      ),
    );
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    const firstJson = readdirSync(cacheDir).find((name) => name.endsWith('.json'));
    expect(firstJson).toBeDefined();
    if (firstJson) {
      const older = new Date(Date.now() - 60_000);
      utimesSync(join(cacheDir, firstJson), older, older);
    }

    const second = await handler(
      new Request(
        `https://example.test/cli/channels/stable/1.2.0/${assetName}/delta/${v2Sha}`,
      ),
    );
    expect(second.status).toBe(200);
    await second.arrayBuffer();

    const remainingJson = readdirSync(cacheDir).filter((name) => name.endsWith('.json'));
    const remainingZst = readdirSync(cacheDir).filter((name) => name.endsWith('.zst'));
    expect(remainingJson).toHaveLength(1);
    expect(remainingZst).toHaveLength(1);
    expect(remainingJson[0]?.startsWith(v2Sha)).toBe(true);
  });

  test('server zstdPath and encodeTimeoutMs options control the zstd binary and timeout cleanly', async () => {
    const root = makeTempDir('stitchkit-delta-zstd-');
    const { trust, signing } = makeSigningPair();
    const { v1, v2 } = makePatchablePair(128 * 1024);
    const baseUrl = 'https://example.test/cli/channels/stable/';
    const target = currentCliBuildTarget();
    const assetName = `demo-cli-${target.platform}-${target.arch}.gz`;

    await publishVersion(root, {
      version: '1.0.0',
      commit: '1'.repeat(40),
      payload: v1,
      baseUrl,
      signing,
      trust,
    });
    await publishVersion(root, {
      version: '1.1.0',
      commit: '2'.repeat(40),
      payload: v2,
      baseUrl,
      signing,
      trust,
    });

    const url = `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${sha256Of(v1)}`;

    // Missing zstd returns 404 fail-closed.
    const missingHandler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        deltas: { zstdPath: '/nonexistent/stitchkit-missing-zstd' },
      }),
    });
    expect((await missingHandler(new Request(url))).status).toBe(404);

    // Slow zstd script is terminated by encodeTimeoutMs and returns 404.
    const scriptDir = makeTempDir('stitchkit-slow-zstd-');
    const slowPidFile = join(scriptDir, 'slow-zstd.pid');
    trackPidFile(slowPidFile);
    const slowZstd = join(scriptDir, 'slow-zstd.sh');
    writeFileSync(slowZstd, `#!/bin/sh\necho $$ > "${slowPidFile}"\nexec sleep 5\n`, {
      mode: 0o755,
    });
    chmodSync(slowZstd, 0o755);

    const timeoutHandler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        deltas: { zstdPath: slowZstd, encodeTimeoutMs: 120 },
      }),
    });
    const started = performance.now();
    const res = await timeoutHandler(new Request(url));
    expect(res.status).toBe(404);
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  test('maxConcurrent option deduplicates single-flight requests, caps concurrency, and rejects queue overflow with 404', async () => {
    const root = makeTempDir('stitchkit-delta-conc-');
    const work = makeTempDir('stitchkit-delta-conc-log-');
    const { trust, signing } = makeSigningPair();
    const core = randomBytes(128 * 1024);
    const baseUrl = 'https://example.test/cli/channels/stable/';
    const target = currentCliBuildTarget();
    const assetName = `demo-cli-${target.platform}-${target.arch}.gz`;

    // Publish 7 distinct base versions + 1 target version so we can test 7 concurrent unique bases
    // against maxConcurrent=1 (1 active + 4 queued = 5 admitted; >=2 rejected with 404).
    const baseShas: string[] = [];
    for (let index = 1; index <= 7; index += 1) {
      const payload = Buffer.concat([
        core,
        Buffer.from(`base-v${index}-${'x'.repeat(256)}`),
      ]);
      baseShas.push(sha256Of(payload));
      await publishVersion(root, {
        version: `1.0.${index}`,
        commit: String(index).repeat(40),
        payload,
        baseUrl,
        retention: 10,
        signing,
        trust,
      });
    }
    const targetPayload = Buffer.concat([
      core,
      Buffer.from(`target-v2-${'y'.repeat(256)}`),
    ]);
    await publishVersion(root, {
      version: '2.0.0',
      commit: 'f'.repeat(40),
      payload: targetPayload,
      baseUrl,
      retention: 10,
      signing,
      trust,
    });

    const logFile = join(work, 'events.log');
    const wrapPidFile = join(work, 'zstd-wrap.pid');
    trackPidFile(wrapPidFile);
    const wrapper = join(work, 'zstd-wrap.sh');
    writeFileSync(
      wrapper,
      `#!/bin/sh
echo $$ > "${wrapPidFile}"
printf 'start\n' >> "${logFile}"
sleep 0.15
printf 'end\n' >> "${logFile}"
exec zstd "$@"
`,
      { mode: 0o755 },
    );
    chmodSync(wrapper, 0o755);

    const handler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        deltas: { maxConcurrent: 1, zstdPath: wrapper },
      }),
    });

    // 1. Single-flight deduplication: 3 simultaneous requests for the SAME base invoke zstd ONCE.
    const sameUrl = `https://example.test/cli/channels/stable/2.0.0/${assetName}/delta/${baseShas[0]}`;
    const sameResponses = await Promise.all([
      handler(new Request(sameUrl)),
      handler(new Request(sameUrl)),
      handler(new Request(sameUrl)),
    ]);
    expect(sameResponses.map((r) => r.status)).toEqual([200, 200, 200]);
    const sameBodies = await Promise.all(
      sameResponses.map(async (r) => new Uint8Array(await r.arrayBuffer())),
    );
    expect(sameBodies[1]).toEqual(sameBodies[0]);
    expect(sameBodies[2]).toEqual(sameBodies[0]);
    const singleFlightEvents = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(singleFlightEvents).toEqual(['start', 'end']);

    // 2. Overflow & active cap: 6 unique uncached bases simultaneously with maxConcurrent=1 (queue cap 4 -> total 5).
    writeFileSync(logFile, '');
    const burstResponses = await Promise.all(
      baseShas
        .slice(1)
        .map((sha) =>
          handler(
            new Request(
              `https://example.test/cli/channels/stable/2.0.0/${assetName}/delta/${sha}`,
            ),
          ),
        ),
    );
    for (const res of burstResponses) await res.arrayBuffer();
    const statuses = burstResponses.map((res) => res.status);
    expect(statuses.filter((status) => status === 404).length).toBeGreaterThanOrEqual(1);
    expect(statuses.filter((status) => status === 200).length).toBeLessThanOrEqual(5);
    const burstEvents = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
    let activeNow = 0;
    let peakActive = 0;
    for (const entry of burstEvents) {
      activeNow += entry === 'start' ? 1 : -1;
      peakActive = Math.max(peakActive, activeNow);
    }
    expect(peakActive).toBe(1);
    expect(activeNow).toBe(0);
  }, 15_000);

  test('concurrent delta requests with maxConcurrent > maxCachedDeltas both succeed without mutual eviction 404', async () => {
    const root = makeTempDir('stitchkit-delta-evict-race-');
    const cacheDir = makeTempDir('stitchkit-delta-evict-race-cache-');
    const { trust, signing } = makeSigningPair();
    const { v1, v2, v3 } = makePatchablePair(256 * 1024);
    const baseUrl = 'https://example.test/cli/channels/stable/';
    const target = currentCliBuildTarget();
    const assetName = `demo-cli-${target.platform}-${target.arch}.gz`;

    await publishVersion(root, {
      version: '1.0.0',
      commit: '1'.repeat(40),
      payload: v1,
      baseUrl,
      retention: 3,
      signing,
      trust,
    });
    await publishVersion(root, {
      version: '1.1.0',
      commit: '2'.repeat(40),
      payload: v2,
      baseUrl,
      retention: 3,
      signing,
      trust,
    });
    await publishVersion(root, {
      version: '1.2.0',
      commit: '3'.repeat(40),
      payload: v3,
      baseUrl,
      retention: 3,
      signing,
      trust,
    });

    const handler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        deltas: { cacheDir, maxConcurrent: 2, maxCachedDeltas: 1 },
      }),
    });
    const [resA, resB] = await Promise.all([
      handler(
        new Request(
          `https://example.test/cli/channels/stable/1.2.0/${assetName}/delta/${sha256Of(v1)}`,
        ),
      ),
      handler(
        new Request(
          `https://example.test/cli/channels/stable/1.2.0/${assetName}/delta/${sha256Of(v2)}`,
        ),
      ),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = new Uint8Array(await resA.arrayBuffer());
    const bodyB = new Uint8Array(await resB.arrayBuffer());
    expect(sha256Of(bodyA)).toBe(resA.headers.get(ZSTD_DELTA_HEADER_SHA256) ?? '');
    expect(sha256Of(bodyB)).toBe(resB.headers.get(ZSTD_DELTA_HEADER_SHA256) ?? '');

    const finalJson = readdirSync(cacheDir).filter((name) => name.endsWith('.json'));
    const finalZst = readdirSync(cacheDir).filter((name) => name.endsWith('.zst'));
    expect(finalJson).toHaveLength(1);
    expect(finalZst).toHaveLength(1);
  });

  test('orphaned delta metadata self-heals on next request and orphaned .zst files are cleaned on eviction', async () => {
    const root = makeTempDir('stitchkit-delta-orphan-');
    const cacheDir = makeTempDir('stitchkit-delta-orphan-cache-');
    const { trust, signing } = makeSigningPair();
    const { v1, v2 } = makePatchablePair(256 * 1024);
    const baseUrl = 'https://example.test/cli/channels/stable/';
    const target = currentCliBuildTarget();
    const assetName = `demo-cli-${target.platform}-${target.arch}.gz`;

    await publishVersion(root, {
      version: '1.0.0',
      commit: '1'.repeat(40),
      payload: v1,
      baseUrl,
      signing,
      trust,
    });
    await publishVersion(root, {
      version: '1.1.0',
      commit: '2'.repeat(40),
      payload: v2,
      baseUrl,
      signing,
      trust,
    });

    const handler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        deltas: { cacheDir, maxCachedDeltas: 2 },
      }),
    });
    const url = `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${sha256Of(v1)}`;

    const initial = await handler(new Request(url));
    expect(initial.status).toBe(200);
    const initialBytes = new Uint8Array(await initial.arrayBuffer());

    // Delete ONLY the .zst file to simulate an orphaned .json cache record, and plant an orphaned .zst.
    const zstFile = readdirSync(cacheDir).find((name) => name.endsWith('.zst'));
    expect(zstFile).toBeDefined();
    if (zstFile) unlinkSync(join(cacheDir, zstFile));
    const orphanZst = `${'a'.repeat(64)}-${'b'.repeat(64)}-w20.zst`;
    writeFileSync(join(cacheDir, orphanZst), 'orphan');

    const healed = await handler(new Request(url));
    expect(healed.status).toBe(200);
    expect(new Uint8Array(await healed.arrayBuffer())).toEqual(initialBytes);
    expect(existsSync(join(cacheDir, orphanZst))).toBe(false);
    expect(readdirSync(cacheDir).filter((name) => name.endsWith('.zst'))).toHaveLength(1);
    expect(readdirSync(cacheDir).filter((name) => name.endsWith('.json'))).toHaveLength(
      1,
    );
  });

  test('delta route enforces fail-closed 503, 400 param checks, and 404 on manifest, same-sha, missing, or tampered base', async () => {
    const root = makeTempDir('stitchkit-delta-sec-');
    const { trust, signing } = makeSigningPair();
    const { v1, v2 } = makePatchablePair(128 * 1024);
    const baseUrl = 'https://example.test/cli/channels/stable/';
    const target = currentCliBuildTarget();
    const assetName = `demo-cli-${target.platform}-${target.arch}.gz`;

    await publishVersion(root, {
      version: '1.0.0',
      commit: '1'.repeat(40),
      payload: v1,
      baseUrl,
      signing,
      trust,
    });
    await publishVersion(root, {
      version: '1.1.0',
      commit: '2'.repeat(40),
      payload: v2,
      baseUrl,
      signing,
      trust,
    });

    const v1Sha = sha256Of(v1);
    const v2Sha = sha256Of(v2);

    // 503 when root is undefined or trust is empty.
    const unconfigured = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root: undefined,
        name: 'demo-cli',
        trust,
        deltas: true,
      }),
    });
    expect(
      (
        await unconfigured(
          new Request(
            `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${v1Sha}`,
          ),
        )
      ).status,
    ).toBe(503);
    const emptyTrust = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust: { keys: {} },
        deltas: true,
      }),
    });
    expect(
      (
        await emptyTrust(
          new Request(
            `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${v1Sha}`,
          ),
        )
      ).status,
    ).toBe(503);

    const handler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        deltas: true,
      }),
    });

    // 400 on invalid params.
    for (const badUrl of [
      `https://example.test/cli/channels/stable/not-semver/${assetName}/delta/${v1Sha}`,
      `https://example.test/cli/channels/stable/1.1.0/.hidden/delta/${v1Sha}`,
      `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/not-a-sha`,
      `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${'A'.repeat(64)}`,
    ]) {
      expect((await handler(new Request(badUrl))).status).toBe(400);
    }

    // 404 on manifest.json, same sha, unknown sha.
    expect(
      (
        await handler(
          new Request(
            `https://example.test/cli/channels/stable/1.1.0/manifest.json/delta/${v1Sha}`,
          ),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await handler(
          new Request(
            `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${v2Sha}`,
          ),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await handler(
          new Request(
            `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${'0'.repeat(64)}`,
          ),
        )
      ).status,
    ).toBe(404);

    // Tampered prior version manifest signature is refused (404).
    const baseManifestPath = join(root, 'channels', 'stable', '1.0.0', 'manifest.json');
    const parsedBase = JSON.parse(readFileSync(baseManifestPath, 'utf8'));
    writeFileSync(
      baseManifestPath,
      JSON.stringify({ ...parsedBase, commit: '9'.repeat(40) }),
    );
    expect(
      (
        await handler(
          new Request(
            `https://example.test/cli/channels/stable/1.1.0/${assetName}/delta/${v1Sha}`,
          ),
        )
      ).status,
    ).toBe(404);
  });
});

describe('applyCliUpdate binary deltas and negative-control fallbacks', () => {
  test('delta option patches an existing binary and symlinked binary end-to-end with delivery delta', async () => {
    const root = makeTempDir('stitchkit-e2e-delta-root-');
    const installDir = makeTempDir('stitchkit-e2e-delta-bin-');
    const { trust, signing } = makeSigningPair();
    const { v1, v2 } = makePatchablePair(512 * 1024);

    const routes = createCliDistributionRoutes({
      root,
      name: 'demo-cli',
      trust,
      deltas: true,
    });
    const handler = createHandler({ rawRoutes: routes });
    const { origin, requests } = startHttpHandler((request) => handler(request));
    const baseUrl = `${origin}/cli/channels/stable/`;

    await publishVersion(root, {
      version: '1.0.0',
      commit: '1'.repeat(40),
      payload: v1,
      baseUrl,
      signing,
      trust,
    });
    const pub2 = await publishVersion(root, {
      version: '1.1.0',
      commit: '2'.repeat(40),
      payload: v2,
      baseUrl,
      signing,
      trust,
    });
    const asset = pub2.manifest.assets[0];
    if (!asset) throw new Error('expected published asset');

    // 1. Direct regular binary at targetPath.
    const target = join(installDir, 'demo-cli');
    const backup = join(installDir, 'demo-cli.prev');
    writeFileSync(target, v1);
    chmodSync(target, 0o755);

    let verifiedCandidateBytes = 0;
    const applied = await applyCliUpdate({
      asset,
      manifest: pub2.manifest,
      trust,
      targetPath: target,
      backupPath: backup,
      allowPrivateHosts: true,
      delta: true,
      verify: (candidate) => {
        verifiedCandidateBytes = statSync(candidate).size;
      },
    });
    expect(applied.delivery).toBe('delta');
    expect(applied.sha256).toBe(sha256Of(v2));
    expect(applied.backupSha256).toBe(sha256Of(v1));
    expect(verifiedCandidateBytes).toBe(v2.byteLength);
    expect(readFileSync(target)).toEqual(v2);
    expect(readFileSync(backup)).toEqual(v1);
    expect(requests.some((path) => path.includes(`/delta/${sha256Of(v1)}`))).toBe(true);
    expect(requests.some((path) => path.endsWith('.gz'))).toBe(false);
    expect(readdirSync(installDir).sort()).toEqual(['demo-cli', 'demo-cli.prev']);

    // 2. Valid symlink at targetPath resolves via realpath for patching, and atomic rename replaces the symlink itself.
    const realStore = makeTempDir('stitchkit-e2e-symlink-real-');
    const realBinary = join(realStore, 'demo-cli-v1');
    writeFileSync(realBinary, v1);
    chmodSync(realBinary, 0o755);
    const linkDir = makeTempDir('stitchkit-e2e-symlink-link-');
    const linkTarget = join(linkDir, 'demo-cli');
    symlinkSync(realBinary, linkTarget);

    requests.length = 0;
    const symlinkApplied = await applyCliUpdate({
      asset,
      manifest: pub2.manifest,
      trust,
      targetPath: linkTarget,
      allowPrivateHosts: true,
      delta: true,
    });
    expect(symlinkApplied.delivery).toBe('delta');
    expect(lstatSync(linkTarget).isSymbolicLink()).toBe(false);
    expect(readFileSync(linkTarget)).toEqual(v2);
    expect(readFileSync(realBinary)).toEqual(v1);
  });

  test('deltaUrl and timeoutMs options override delta endpoint and fall back cleanly on delta timeout', async () => {
    const root = makeTempDir('stitchkit-client-delta-opts-root-');
    const dir = makeTempDir('stitchkit-client-delta-opts-bin-');
    const { trust, signing } = makeSigningPair();
    const { v1, v2 } = makePatchablePair(256 * 1024);

    const distHandler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        deltas: true,
      }),
    });
    const customHits: string[] = [];
    const { origin } = startHttpHandler(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/custom-delta') {
        customHits.push(url.pathname);
        const target = currentCliBuildTarget();
        const assetName = `demo-cli-${target.platform}-${target.arch}.gz`;
        return distHandler(
          new Request(
            `${origin}/cli/channels/stable/1.1.0/${assetName}/delta/${sha256Of(v1)}`,
          ),
        );
      }
      if (url.pathname === '/slow-delta') {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return new Response('too late', { status: 504 });
      }
      return distHandler(request);
    });
    const baseUrl = `${origin}/cli/channels/stable/`;
    await publishVersion(root, {
      version: '1.0.0',
      commit: '1'.repeat(40),
      payload: v1,
      baseUrl,
      signing,
      trust,
    });
    const pub2 = await publishVersion(root, {
      version: '1.1.0',
      commit: '2'.repeat(40),
      payload: v2,
      baseUrl,
      signing,
      trust,
    });
    const asset = pub2.manifest.assets[0];
    if (!asset) throw new Error('expected published asset');

    // Explicit deltaUrl succeeds with delivery: 'delta'.
    const target1 = join(dir, 'cli-custom');
    writeFileSync(target1, v1);
    const appliedCustom = await applyCliUpdate({
      asset,
      manifest: pub2.manifest,
      trust,
      targetPath: target1,
      allowPrivateHosts: true,
      delta: { deltaUrl: `${origin}/custom-delta`, timeoutMs: 10_000 },
    });
    expect(appliedCustom.delivery).toBe('delta');
    expect(customHits).toEqual(['/custom-delta']);
    expect(readFileSync(target1)).toEqual(v2);

    // Tight delta timeoutMs aborts slow delta and falls back transparently to full asset.
    const target2 = join(dir, 'cli-timeout');
    writeFileSync(target2, v1);
    const started = performance.now();
    const appliedFallback = await applyCliUpdate({
      asset,
      manifest: pub2.manifest,
      trust,
      targetPath: target2,
      allowPrivateHosts: true,
      delta: { deltaUrl: `${origin}/slow-delta`, timeoutMs: 150 },
    });
    expect(appliedFallback.delivery).toBe('full');
    expect(performance.now() - started).toBeLessThan(1_800);
    expect(readFileSync(target2)).toEqual(v2);
  });

  test('client zstdPath fallback and negative controls: missing zstd, missing/dangling target, 404, hostile windowLog, corrupt delta, SSRF refusal, and eager option validation', async () => {
    const { trust, signing } = makeSigningPair();
    const { v1, v2 } = makePatchablePair(128 * 1024);
    const v1Sha = sha256Of(v1);
    const v2Sha = sha256Of(v2);
    const v2Gz = gzipSync(v2);

    // Produce a real valid zstd delta (v1 -> v2) so zstdPath positive/negative controls run against valid bytes.
    const fixtureDir = makeTempDir('stitchkit-valid-delta-fix-');
    const v1Path = join(fixtureDir, 'v1.bin');
    const v2Path = join(fixtureDir, 'v2.bin');
    const realDeltaPath = join(fixtureDir, 'v1-v2.zst');
    writeFileSync(v1Path, v1);
    writeFileSync(v2Path, v2);
    const encodedReal = await encodeZstdDelta({
      baseRawPath: v1Path,
      targetRawPath: v2Path,
      outputPath: realDeltaPath,
      windowLog: zstdWindowLog(v1.byteLength, v2.byteLength),
      maxDeltaBytes: v2.byteLength,
      timeoutMs: 10_000,
    });
    const realDeltaBytes = readFileSync(realDeltaPath);

    let deltaMode: 'valid' | '404' | 'hostile-window' | 'corrupt-body' | 'corrupt-zstd' =
      '404';
    const { origin, requests } = startHttpHandler((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === '/app.gz') return new Response(v2Gz);
      if (pathname.includes('/delta/')) {
        if (deltaMode === '404') return new Response('nope', { status: 404 });
        if (deltaMode === 'valid') {
          return new Response(realDeltaBytes, {
            status: 200,
            headers: {
              'content-type': ZSTD_DELTA_CONTENT_TYPE,
              [ZSTD_DELTA_HEADER_FORMAT]: ZSTD_DELTA_FORMAT,
              [ZSTD_DELTA_HEADER_WINDOW_LOG]: String(
                zstdWindowLog(v1.byteLength, v2.byteLength),
              ),
              [ZSTD_DELTA_HEADER_SHA256]: encodedReal.sha256,
              [ZSTD_DELTA_HEADER_BASE_SHA256]: v1Sha,
              [ZSTD_DELTA_HEADER_TARGET_SHA256]: v2Sha,
            },
          });
        }
        const body = Buffer.from('not-a-valid-zstd-frame');
        const headers: Record<string, string> = {
          'content-type': ZSTD_DELTA_CONTENT_TYPE,
          [ZSTD_DELTA_HEADER_FORMAT]: ZSTD_DELTA_FORMAT,
          [ZSTD_DELTA_HEADER_WINDOW_LOG]: deltaMode === 'hostile-window' ? '30' : '20',
          [ZSTD_DELTA_HEADER_SHA256]:
            deltaMode === 'corrupt-body' ? '0'.repeat(64) : sha256Of(body),
          [ZSTD_DELTA_HEADER_BASE_SHA256]: v1Sha,
          [ZSTD_DELTA_HEADER_TARGET_SHA256]: v2Sha,
        };
        return new Response(body, { status: 200, headers });
      }
      return new Response('missing', { status: 404 });
    });

    const asset: CliBuildAsset = {
      ...currentCliBuildTarget(),
      url: `${origin}/app.gz`,
      compression: 'gzip',
      size: v2.byteLength,
      sha256: v2Sha,
    };
    const unsigned: CliBuildManifest = {
      name: 'demo-cli',
      version: '1.1.0',
      commit: '2'.repeat(40),
      builtAt: '2026-12-05T00:00:00.000Z',
      assets: [asset],
    };
    const manifest: CliBuildManifest = {
      ...unsigned,
      signature: signCliManifest(unsigned, signing),
    };

    // 1. Eager validation refuses malformed delta options BEFORE any network or filesystem access.
    requests.length = 0;
    await expect(
      applyCliUpdate({
        asset,
        manifest,
        trust,
        targetPath: join(makeTempDir('stitchkit-bad-delta-'), 'app'),
        allowPrivateHosts: true,
        delta: { timeoutMs: 0 },
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      applyCliUpdate({
        asset,
        manifest,
        trust,
        targetPath: join(makeTempDir('stitchkit-bad-delta2-'), 'app'),
        allowPrivateHosts: true,
        delta: { zstdPath: '   ' },
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      applyCliUpdate({
        asset,
        manifest,
        trust,
        targetPath: join(makeTempDir('stitchkit-bad-delta3-'), 'app'),
        allowPrivateHosts: true,
        delta: { deltaUrl: 'ftp://example.invalid/delta' },
      }),
    ).rejects.toThrow(TypeError);
    expect(requests).toEqual([]);

    // 2. Missing target skips delta without making any delta HTTP request.
    const missingDir = makeTempDir('stitchkit-delta-missing-target-');
    requests.length = 0;
    const missingApplied = await applyCliUpdate({
      asset,
      manifest,
      trust,
      targetPath: join(missingDir, 'app'),
      allowPrivateHosts: true,
      delta: true,
    });
    expect(missingApplied.delivery).toBe('full');
    expect(requests).toEqual(['/app.gz']);

    // 3. Dangling symlink at target skips delta without making any delta HTTP request.
    const danglingDir = makeTempDir('stitchkit-delta-dangling-');
    const danglingTarget = join(danglingDir, 'app');
    symlinkSync(join(danglingDir, 'no-such-file'), danglingTarget);
    requests.length = 0;
    const danglingApplied = await applyCliUpdate({
      asset,
      manifest,
      trust,
      targetPath: danglingTarget,
      allowPrivateHosts: true,
      delta: true,
    });
    expect(danglingApplied.delivery).toBe('full');
    expect(requests).toEqual(['/app.gz']);
    expect(readFileSync(danglingTarget)).toEqual(v2);

    // 4. Client zstdPath runtime proof against a real valid delta: custom wrapper succeeds, missing binary falls back.
    const customZstdDir = makeTempDir('stitchkit-delta-custom-zstd-');
    const customMarker = join(customZstdDir, 'invoked');
    const customPidFile = join(customZstdDir, 'custom-zstd.pid');
    trackPidFile(customPidFile);
    const customZstd = join(customZstdDir, 'custom-zstd.sh');
    writeFileSync(
      customZstd,
      `#!/bin/sh\necho $$ > "${customPidFile}"\ntouch "${customMarker}"\nexec zstd "$@"\n`,
      { mode: 0o755 },
    );
    chmodSync(customZstd, 0o755);
    const customTarget = join(customZstdDir, 'app');
    writeFileSync(customTarget, v1);
    deltaMode = 'valid';
    const customApplied = await applyCliUpdate({
      asset,
      manifest,
      trust,
      targetPath: customTarget,
      allowPrivateHosts: true,
      delta: { zstdPath: customZstd },
    });
    expect(customApplied.delivery).toBe('delta');
    expect(existsSync(customMarker)).toBe(true);
    expect(readFileSync(customTarget)).toEqual(v2);

    const noZstdDir = makeTempDir('stitchkit-delta-nozstd-');
    const noZstdTarget = join(noZstdDir, 'app');
    writeFileSync(noZstdTarget, v1);
    const noZstdApplied = await applyCliUpdate({
      asset,
      manifest,
      trust,
      targetPath: noZstdTarget,
      allowPrivateHosts: true,
      delta: { zstdPath: '/nonexistent/stitchkit-no-zstd' },
    });
    expect(noZstdApplied.delivery).toBe('full');
    expect(readFileSync(noZstdTarget)).toEqual(v2);
    expect(readdirSync(noZstdDir)).toEqual(['app']);

    // 5. Hostile windowLog (30 for a 128 KiB binary) is refused BEFORE invoking zstd, falling back cleanly.
    const markerDir = makeTempDir('stitchkit-delta-hostile-w-');
    const markerFile = join(markerDir, 'zstd-called');
    const trapPidFile = join(markerDir, 'trap-zstd.pid');
    trackPidFile(trapPidFile);
    const trapZstd = join(markerDir, 'trap-zstd.sh');
    writeFileSync(
      trapZstd,
      `#!/bin/sh\necho $$ > "${trapPidFile}"\ntouch "${markerFile}"\nexit 1\n`,
      { mode: 0o755 },
    );
    chmodSync(trapZstd, 0o755);
    const hostileTarget = join(markerDir, 'app');
    writeFileSync(hostileTarget, v1);
    deltaMode = 'hostile-window';
    const hostileApplied = await applyCliUpdate({
      asset,
      manifest,
      trust,
      targetPath: hostileTarget,
      allowPrivateHosts: true,
      delta: { zstdPath: trapZstd },
    });
    expect(hostileApplied.delivery).toBe('full');
    expect(existsSync(markerFile)).toBe(false);
    expect(readFileSync(hostileTarget)).toEqual(v2);

    // 6. 404, delta sha256 mismatch, and corrupt zstd payload each fall back to full with zero leftovers.
    for (const mode of ['404', 'corrupt-body', 'corrupt-zstd'] as const) {
      deltaMode = mode;
      const modeDir = makeTempDir(`stitchkit-delta-fb-${mode}-`);
      const modeTarget = join(modeDir, 'app');
      writeFileSync(modeTarget, v1);
      const fallback = await applyCliUpdate({
        asset,
        manifest,
        trust,
        targetPath: modeTarget,
        allowPrivateHosts: true,
        delta: true,
      });
      expect(fallback.delivery).toBe('full');
      expect(readFileSync(modeTarget)).toEqual(v2);
      expect(readdirSync(modeDir)).toEqual(['app']);
    }

    // 7. SSRF refusal is NEVER swallowed by delta fallback: asset.url uses ftp:// (outside signing payload),
    // so if delta swallowed SafeFetchError('private-address'), fallback would throw non-http(s) instead.
    const ssrfDir = makeTempDir('stitchkit-delta-ssrf-');
    const ssrfTarget = join(ssrfDir, 'app');
    writeFileSync(ssrfTarget, v1);
    requests.length = 0;
    const ssrfErr = await applyCliUpdate({
      asset: { ...asset, url: 'ftp://example.invalid/app.gz' },
      manifest,
      trust,
      targetPath: ssrfTarget,
      allowPrivateHosts: false,
      delta: { deltaUrl: 'http://127.0.0.1:9/delta' },
    }).catch((error: unknown) => error);
    expect(ssrfErr).toBeInstanceOf(SafeFetchError);
    expect(ssrfErr).toMatchObject({ reason: 'private-address' });
    expect(requests).toEqual([]);
  });

  test('rejects a real valid zstd delta whose patched output fails manifest sha256 or size and falls back cleanly', async () => {
    const { trust, signing } = makeSigningPair();
    const { v1, v2 } = makePatchablePair(128 * 1024);
    const v1Sha = sha256Of(v1);
    const v2Sha = sha256Of(v2);
    const v2Gz = gzipSync(v2);

    // Build two real valid zstd deltas from v1: one produces wrong bytes of exact v2 size, another wrong size.
    const sameSizeWrong = Buffer.from(v2);
    sameSizeWrong[sameSizeWrong.byteLength - 1] =
      (sameSizeWrong[sameSizeWrong.byteLength - 1] ?? 0) ^ 0xff;
    const wrongSizePayload = Buffer.concat([v2, Buffer.from('extra-bytes')]);

    const work = makeTempDir('stitchkit-post-patch-verify-');
    const v1Path = join(work, 'v1.bin');
    const wrongSamePath = join(work, 'wrong-same.bin');
    const wrongSizePath = join(work, 'wrong-size.bin');
    writeFileSync(v1Path, v1);
    writeFileSync(wrongSamePath, sameSizeWrong);
    writeFileSync(wrongSizePath, wrongSizePayload);

    const deltaSamePath = join(work, 'delta-same.zst');
    const deltaSizePath = join(work, 'delta-size.zst');
    const encSame = await encodeZstdDelta({
      baseRawPath: v1Path,
      targetRawPath: wrongSamePath,
      outputPath: deltaSamePath,
      windowLog: zstdWindowLog(v1.byteLength, sameSizeWrong.byteLength),
      maxDeltaBytes: v2.byteLength,
      timeoutMs: 10_000,
    });
    const encSize = await encodeZstdDelta({
      baseRawPath: v1Path,
      targetRawPath: wrongSizePath,
      outputPath: deltaSizePath,
      windowLog: zstdWindowLog(v1.byteLength, wrongSizePayload.byteLength),
      maxDeltaBytes: wrongSizePayload.byteLength,
      timeoutMs: 10_000,
    });
    const sameBytes = readFileSync(deltaSamePath);
    const sizeBytes = readFileSync(deltaSizePath);

    let activeVariant: 'wrong-sha' | 'wrong-size' = 'wrong-sha';
    const { origin } = startHttpHandler((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === '/app.gz') return new Response(v2Gz);
      if (pathname.includes('/delta/')) {
        const bytes = activeVariant === 'wrong-sha' ? sameBytes : sizeBytes;
        const sha = activeVariant === 'wrong-sha' ? encSame.sha256 : encSize.sha256;
        return new Response(bytes, {
          status: 200,
          headers: {
            'content-type': ZSTD_DELTA_CONTENT_TYPE,
            [ZSTD_DELTA_HEADER_FORMAT]: ZSTD_DELTA_FORMAT,
            [ZSTD_DELTA_HEADER_WINDOW_LOG]: String(
              zstdWindowLog(v1.byteLength, v2.byteLength),
            ),
            [ZSTD_DELTA_HEADER_SHA256]: sha,
            [ZSTD_DELTA_HEADER_BASE_SHA256]: v1Sha,
            [ZSTD_DELTA_HEADER_TARGET_SHA256]: v2Sha,
          },
        });
      }
      return new Response('missing', { status: 404 });
    });

    const asset: CliBuildAsset = {
      ...currentCliBuildTarget(),
      url: `${origin}/app.gz`,
      compression: 'gzip',
      size: v2.byteLength,
      sha256: v2Sha,
    };
    const unsigned: CliBuildManifest = {
      name: 'demo-cli',
      version: '1.1.0',
      commit: '2'.repeat(40),
      builtAt: '2026-12-05T00:00:00.000Z',
      assets: [asset],
    };
    const manifest: CliBuildManifest = {
      ...unsigned,
      signature: signCliManifest(unsigned, signing),
    };

    for (const variant of ['wrong-sha', 'wrong-size'] as const) {
      activeVariant = variant;
      const dir = makeTempDir(`stitchkit-post-patch-${variant}-`);
      const target = join(dir, 'app');
      writeFileSync(target, v1);
      const applied = await applyCliUpdate({
        asset,
        manifest,
        trust,
        targetPath: target,
        allowPrivateHosts: true,
        delta: true,
      });
      expect(applied.delivery).toBe('full');
      expect(applied.sha256).toBe(v2Sha);
      expect(readFileSync(target)).toEqual(v2);
      expect(readdirSync(dir)).toEqual(['app']);
    }
  });
});
