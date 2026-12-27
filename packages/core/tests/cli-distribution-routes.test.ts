import { afterEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { type CliTrustRoot, signCliManifest } from '../src/entrypoints/cli';
import {
  CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE,
  type CliDistributionUnavailableEvent,
  createCliDistributionRoutes,
  isCliDistributionUnpublishedResponse,
  publishCli,
} from '../src/entrypoints/cli/publish';
import { createHandler } from '../src/entrypoints/handler';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

async function publishSignedChannel(
  root: string,
  channel: string,
  opts: {
    readonly name?: string;
    readonly version?: string;
    readonly commit?: string;
    readonly payload?: Uint8Array;
    readonly baseUrl?: string;
    readonly signing: { readonly keyId: string; readonly privateKey: string };
    readonly trust: CliTrustRoot;
  },
) {
  const name = opts.name ?? 'demo-cli';
  const version = opts.version ?? '1.2.3';
  const commit = opts.commit ?? 'a'.repeat(40);
  const storageRoot = join(root, 'channels', channel);
  mkdirSync(storageRoot, { recursive: true });
  const payload = opts.payload ?? new TextEncoder().encode('#!/bin/sh\necho hello\n');
  const baseUrl = opts.baseUrl ?? `https://example.test/cli/channels/${channel}/`;
  return publishCli({
    name,
    version,
    commit,
    storageRoot,
    baseUrl,
    targets: [{ platform: 'linux', arch: 'x64' }],
    signing: opts.signing,
    trust: opts.trust,
    admit: () => undefined,
    build: () => payload,
  });
}

describe('createCliDistributionRoutes', () => {
  test('serves verified channel manifest, immutable versioned manifest, streamed asset, and install.sh', async () => {
    const root = makeTempDir('stitchkit-cli-dist-');
    const { trust, signing } = makeSigningPair();
    const binaryPayload = new TextEncoder().encode('#!/bin/sh\necho "verified-build"\n');
    await publishSignedChannel(root, 'stable', {
      version: '1.2.3+build.7',
      payload: binaryPayload,
      signing,
      trust,
    });

    const routes = createCliDistributionRoutes({
      root,
      name: 'demo-cli',
      trust,
      serviceName: 'cli-dist',
    });
    expect(routes.every((route) => route.serviceName === 'cli-dist')).toBe(true);
    const handler = createHandler({ rawRoutes: routes });

    // Channel manifest returns exact raw bytes with no-store
    const rawDiskManifest = readFileSync(
      join(root, 'channels', 'stable', 'manifest.json'),
    );
    const manifestRes = await handler(
      new Request('https://example.test/cli/channels/stable/manifest.json'),
    );
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('cache-control')).toBe('no-store');
    expect(manifestRes.headers.get('content-type')).toBe('application/json');
    expect(new Uint8Array(await manifestRes.arrayBuffer())).toEqual(
      new Uint8Array(rawDiskManifest),
    );

    // Versioned manifest (+build metadata) returns immutable raw bytes
    const versionRes = await handler(
      new Request(
        'https://example.test/cli/channels/stable/1.2.3%2Bbuild.7/manifest.json',
      ),
    );
    expect(versionRes.status).toBe(200);
    expect(versionRes.headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(new Uint8Array(await versionRes.arrayBuffer())).toEqual(
      new Uint8Array(rawDiskManifest),
    );

    // Binary asset streams from descriptor with immutable cache + Content-Disposition + Content-Length
    const assetRes = await handler(
      new Request(
        'https://example.test/cli/channels/stable/1.2.3%2Bbuild.7/demo-cli-linux-x64.gz',
      ),
    );
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(assetRes.headers.get('content-disposition')).toBe(
      'attachment; filename="demo-cli-linux-x64.gz"',
    );
    const gzBytes = new Uint8Array(await assetRes.arrayBuffer());
    expect(Number(assetRes.headers.get('content-length'))).toBe(gzBytes.byteLength);
    expect(new Uint8Array(gunzipSync(gzBytes))).toEqual(binaryPayload);

    // Installer renders from verified manifest
    const installerRes = await handler(
      new Request('https://example.test/cli/install.sh'),
    );
    expect(installerRes.status).toBe(200);
    expect(installerRes.headers.get('cache-control')).toBe('no-store');
    expect(installerRes.headers.get('content-type')).toBe(
      'text/x-shellscript; charset=utf-8',
    );
    const script = await installerRes.text();
    expect(script).toContain("binary='demo-cli'");
    expect(script).toContain(`dir="\${INSTALL_DIR:-$HOME/.local/bin}"`);
    expect(script).toContain('1.2.3+build.7');
  });

  test('supports custom channels, installerChannel, basePath, binaryName, and installDir', async () => {
    const root = makeTempDir('stitchkit-cli-custom-');
    const { trust, signing } = makeSigningPair();
    await publishSignedChannel(root, 'canary', {
      version: '0.9.0',
      baseUrl: 'https://example.test/downloads/channels/canary/',
      signing,
      trust,
    });

    const handler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        channels: ['stable', 'canary'],
        installerChannel: 'canary',
        basePath: '/downloads',
        binaryName: 'dmc',
        installDir: '$HOME/bin',
        afterInstall: ['register-program'],
      }),
    });

    const installerRes = await handler(
      new Request('https://example.test/downloads/install.sh'),
    );
    expect(installerRes.status).toBe(200);
    const script = await installerRes.text();
    expect(script).toContain("binary='dmc'");
    expect(script).toContain(`dir="\${INSTALL_DIR:-$HOME/bin}"`);
    expect(script).toContain('0.9.0');
    expect(script).toContain(`"$dir/$binary" 'register-program' </dev/null`);

    // Default /cli prefix is not mounted when basePath is customized
    const oldPrefix = await handler(new Request('https://example.test/cli/install.sh'));
    expect(oldPrefix.status).toBe(404);

    // Root basePath '/' mounts directly at /install.sh
    const rootMounted = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        channels: ['canary'],
        basePath: '/',
      }),
    });
    expect(
      (await rootMounted(new Request('https://example.test/install.sh'))).status,
    ).toBe(200);
  });

  test('separates unpublished 503 for missing channel from unavailable 503 for unconfigured root, empty trust, or invalid/untrusted manifest', async () => {
    const root = makeTempDir('stitchkit-cli-fail-');
    const { trust, signing } = makeSigningPair();
    const events: CliDistributionUnavailableEvent[] = [];

    expect(Object.isFrozen(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE)).toBe(true);
    expect(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE).toEqual({
      status: 503,
      header: 'x-stitchkit-cli-distribution-state',
      headerValue: 'unpublished',
      body: 'No verified CLI build is published',
    });

    const assertUnavailableFault = async (res: Response) => {
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.header)).toBe(
        'unavailable',
      );
      expect(isCliDistributionUnpublishedResponse(res)).toBe(false);
      expect(res.bodyUsed).toBe(false);
      expect(await res.text()).toBe('CLI distribution is unavailable');
    };

    const assertUnpublishedEmpty = async (res: Response) => {
      expect(res.status).toBe(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.status);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.header)).toBe(
        CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.headerValue,
      );
      expect(isCliDistributionUnpublishedResponse(res)).toBe(true);
      expect(res.bodyUsed).toBe(false);
      expect(await res.text()).toBe(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.body);
    };

    // 1. Unconfigured root -> unavailable (never unpublished)
    const unconfigured = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root: undefined,
        name: 'demo-cli',
        trust,
        onUnavailable: (event) => events.push(event),
      }),
    });
    for (const url of [
      'https://example.test/cli/channels/stable/manifest.json',
      'https://example.test/cli/install.sh',
      'https://example.test/cli/channels/stable/1.0.0/manifest.json',
      'https://example.test/cli/channels/stable/1.0.0/demo-cli-linux-x64.gz',
    ]) {
      await assertUnavailableFault(await unconfigured(new Request(url)));
    }
    expect(events.map((e) => e.reason)).toEqual([
      'unconfigured-root',
      'unconfigured-root',
      'unconfigured-root',
      'unconfigured-root',
    ]);

    // 1b. Non-existent config.root directory is io-error (unavailable), never missing (unpublished)
    events.length = 0;
    const missingRoot = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root: join(root, 'does-not-exist'),
        name: 'demo-cli',
        trust,
        onUnavailable: (event) => events.push(event),
      }),
    });
    await assertUnavailableFault(
      await missingRoot(
        new Request('https://example.test/cli/channels/stable/manifest.json'),
      ),
    );
    expect(events[0]?.reason).toBe('io-error');

    // 1c. Existing empty root (before channels/ exists) IS genuinely unpublished (missing)
    events.length = 0;
    const freshLive = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        onUnavailable: (event) => events.push(event),
      }),
    });
    await assertUnpublishedEmpty(
      await freshLive(
        new Request('https://example.test/cli/channels/stable/manifest.json'),
      ),
    );
    expect(events.at(-1)?.reason).toBe('missing');
    await assertUnpublishedEmpty(
      await freshLive(new Request('https://example.test/cli/install.sh')),
    );
    expect(events.at(-1)?.reason).toBe('missing');

    // 2. Empty or blank trust root fails closed with unavailable even when valid signed manifest exists on disk
    await publishSignedChannel(root, 'stable', { signing, trust });
    const invalidTrusts: ReadonlyArray<{ keys: Record<string, string> }> = [
      { keys: {} },
      { keys: { release: '   ' } },
      { keys: { ' release ': trust.keys.release ?? '' } },
    ];
    for (const badTrust of invalidTrusts) {
      events.length = 0;
      const emptyTrust = createHandler({
        rawRoutes: createCliDistributionRoutes({
          root,
          name: 'demo-cli',
          trust: badTrust,
          onUnavailable: (event) => events.push(event),
        }),
      });
      await assertUnavailableFault(
        await emptyTrust(
          new Request('https://example.test/cli/channels/stable/manifest.json'),
        ),
      );
      expect(events[0]?.reason).toBe('empty-trust-root');
    }

    // 3. Wrong expected name -> unavailable
    events.length = 0;
    const wrongName = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'other-cli',
        trust,
        onUnavailable: (event) => events.push(event),
      }),
    });
    await assertUnavailableFault(
      await wrongName(
        new Request('https://example.test/cli/channels/stable/manifest.json'),
      ),
    );
    expect(events[0]?.reason).toBe('identity-mismatch');

    // 4. maxManifestBytes exceeded -> unavailable
    events.length = 0;
    const tinyLimit = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        maxManifestBytes: 64,
        onUnavailable: (event) => events.push(event),
      }),
    });
    await assertUnavailableFault(
      await tinyLimit(
        new Request('https://example.test/cli/channels/stable/manifest.json'),
      ),
    );
    expect(events[0]?.reason).toBe('too-large');

    // 5. Missing beta channel is unpublished; tampered/unsigned/empty-assets manifests are unavailable
    events.length = 0;
    const live = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        onUnavailable: (event) => events.push(event),
      }),
    });
    await assertUnpublishedEmpty(
      await live(new Request('https://example.test/cli/channels/beta/manifest.json')),
    );
    expect(events.at(-1)?.reason).toBe('missing');

    // Tamper signature in stable manifest -> unavailable
    const manifestPath = join(root, 'channels', 'stable', 'manifest.json');
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({ ...parsed, commit: 'b'.repeat(40) }));
    await assertUnavailableFault(
      await live(new Request('https://example.test/cli/channels/stable/manifest.json')),
    );
    expect(events.at(-1)?.reason).toBe('untrusted-signature');
    expect(events.at(-1)?.verdict).toBe('invalid');
    await assertUnavailableFault(
      await live(new Request('https://example.test/cli/install.sh')),
    );
    expect(events.at(-1)?.reason).toBe('untrusted-signature');

    // Remove signature completely -> unavailable
    const { signature: _dropped, ...unsigned } = parsed;
    writeFileSync(manifestPath, JSON.stringify(unsigned));
    await assertUnavailableFault(
      await live(new Request('https://example.test/cli/channels/stable/manifest.json')),
    );
    expect(events.at(-1)?.reason).toBe('untrusted-signature');
    expect(events.at(-1)?.verdict).toBe('missing');

    // Signed manifest with empty assets refuses install.sh with unavailable 503 (never unpublished)
    const emptyAssetsBody = { ...unsigned, assets: [] };
    const signedEmpty = {
      ...emptyAssetsBody,
      signature: signCliManifest(emptyAssetsBody, signing),
    };
    writeFileSync(manifestPath, JSON.stringify(signedEmpty));
    await assertUnavailableFault(
      await live(new Request('https://example.test/cli/install.sh')),
    );
    expect(events.at(-1)?.reason).toBe('invalid-manifest');

    // Predicate negative controls (generic proxy 503, wrong status, unavailable state, case-insensitive header)
    expect(
      isCliDistributionUnpublishedResponse(
        new Response('No verified CLI build is published', { status: 503 }),
      ),
    ).toBe(false);
    expect(
      isCliDistributionUnpublishedResponse(
        new Response('ok', {
          status: 200,
          headers: { [CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.header]: 'unpublished' },
        }),
      ),
    ).toBe(false);
    expect(
      isCliDistributionUnpublishedResponse({
        status: 503,
        headers: new Headers({ 'X-StitchKit-Cli-Distribution-State': '  UNPUBLISHED ' }),
      }),
    ).toBe(true);
  });

  test('blocks symlink escapes, unlisted assets, bad path segments, and isolates throwing onUnavailable', async () => {
    const root = makeTempDir('stitchkit-cli-sec-');
    const outside = makeTempDir('stitchkit-cli-outside-');
    const { trust, signing } = makeSigningPair();
    await publishSignedChannel(root, 'stable', { version: '1.2.3', signing, trust });

    // Symlinked channel directory pointing outside root
    mkdirSync(join(outside, 'fake-channel'), { recursive: true });
    writeFileSync(
      join(outside, 'fake-channel', 'manifest.json'),
      readFileSync(join(root, 'channels', 'stable', 'manifest.json')),
    );
    symlinkSync(join(outside, 'fake-channel'), join(root, 'channels', 'beta'));

    const events: CliDistributionUnavailableEvent[] = [];
    const handler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        onUnavailable: (event) => {
          events.push(event);
          throw new Error('observer boom');
        },
      }),
    });

    // Symlinked ancestor directory is refused (and throwing observer does not cause 500)
    const escapeRes = await handler(
      new Request('https://example.test/cli/channels/beta/manifest.json'),
    );
    expect(escapeRes.status).toBe(503);
    expect(events.at(-1)?.reason).toBe('unsafe-path');

    // Invalid version or asset segments return 400
    expect(
      (
        await handler(
          new Request(
            'https://example.test/cli/channels/stable/not-semver/manifest.json',
          ),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handler(
          new Request('https://example.test/cli/channels/stable/1.2.3/.hidden'),
        )
      ).status,
    ).toBe(400);

    // Unlisted asset returns 404
    writeFileSync(join(root, 'channels', 'stable', '1.2.3', 'secret.txt'), 'nope');
    const unlistedRes = await handler(
      new Request('https://example.test/cli/channels/stable/1.2.3/secret.txt'),
    );
    expect(unlistedRes.status).toBe(404);
    expect(events.at(-1)?.reason).toBe('unlisted-asset');

    // Symlinked leaf asset is refused by O_NOFOLLOW
    const secretOutside = join(outside, 'secret.bin');
    writeFileSync(secretOutside, 'leaked');
    const assetFile = join(root, 'channels', 'stable', '1.2.3', 'demo-cli-linux-x64.gz');
    rmSync(assetFile);
    symlinkSync(secretOutside, assetFile);
    const symlinkAssetRes = await handler(
      new Request('https://example.test/cli/channels/stable/1.2.3/demo-cli-linux-x64.gz'),
    );
    expect(symlinkAssetRes.status).toBe(404);
    expect(events.at(-1)?.reason).toBe('unsafe-path');
  });

  test('refuses leaf symlink manifest, intra-root channel symlink, wrong-version manifest, malformed/__proto__ JSON, partial suffix asset, and trailing-slash asset URL', async () => {
    const root = makeTempDir('stitchkit-cli-neg-');
    const outside = makeTempDir('stitchkit-cli-neg-out-');
    const { trust, signing } = makeSigningPair();
    await publishSignedChannel(root, 'stable', { version: '1.2.3', signing, trust });

    // Intra-root channel symlink: beta -> stable (inside canonicalRoot, but canonicalParent !== expectedParent)
    symlinkSync(join(root, 'channels', 'stable'), join(root, 'channels', 'beta'));

    const events: CliDistributionUnavailableEvent[] = [];
    const handler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root,
        name: 'demo-cli',
        trust,
        onUnavailable: (event) => events.push(event),
      }),
    });

    // Intra-root symlink refused
    const intraRes = await handler(
      new Request('https://example.test/cli/channels/beta/manifest.json'),
    );
    expect(intraRes.status).toBe(503);
    expect(events.at(-1)?.reason).toBe('unsafe-path');

    // Validly signed 1.2.3 manifest placed under 9.9.9/manifest.json -> identity-mismatch
    const wrongVerDir = join(root, 'channels', 'stable', '9.9.9');
    mkdirSync(wrongVerDir, { recursive: true });
    writeFileSync(
      join(wrongVerDir, 'manifest.json'),
      readFileSync(join(root, 'channels', 'stable', 'manifest.json')),
    );
    const wrongVerRes = await handler(
      new Request('https://example.test/cli/channels/stable/9.9.9/manifest.json'),
    );
    expect(wrongVerRes.status).toBe(404);
    expect(events.at(-1)?.reason).toBe('identity-mismatch');

    // Partial suffix filename on disk (x64.gz) must not match demo-cli-linux-x64.gz
    writeFileSync(join(root, 'channels', 'stable', '1.2.3', 'x64.gz'), 'suffix-decoy');
    const partialRes = await handler(
      new Request('https://example.test/cli/channels/stable/1.2.3/x64.gz'),
    );
    expect(partialRes.status).toBe(404);
    expect(events.at(-1)?.reason).toBe('unlisted-asset');

    // Signed manifest whose asset URL has a trailing slash must not match
    const versionManifestPath = join(
      root,
      'channels',
      'stable',
      '1.2.3',
      'manifest.json',
    );
    const parsedManifest = JSON.parse(readFileSync(versionManifestPath, 'utf8'));
    const { signature: _sig, ...unsignedManifest } = parsedManifest;
    const trailingSlashBody = {
      ...unsignedManifest,
      assets: unsignedManifest.assets.map((entry: { url: string }) => ({
        ...entry,
        url: `${entry.url}/`,
      })),
    };
    writeFileSync(
      versionManifestPath,
      JSON.stringify({
        ...trailingSlashBody,
        signature: signCliManifest(trailingSlashBody, signing),
      }),
    );
    const trailingSlashRes = await handler(
      new Request('https://example.test/cli/channels/stable/1.2.3/demo-cli-linux-x64.gz'),
    );
    expect(trailingSlashRes.status).toBe(404);
    expect(events.at(-1)?.reason).toBe('unlisted-asset');

    // __proto__ JSON (injected into an otherwise valid signed manifest) and invalid UTF-8 bytes -> invalid-manifest
    const channelManifestPath = join(root, 'channels', 'stable', 'manifest.json');
    const backupManifest = readFileSync(channelManifestPath);
    const protoManifest = backupManifest
      .toString('utf8')
      .replace(/^\{/, '{"__proto__":{"polluted":true},');
    writeFileSync(channelManifestPath, protoManifest);
    expect(
      (
        await handler(
          new Request('https://example.test/cli/channels/stable/manifest.json'),
        )
      ).status,
    ).toBe(503);
    expect(events.at(-1)?.reason).toBe('invalid-manifest');

    writeFileSync(channelManifestPath, new Uint8Array([0xff, 0xfe, 0xfd]));
    expect(
      (
        await handler(
          new Request('https://example.test/cli/channels/stable/manifest.json'),
        )
      ).status,
    ).toBe(503);
    expect(events.at(-1)?.reason).toBe('invalid-manifest');

    // Leaf symlink manifest.json -> unsafe-path (O_NOFOLLOW) and unavailable 503
    const outsideManifest = join(outside, 'manifest.json');
    writeFileSync(outsideManifest, backupManifest);
    rmSync(channelManifestPath);
    symlinkSync(outsideManifest, channelManifestPath);
    const leafLinkRes = await handler(
      new Request('https://example.test/cli/channels/stable/manifest.json'),
    );
    expect(leafLinkRes.status).toBe(503);
    expect(isCliDistributionUnpublishedResponse(leafLinkRes)).toBe(false);
    expect(events.at(-1)?.reason).toBe('unsafe-path');

    // Dangling channel symlink and dangling leaf manifest symlink -> unsafe-path (never missing/unpublished)
    rmSync(join(root, 'channels', 'beta'));
    symlinkSync(join(outside, 'no-such-dir'), join(root, 'channels', 'beta'));
    const danglingChannelRes = await handler(
      new Request('https://example.test/cli/channels/beta/manifest.json'),
    );
    expect(danglingChannelRes.status).toBe(503);
    expect(isCliDistributionUnpublishedResponse(danglingChannelRes)).toBe(false);
    expect(events.at(-1)?.reason).toBe('unsafe-path');

    rmSync(channelManifestPath);
    symlinkSync(join(outside, 'no-such-manifest.json'), channelManifestPath);
    const danglingLeafRes = await handler(
      new Request('https://example.test/cli/channels/stable/manifest.json'),
    );
    expect(danglingLeafRes.status).toBe(503);
    expect(isCliDistributionUnpublishedResponse(danglingLeafRes)).toBe(false);
    expect(events.at(-1)?.reason).toBe('unsafe-path');

    // Dangling root symlink and regular-file root -> unsafe-path (never missing/unpublished)
    const danglingRoot = join(outside, 'dangling-root');
    symlinkSync(join(outside, 'no-such-root'), danglingRoot);
    const danglingRootHandler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root: danglingRoot,
        name: 'demo-cli',
        trust,
        onUnavailable: (event) => events.push(event),
      }),
    });
    const danglingRootRes = await danglingRootHandler(
      new Request('https://example.test/cli/channels/stable/manifest.json'),
    );
    expect(danglingRootRes.status).toBe(503);
    expect(isCliDistributionUnpublishedResponse(danglingRootRes)).toBe(false);
    expect(events.at(-1)?.reason).toBe('unsafe-path');

    const fileRoot = join(outside, 'file-root');
    writeFileSync(fileRoot, 'not-a-dir');
    const fileRootHandler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root: fileRoot,
        name: 'demo-cli',
        trust,
        onUnavailable: (event) => events.push(event),
      }),
    });
    const fileRootRes = await fileRootHandler(
      new Request('https://example.test/cli/channels/stable/manifest.json'),
    );
    expect(fileRootRes.status).toBe(503);
    expect(isCliDistributionUnpublishedResponse(fileRootRes)).toBe(false);
    expect(events.at(-1)?.reason).toBe('unsafe-path');

    // Malformed or non-Ed25519 trust key on an empty channel must fail closed as unavailable (never unpublished).
    const emptyRoot = makeTempDir('stitchkit-cli-bad-trust-empty-');
    const ecPem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .publicKey.export({ format: 'pem', type: 'spki' })
      .toString();
    for (const badMaterial of ['not-a-valid-key', ecPem]) {
      const badTrustHandler = createHandler({
        rawRoutes: createCliDistributionRoutes({
          root: emptyRoot,
          name: 'demo-cli',
          trust: { keys: { 'release-2026': badMaterial } },
          onUnavailable: (event) => events.push(event),
        }),
      });
      const res = await badTrustHandler(
        new Request('https://example.test/cli/channels/stable/manifest.json'),
      );
      expect(res.status).toBe(503);
      expect(isCliDistributionUnpublishedResponse(res)).toBe(false);
      expect(res.headers.get(CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.header)).toBe(
        'unavailable',
      );
      expect(events.at(-1)?.reason).toBe('empty-trust-root');
    }

    // Mutating caller's trust.keys after createCliDistributionRoutes construction cannot alter route verification.
    const mutableRoot = makeTempDir('stitchkit-cli-freeze-trust-');
    const mutablePair = makeSigningPair();
    const mutableKeys: Record<string, string> = { ...mutablePair.trust.keys };
    const mutableTrust = { keys: mutableKeys };
    await publishSignedChannel(mutableRoot, 'stable', {
      version: '1.0.0',
      payload: new TextEncoder().encode('frozen-trust-payload'),
      signing: mutablePair.signing,
      trust: mutablePair.trust,
    });
    const frozenHandler = createHandler({
      rawRoutes: createCliDistributionRoutes({
        root: mutableRoot,
        name: 'demo-cli',
        trust: mutableTrust,
      }),
    });
    delete mutableKeys['release-2026'];
    mutableKeys.injected = 'not-a-key';
    const frozenRes = await frozenHandler(
      new Request('https://example.test/cli/channels/stable/manifest.json'),
    );
    expect(frozenRes.status).toBe(200);
  });

  test('handles 0-byte asset and early ReadableStream cancellation cleanly', async () => {
    const root = makeTempDir('stitchkit-cli-stream-');
    const { trust, signing } = makeSigningPair();
    // Truly incompressible random bytes (> 180 KiB gzipped) to guarantee multiple 64 KiB stream chunks
    const rawPayload = new Uint8Array(randomBytes(180 * 1024));
    await publishSignedChannel(root, 'stable', {
      version: '1.0.0',
      payload: rawPayload,
      signing,
      trust,
    });
    const handler = createHandler({
      rawRoutes: createCliDistributionRoutes({ root, name: 'demo-cli', trust }),
    });
    const assetUrl =
      'https://example.test/cli/channels/stable/1.0.0/demo-cli-linux-x64.gz';

    // Full multi-chunk download reassembles exact decompressed payload
    const fullRes = await handler(new Request(assetUrl));
    expect(fullRes.status).toBe(200);
    const contentLength = Number(fullRes.headers.get('content-length'));
    expect(contentLength).toBeGreaterThan(64 * 1024);
    const fullGz = new Uint8Array(await fullRes.arrayBuffer());
    expect(fullGz.byteLength).toBe(contentLength);
    expect(new Uint8Array(gunzipSync(fullGz))).toEqual(rawPayload);

    // Early cancellation after first chunk (< total size) closes descriptor cleanly without error
    const bigRes = await handler(new Request(assetUrl));
    expect(bigRes.status).toBe(200);
    const reader = bigRes.body?.getReader();
    expect(reader).toBeDefined();
    if (reader) {
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(firstChunk.value?.byteLength ?? 0).toBeGreaterThan(0);
      expect(firstChunk.value?.byteLength ?? contentLength).toBeLessThan(contentLength);
      await reader.cancel('client aborted');
    }

    // Mid-stream truncation triggers stream error instead of silently returning short bytes
    const assetPath = join(root, 'channels', 'stable', '1.0.0', 'demo-cli-linux-x64.gz');
    const truncRes = await handler(new Request(assetUrl));
    expect(truncRes.status).toBe(200);
    truncateSync(assetPath, 10);
    await expect(truncRes.arrayBuffer()).rejects.toThrow(/truncated while streaming/);

    // 0-byte file on disk returns 200 with Content-Length: 0 and closes fd immediately
    writeFileSync(assetPath, new Uint8Array(0));
    const emptyRes = await handler(new Request(assetUrl));
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get('content-length')).toBe('0');
    expect((await emptyRes.arrayBuffer()).byteLength).toBe(0);
  });

  test('validates all createCliDistributionRoutes options eagerly', () => {
    const { trust } = makeSigningPair();

    expect(() =>
      createCliDistributionRoutes({ root: 'relative/root', name: 'demo', trust }),
    ).toThrow(TypeError);
    expect(() =>
      createCliDistributionRoutes({ root: undefined, name: '../bad', trust }),
    ).toThrow(TypeError);
    expect(() =>
      createCliDistributionRoutes({ root: undefined, name: 'demo', trust, channels: [] }),
    ).toThrow(TypeError);
    expect(() =>
      createCliDistributionRoutes({
        root: undefined,
        name: 'demo',
        trust,
        channels: ['stable', 'stable'],
      }),
    ).toThrow(TypeError);
    expect(() =>
      createCliDistributionRoutes({
        root: undefined,
        name: 'demo',
        trust,
        channels: ['stable'],
        installerChannel: 'beta',
      }),
    ).toThrow(TypeError);
    for (const badBase of ['cli', '/cli//sub', '/cli/:id', '/cli/../x', '/cli?a=1']) {
      expect(() =>
        createCliDistributionRoutes({
          root: undefined,
          name: 'demo',
          trust,
          basePath: badBase,
        }),
      ).toThrow(TypeError);
    }
    expect(() =>
      createCliDistributionRoutes({
        root: undefined,
        name: 'demo',
        trust,
        binaryName: 'bad/name',
      }),
    ).toThrow(TypeError);
    for (const badDir of [
      '',
      'relative/bin',
      '$HOME/.local/bin"; id #',
      '$HOME/$(id)',
      '$HOME/foo}bar',
      '$HOME/../etc',
      '/tmp/a\nb',
    ]) {
      expect(() =>
        createCliDistributionRoutes({
          root: undefined,
          name: 'demo',
          trust,
          installDir: badDir,
        }),
      ).toThrow(TypeError);
    }
    expect(() =>
      createCliDistributionRoutes({
        root: undefined,
        name: 'demo',
        trust,
        maxManifestBytes: 0,
      }),
    ).toThrow();
    expect(() =>
      createCliDistributionRoutes({
        root: undefined,
        name: 'demo',
        trust,
        serviceName: '   ',
      }),
    ).toThrow(TypeError);
    expect(() =>
      createCliDistributionRoutes({
        root: undefined,
        name: 'demo',
        trust,
        channels: ['../bad'],
      }),
    ).toThrow(TypeError);
    const protoTrust: Record<string, string> = JSON.parse(
      `{"__proto__":${JSON.stringify(trust.keys.release ?? '')}}`,
    );
    for (const badInput of [
      { root: undefined, name: 'demo', trust: null },
      { root: undefined, name: 'demo', trust: {} },
      { root: undefined, name: 'demo', trust: { keys: { k: 123 } } },
      { root: undefined, name: 'demo', trust: { keys: protoTrust } },
      { root: undefined, name: 'demo', trust: { keys: { constructor: 'k' } } },
      { root: undefined, name: 'demo', trust: { keys: { prototype: 'k' } } },
      { root: undefined, name: 'demo', trust, onUnavailable: 'not-a-fn' },
      { root: undefined, name: 'demo', trust, deltas: 'yes' },
      { root: undefined, name: 'demo', trust, deltas: { cacheDir: 'relative/cache' } },
      {
        root: '/tmp/cli-dist',
        name: 'demo',
        trust,
        deltas: { cacheDir: '/tmp/cli-dist/channels' },
      },
      {
        root: '/tmp/cli-dist',
        name: 'demo',
        trust,
        deltas: { cacheDir: '/tmp/cli-dist/channels/stable' },
      },
      { root: undefined, name: 'demo', trust, deltas: { maxRatio: '0.5' } },
      { root: undefined, name: 'demo', trust, deltas: { maxConcurrent: 0 } },
      { root: undefined, name: 'demo', trust, deltas: { maxConcurrent: 1.5 } },
      { root: undefined, name: 'demo', trust, deltas: { encodeTimeoutMs: '60000' } },
      { root: undefined, name: 'demo', trust, deltas: { zstdPath: '   ' } },
      { root: undefined, name: 'demo', trust, deltas: { zstdPath: 'zstd\n--bad' } },
      { root: undefined, name: 'demo', trust, deltas: { maxCachedDeltas: 0 } },
    ]) {
      expect(() =>
        Reflect.apply(createCliDistributionRoutes, undefined, [badInput]),
      ).toThrow(TypeError);
    }
    for (const badRange of [
      { root: undefined, name: 'demo', trust, deltas: { maxRatio: 0 } },
      { root: undefined, name: 'demo', trust, deltas: { maxRatio: 1.1 } },
      { root: undefined, name: 'demo', trust, deltas: { maxRatio: Number.NaN } },
      { root: undefined, name: 'demo', trust, deltas: { encodeTimeoutMs: 0 } },
      { root: undefined, name: 'demo', trust, deltas: { encodeTimeoutMs: 2 ** 31 } },
    ]) {
      expect(() => createCliDistributionRoutes(badRange)).toThrow(RangeError);
    }
  });
});
