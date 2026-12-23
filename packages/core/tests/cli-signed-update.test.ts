/*
 * Who built the binary, and the way back if it is wrong.
 *
 * The asset digest proves the bytes that arrived are the bytes the manifest
 * named. It cannot prove who named them: the manifest and the assets come from
 * one origin, so whoever replaces one replaces the other. Authorship needs a key
 * the build carries.
 *
 * And the schema stripped what it did not know, so a signature published in the
 * same document never reached the caller at all — a signed install had to fetch
 * the manifest a second time and parse it twice to see its own proof.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  assertCliPublishable,
  type CliBuildManifest,
  CliBuildManifestSchema,
  currentCliBuildTarget,
} from '../src/tools/cli/manifest';
import {
  type CliTrustRoot,
  CliTrustRootSchema,
  signCliManifest,
  verifyCliManifest,
} from '../src/tools/cli/signature';
import {
  applyCliUpdate,
  checkCliUpdate,
  rollbackCliUpdate,
} from '../src/tools/cli/update';

const BINARY = Buffer.from('#!/bin/sh\necho new\n');
const DIGEST = createHash('sha256').update(BINARY).digest('hex');
const GZIPPED = gzipSync(BINARY);
const OLD_BINARY = Buffer.from('#!/bin/sh\necho old\n');
const OLD_DIGEST = createHash('sha256').update(OLD_BINARY).digest('hex');

const servers: Array<{ stop: () => void }> = [];
const directories: string[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'stitchkit-signed-'));
  directories.push(directory);
  return directory;
}

const keys = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');

/** PEM text, which is how a publisher's key actually arrives — file or secret. */
function privatePem(key: typeof keys.privateKey): string {
  return key.export({ format: 'pem', type: 'pkcs8' }).toString();
}

function publicKeyBase64(key: typeof keys.publicKey): string {
  return key.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
}

const trust: CliTrustRoot = { keys: { 'release-2026': publicKeyBase64(keys.publicKey) } };
const wrongTrust: CliTrustRoot = {
  keys: { 'release-2026': publicKeyBase64(other.publicKey) },
};

function manifestFor(
  assetUrl: string,
  overrides: Partial<CliBuildManifest> = {},
): CliBuildManifest {
  return {
    name: 'app',
    version: '1.2.0',
    commit: 'a'.repeat(40),
    builtAt: '2026-09-16T00:00:00.000Z',
    assets: [
      {
        ...currentCliBuildTarget(),
        url: assetUrl,
        compression: 'gzip',
        size: BINARY.length,
        sha256: DIGEST,
      },
    ],
    ...overrides,
  };
}

/** Serves the manifest and the asset, and counts what was actually fetched. */
function startDistribution(shape: (assetUrl: string) => CliBuildManifest) {
  const fetched: string[] = [];
  // The port is read back after `serve` returns, so the handler closes over a
  // number rather than over the server it belongs to — a self-reference the
  // checker cannot type.
  let port = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request): Response => {
      const { pathname } = new URL(request.url);
      fetched.push(pathname);
      if (pathname === '/asset.gz') return new Response(GZIPPED);
      return Response.json(shape(`http://127.0.0.1:${port}/asset.gz`));
    },
  });
  port = server.port ?? 0;
  servers.push(server);
  return {
    manifestUrl: `http://127.0.0.1:${port}/manifest.json`,
    assetUrl: `http://127.0.0.1:${port}/asset.gz`,
    fetched,
  };
}

describe('a signature survives the schema and decides before the download', () => {
  test('the signature reaches the caller instead of being stripped', async () => {
    const { manifestUrl } = startDistribution((url) => {
      const manifest = manifestFor(url);
      return {
        ...manifest,
        signature: signCliManifest(manifest, {
          keyId: 'release-2026',
          privateKey: privatePem(keys.privateKey),
        }),
      };
    });
    const check = await checkCliUpdate({
      manifestUrl,
      currentVersion: '1.0.0',
      trust,
      allowPrivateHosts: true,
    });
    // Before this, `checkCliUpdate` handed back a parsed manifest with no
    // `signature` at all, so a signed install could not use it and fetched the
    // document a second time to parse it loosely.
    expect(check.status).toBe('outdated');
    if (check.status !== 'outdated') throw new Error('unreachable');
    expect(check.manifest.signature?.keyId).toBe('release-2026');
    expect(check.signature).toBe('valid');
  });

  test('a build with no pinned key keeps updating, and says nothing was checked', async () => {
    const { manifestUrl } = startDistribution((url) => manifestFor(url));
    const check = await checkCliUpdate({
      manifestUrl,
      currentVersion: '1.0.0',
      allowPrivateHosts: true,
    });
    expect(check.status).toBe('outdated');
    // `unenforced`, not silence. A check that never ran must not read as a
    // check that passed.
    expect(check.status === 'outdated' && check.signature).toBe('unenforced');
  });

  test('an unsigned manifest under a pinned key does not become an update', async () => {
    const { manifestUrl } = startDistribution((url) => manifestFor(url));
    const check = await checkCliUpdate({
      manifestUrl,
      currentVersion: '1.0.0',
      trust,
      allowPrivateHosts: true,
    });
    expect(check.status).toBe('unknown');
    expect(check.status === 'unknown' && check.reason).toContain('missing');
  });

  test('a signature from another key is refused by name', async () => {
    const { manifestUrl } = startDistribution((url) => {
      const manifest = manifestFor(url);
      return {
        ...manifest,
        signature: signCliManifest(manifest, {
          keyId: 'release-2026',
          privateKey: privatePem(other.privateKey),
        }),
      };
    });
    const check = await checkCliUpdate({
      manifestUrl,
      currentVersion: '1.0.0',
      trust,
      allowPrivateHosts: true,
    });
    expect(check.status === 'unknown' && check.reason).toContain('invalid');
  });

  test('a signature whose key id nobody pinned is distinguished from a bad one', async () => {
    const { manifestUrl } = startDistribution((url) => {
      const manifest = manifestFor(url);
      return {
        ...manifest,
        signature: signCliManifest(manifest, {
          keyId: 'unknown-2020',
          privateKey: privatePem(keys.privateKey),
        }),
      };
    });
    const check = await checkCliUpdate({
      manifestUrl,
      currentVersion: '1.0.0',
      trust,
      allowPrivateHosts: true,
    });
    expect(check.status === 'unknown' && check.reason).toContain('unknown-key');
  });

  test('changing an asset digest invalidates the signature — the chain closes on the file', async () => {
    const manifest = manifestFor('https://example.invalid/a');
    const signature = signCliManifest(manifest, {
      keyId: 'release-2026',
      privateKey: privatePem(keys.privateKey),
    });
    const tampered: CliBuildManifest = {
      ...manifest,
      assets: [
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        {
          ...manifest.assets[0],
          sha256: 'f'.repeat(64),
        },
      ],
    };
    expect(verifyCliManifest(manifest, signature, trust)).toBe('valid');
    expect(verifyCliManifest(tampered, signature, trust)).toBe('invalid');
  });

  test('flipping `compression` invalidates the signature', async () => {
    // It decides how the transferred bytes are expanded, and expansion happens
    // before any digest can disagree. Unsigned, one byte of the document turns
    // a small download into a large allocation with the proof still valid.
    const manifest = manifestFor('https://example.invalid/a');
    const signature = signCliManifest(manifest, {
      keyId: 'release-2026',
      privateKey: privatePem(keys.privateKey),
    });
    const first = manifest.assets[0];
    if (!first) throw new Error('expected an asset');
    const flipped: CliBuildManifest = {
      ...manifest,
      assets: [{ ...first, compression: 'none' }],
    };
    expect(verifyCliManifest(flipped, signature, trust)).toBe('invalid');
  });

  test('an archive that expands past its declared size is refused', async () => {
    // The declared size is signed, so this ceiling is the publisher's own
    // number rather than a guess — and it is checked while expanding, not after.
    const big = Buffer.alloc(2 * 1024 * 1024, 0x41);
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(gzipSync(big)),
    });
    servers.push(server);
    await expect(
      applyCliUpdate({
        asset: {
          ...currentCliBuildTarget(),
          url: `http://127.0.0.1:${server.port}/asset.gz`,
          compression: 'gzip',
          size: 64,
          sha256: createHash('sha256').update(big).digest('hex'),
        },
        targetPath: join(scratch(), 'app'),
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow();
  });

  test('moving an asset to a new URL does not invalidate it', async () => {
    // Where a file is served from is the publisher's business; what it contains
    // is what was proven.
    const manifest = manifestFor('https://example.invalid/a');
    const signature = signCliManifest(manifest, {
      keyId: 'release-2026',
      privateKey: privatePem(keys.privateKey),
    });
    const moved: CliBuildManifest = {
      ...manifest,
      assets: [
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        {
          ...manifest.assets[0],
          url: 'https://cdn.invalid/b',
        },
      ],
    };
    expect(verifyCliManifest(moved, signature, trust)).toBe('valid');
  });

  test('a wrong key refuses BEFORE anything is downloaded', async () => {
    const { manifestUrl, assetUrl, fetched } = startDistribution((url) => {
      const manifest = manifestFor(url);
      return {
        ...manifest,
        signature: signCliManifest(manifest, {
          keyId: 'release-2026',
          privateKey: privatePem(keys.privateKey),
        }),
      };
    });
    const check = await checkCliUpdate({
      manifestUrl,
      currentVersion: '1.0.0',
      allowPrivateHosts: true,
    });
    if (check.status !== 'outdated' || !check.asset) throw new Error('expected an asset');
    fetched.length = 0;
    await expect(
      applyCliUpdate({
        asset: check.asset,
        manifest: check.manifest,
        trust: wrongTrust,
        targetPath: join(scratch(), 'app'),
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow('manifest signature invalid');
    // The point of "before": nothing reached the machine to be cleaned up.
    expect(fetched).toEqual([]);
    expect(assetUrl).toContain('/asset.gz');
  });

  test('an asset the signed manifest does not name is refused', async () => {
    const { manifestUrl, fetched } = startDistribution((url) => {
      const manifest = manifestFor(url);
      return {
        ...manifest,
        signature: signCliManifest(manifest, {
          keyId: 'release-2026',
          privateKey: privatePem(keys.privateKey),
        }),
      };
    });
    const check = await checkCliUpdate({
      manifestUrl,
      currentVersion: '1.0.0',
      trust,
      allowPrivateHosts: true,
    });
    if (check.status !== 'outdated' || !check.asset) throw new Error('expected an asset');
    fetched.length = 0;
    await expect(
      applyCliUpdate({
        asset: { ...check.asset, sha256: 'b'.repeat(64) },
        manifest: check.manifest,
        trust,
        targetPath: join(scratch(), 'app'),
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow('not one the signed manifest names');
    expect(fetched).toEqual([]);
  });

  test('a trust root with no manifest is a configuration error, not a silent pass', async () => {
    await expect(
      applyCliUpdate({
        asset: {
          ...currentCliBuildTarget(),
          url: 'https://example.invalid/a',
          compression: 'none',
          size: 1,
          sha256: 'a'.repeat(64),
        },
        trust,
        targetPath: join(scratch(), 'app'),
      }),
    ).rejects.toThrow('needs the manifest');
  });

  test('applyCliUpdate refuses empty or invalid trust roots and tampered signed asset fields before downloading', async () => {
    const { manifestUrl, fetched } = startDistribution((url) => {
      const manifest = manifestFor(url);
      return {
        ...manifest,
        signature: signCliManifest(manifest, {
          keyId: 'release-2026',
          privateKey: privatePem(keys.privateKey),
        }),
      };
    });
    const check = await checkCliUpdate({
      manifestUrl,
      currentVersion: '1.0.0',
      trust,
      allowPrivateHosts: true,
    });
    if (check.status !== 'outdated' || !check.asset) throw new Error('expected an asset');
    fetched.length = 0;

    // Empty trust.keys preserves documented ADR 0193 unenforced update behaviour (parity with checkCliUpdate),
    // while malformed/non-Ed25519 keys or prototype-polluting key ids fail closed before any download.
    const unenforcedTarget = join(scratch(), 'app-unenforced');
    const unenforcedApplied = await applyCliUpdate({
      asset: check.asset,
      manifest: check.manifest,
      trust: { keys: {} },
      targetPath: unenforcedTarget,
      allowPrivateHosts: true,
    });
    expect(unenforcedApplied.path).toBe(unenforcedTarget);
    fetched.length = 0;

    const protoOnlyTrust: Record<string, string> = JSON.parse(
      `{"__proto__":${JSON.stringify(publicKeyBase64(keys.publicKey))}}`,
    );
    await expect(
      applyCliUpdate({
        asset: check.asset,
        manifest: check.manifest,
        trust: { keys: protoOnlyTrust },
        targetPath: join(scratch(), 'app'),
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow('trust root must contain valid Ed25519 keys');

    await expect(
      applyCliUpdate({
        asset: check.asset,
        manifest: check.manifest,
        trust: { keys: { 'release-2026': 'not-a-valid-key' } },
        targetPath: join(scratch(), 'app'),
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow('trust root must contain valid Ed25519 keys');

    // Tampered size, compression, platform, or arch with a matching sha256 must be refused before any download.
    await expect(
      applyCliUpdate({
        asset: { ...check.asset, size: check.asset.size + 1024 },
        manifest: check.manifest,
        trust,
        targetPath: join(scratch(), 'app'),
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow('not one the signed manifest names');

    await expect(
      applyCliUpdate({
        asset: { ...check.asset, compression: 'none' },
        manifest: check.manifest,
        trust,
        targetPath: join(scratch(), 'app'),
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow('not one the signed manifest names');

    await expect(
      applyCliUpdate({
        asset: {
          ...check.asset,
          platform: check.asset.platform === 'linux' ? 'darwin' : 'linux',
        },
        manifest: check.manifest,
        trust,
        targetPath: join(scratch(), 'app'),
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow('not one the signed manifest names');

    await expect(
      applyCliUpdate({
        asset: { ...check.asset, arch: 'arm64' === check.asset.arch ? 'x64' : 'arm64' },
        manifest: check.manifest,
        trust,
        targetPath: join(scratch(), 'app'),
        allowPrivateHosts: true,
      }),
    ).rejects.toThrow('not one the signed manifest names');

    expect(fetched).toEqual([]);
  });

  test('CliTrustRootSchema validates Ed25519 keys strictly and rejects empty, padded, prototype, RSA/EC, private PEM, surrounding junk, and non-canonical inputs', () => {
    const pem = keys.publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const privPem = privatePem(keys.privateKey);
    const rawB64 = publicKeyBase64(keys.publicKey);
    const unpaddedRawB64 = rawB64.replace(/=+$/, '');

    // Preserves PEM verbatim (including trailing newline) and accepts both padded and unpadded 32-byte raw base64.
    const parsedPem = CliTrustRootSchema.parse({ keys: { 'release-2026': pem } });
    expect(parsedPem.keys['release-2026']).toBe(pem);
    expect(CliTrustRootSchema.safeParse({ keys: { raw: rawB64 } }).success).toBe(true);
    expect(
      CliTrustRootSchema.safeParse({ keys: { unpadded: unpaddedRawB64 } }).success,
    ).toBe(true);

    // Non-Ed25519 SPKI PEM (EC P-256 and RSA) are refused by both schema and verifyCliManifest (without throwing).
    const ecPem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .publicKey.export({ format: 'pem', type: 'spki' })
      .toString();
    const rsaPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .publicKey.export({ format: 'pem', type: 'spki' })
      .toString();
    expect(CliTrustRootSchema.safeParse({ keys: { ec: ecPem } }).success).toBe(false);
    expect(CliTrustRootSchema.safeParse({ keys: { rsa: rsaPem } }).success).toBe(false);

    // Non-canonical trailing bits in 43rd base64 char of 32-byte key (0x00*32 -> 43 'A's + '='; changing last 'A' to 'B' sets unused low bit).
    const nonCanonical = `${'A'.repeat(42)}B=`;
    expect(CliTrustRootSchema.safeParse({ keys: { nc: nonCanonical } }).success).toBe(
      false,
    );

    // Reject empty map, extra fields, blank/padded/unsafe key ids (including mixed __proto__ + valid key),
    // private-key PEM smuggling, junk around PEM, and malformed keys.
    const protoKeys: Record<string, string> = JSON.parse(
      `{"__proto__":${JSON.stringify(pem)}}`,
    );
    const mixedProtoKeys: Record<string, string> = JSON.parse(
      `{"__proto__":"invalid","k1":${JSON.stringify(pem)}}`,
    );
    for (const bad of [
      { keys: {} },
      { keys: { k1: pem }, extra: true },
      { keys: { '': pem } },
      { keys: { '   ': pem } },
      { keys: { ' k1 ': pem } },
      { keys: protoKeys },
      { keys: mixedProtoKeys },
      { keys: { constructor: pem } },
      { keys: { prototype: pem } },
      { keys: { k1: '' } },
      { keys: { k1: '   ' } },
      { keys: { k1: 'not-a-valid-key' } },
      { keys: { k1: `${rawB64}!!!!` } },
      { keys: { k1: privPem } },
      { keys: { k1: `BEGIN PUBLIC KEY\n${privPem}` } },
      { keys: { k1: `junk\n${pem}\njunk` } },
    ]) {
      expect(CliTrustRootSchema.safeParse(bad).success).toBe(false);
    }

    // verifyCliManifest still never throws on malformed or non-Ed25519 key material.
    const manifest = manifestFor('https://example.invalid/a');
    const signature = signCliManifest(manifest, {
      keyId: 'k1',
      privateKey: privPem,
    });
    expect(verifyCliManifest(manifest, signature, { keys: { k1: ecPem } })).toBe(
      'invalid',
    );
    expect(verifyCliManifest(manifest, signature, { keys: { k1: rsaPem } })).toBe(
      'invalid',
    );
    expect(verifyCliManifest(manifest, signature, { keys: { k1: nonCanonical } })).toBe(
      'invalid',
    );
  });
});

describe('the build being replaced is kept, and can be put back', () => {
  async function install(directory: string, backupPath?: string) {
    const { manifestUrl } = startDistribution((url) => manifestFor(url));
    const check = await checkCliUpdate({
      manifestUrl,
      currentVersion: '1.0.0',
      allowPrivateHosts: true,
    });
    if (check.status !== 'outdated' || !check.asset) throw new Error('expected an asset');
    return applyCliUpdate({
      asset: check.asset,
      targetPath: join(directory, 'app'),
      allowPrivateHosts: true,
      ...(backupPath !== undefined && { backupPath }),
    });
  }

  test('the previous bytes are kept, runnable, and their digest is reported', async () => {
    const directory = scratch();
    const target = join(directory, 'app');
    writeFileSync(target, OLD_BINARY, { mode: 0o700 });
    // `0o700` rather than the `0o755` the update writes: with `0o755` the
    // assertion passes whether the mode is carried over or hard-coded, which
    // is how the first version of this test stayed green against a mutation
    // that ignored the target's mode entirely.
    chmodSync(target, 0o700);

    const applied = await install(directory, join(directory, 'app.previous'));
    expect(readFileSync(target)).toEqual(BINARY);
    expect(applied.backupSha256).toBe(OLD_DIGEST);
    expect(readFileSync(join(directory, 'app.previous'))).toEqual(OLD_BINARY);
    // A backup that cannot be executed is not a way back — and it is the
    // TARGET's mode, not a convenient default.
    expect(statSync(join(directory, 'app.previous')).mode & 0o777).toBe(0o700);
  });

  test('a first install has nothing to keep, and that is not a failure', async () => {
    const directory = scratch();
    const applied = await install(directory, join(directory, 'app.previous'));
    expect(applied.backupPath).toBeUndefined();
    expect(existsSync(join(directory, 'app.previous'))).toBe(false);
  });

  test('rollback restores the kept build', async () => {
    const directory = scratch();
    const target = join(directory, 'app');
    writeFileSync(target, OLD_BINARY, { mode: 0o755 });
    const applied = await install(directory, join(directory, 'app.previous'));
    expect(readFileSync(target)).toEqual(BINARY);

    rollbackCliUpdate({
      targetPath: target,
      backupPath: join(directory, 'app.previous'),
      expectedSha256: applied.backupSha256 ?? '',
    });
    expect(readFileSync(target)).toEqual(OLD_BINARY);
    expect(statSync(target).mode & 0o111).not.toBe(0);
  });

  test('a backup whose digest moved is refused rather than installed', async () => {
    const directory = scratch();
    const target = join(directory, 'app');
    writeFileSync(target, OLD_BINARY, { mode: 0o755 });
    const applied = await install(directory, join(directory, 'app.previous'));
    writeFileSync(join(directory, 'app.previous'), Buffer.from('tampered'), {
      mode: 0o755,
    });

    expect(() =>
      rollbackCliUpdate({
        targetPath: target,
        backupPath: join(directory, 'app.previous'),
        expectedSha256: applied.backupSha256 ?? '',
      }),
    ).toThrow('does not match the expected');
    // The tool on the PATH is untouched by a refused rollback.
    expect(readFileSync(target)).toEqual(BINARY);
  });

  test('rolling back to a backup that is not there says so', () => {
    const directory = scratch();
    expect(() =>
      rollbackCliUpdate({
        targetPath: join(directory, 'app'),
        backupPath: join(directory, 'missing'),
        expectedSha256: 'a'.repeat(64),
      }),
    ).toThrow('no backup at');
  });
});

describe('the new build is run before it replaces anything', () => {
  async function installVerified(
    directory: string,
    extra: Pick<Parameters<typeof applyCliUpdate>[0], 'verify' | 'verifyTimeoutMs'>,
  ) {
    const { manifestUrl } = startDistribution((url) => manifestFor(url));
    const check = await checkCliUpdate({
      manifestUrl,
      currentVersion: '1.0.0',
      allowPrivateHosts: true,
    });
    if (check.status !== 'outdated' || !check.asset) throw new Error('expected an asset');
    return applyCliUpdate({
      asset: check.asset,
      targetPath: join(directory, 'app.js'),
      backupPath: join(directory, 'app.previous'),
      allowPrivateHosts: true,
      ...extra,
    });
  }

  function seeded(): { directory: string; target: string } {
    const directory = scratch();
    const target = join(directory, 'app.js');
    writeFileSync(target, OLD_BINARY, { mode: 0o755 });
    return { directory, target };
  }

  test('a candidate that fails leaves the target, makes no backup, and is removed', async () => {
    const { directory, target } = seeded();
    let seen: { path: string; bytes: Buffer; mode: number } | undefined;
    await expect(
      installVerified(directory, {
        verify: (candidate) => {
          seen = {
            path: candidate,
            bytes: readFileSync(candidate),
            mode: statSync(candidate).mode & 0o777,
          };
          throw new Error('printed 1.1.0, expected 1.2.0');
        },
      }),
    ).rejects.toThrow('failed verification — printed 1.1.0, expected 1.2.0');
    // What was run is the digest-checked build, executable, beside the target
    // and with its extension, since a runtime picks its loader by it.
    expect(seen?.bytes).toEqual(BINARY);
    expect(seen?.mode).toBe(0o755);
    expect(seen?.path.endsWith('.js')).toBe(true);
    expect(seen?.path.startsWith(`${directory}/`)).toBe(true);
    expect(readFileSync(target)).toEqual(OLD_BINARY);
    expect(existsSync(join(directory, 'app.previous'))).toBe(false);
    expect(readdirSync(directory)).toEqual(['app.js']);
  });

  test('a candidate that passes is installed with its backup', async () => {
    const { directory, target } = seeded();
    let verified = 0;
    const applied = await installVerified(directory, {
      verify: async () => {
        verified += 1;
      },
    });
    expect(verified).toBe(1);
    expect(readFileSync(target)).toEqual(BINARY);
    expect(applied.backupSha256).toBe(OLD_DIGEST);
    expect(readdirSync(directory).sort()).toEqual(['app.js', 'app.previous']);
  });

  test('a candidate that hangs is refused at the deadline, and told so', async () => {
    const { directory, target } = seeded();
    let aborted = false;
    const started = performance.now();
    await expect(
      installVerified(directory, {
        verifyTimeoutMs: 50,
        verify: (_candidate, signal) =>
          new Promise<void>(() => {
            signal.addEventListener('abort', () => {
              aborted = true;
            });
          }),
      }),
    ).rejects.toThrow('did not finish within 50 ms');
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(aborted).toBe(true);
    expect(readFileSync(target)).toEqual(OLD_BINARY);
    expect(readdirSync(directory)).toEqual(['app.js']);
  });
});

describe('a version is a promise across every channel it was published to', () => {
  const at = (version: string, commit: string): CliBuildManifest => ({
    name: 'app',
    version,
    commit,
    builtAt: '2026-09-16T00:00:00.000Z',
    assets: [],
  });

  test('one manifest still works exactly as before', () => {
    expect(() => assertCliPublishable(at('1.2.3', 'a'), at('1.2.3', 'b'))).toThrow(
      'already published from commit a',
    );
    expect(() => assertCliPublishable(at('1.2.3', 'a'), at('1.2.4', 'b'))).not.toThrow();
  });

  test('a republish is caught when the earlier one went to another channel', () => {
    // The trap the single argument set: a publisher with two tracks calls this
    // with the manifest of the track being published, and the beta that already
    // carries 1.2.3 from a different commit is invisible. Everyone who installed
    // that beta is told they are current, forever.
    const beta = at('1.2.3', 'a'.repeat(40));
    const stable = at('1.1.0', 'c'.repeat(40));
    expect(() =>
      assertCliPublishable([stable, beta], at('1.2.3', 'b'.repeat(40))),
    ).toThrow('already published from commit');
  });

  test('the same commit republished to a second channel is allowed', () => {
    const beta = at('1.2.3', 'a'.repeat(40));
    expect(() => assertCliPublishable([beta], at('1.2.3', 'a'.repeat(40)))).not.toThrow();
  });

  test('an empty history publishes anything', () => {
    expect(() => assertCliPublishable([], at('1.0.0', 'a'))).not.toThrow();
    expect(() => assertCliPublishable(undefined, at('1.0.0', 'a'))).not.toThrow();
  });
});

describe('the schema keeps what it is given', () => {
  test('a manifest without a signature still parses', () => {
    const parsed = CliBuildManifestSchema.safeParse(manifestFor('https://x/a'));
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.signature).toBeUndefined();
  });

  test('a malformed signature is a malformed manifest, not a stripped field', () => {
    const parsed = CliBuildManifestSchema.safeParse({
      ...manifestFor('https://x/a'),
      signature: { algorithm: 'rsa', keyId: 'k', signature: 'x' },
    });
    expect(parsed.success).toBe(false);
  });
});
