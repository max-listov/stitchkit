import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { fetchPublishedNativeAssets } from '../scripts/fetch-contained-files-native';
import {
  assertPrepackNativeAssetsReady,
  generateNativeAssets,
  NATIVE_SOURCE_STAMP_RELATIVE,
} from '../scripts/native-assets-lib';
import {
  NativeAssetManifestSchema,
  nativeAssetDigest,
} from '../src/files/native-packaging-layout';

const GENERATE_SCRIPT = resolve(import.meta.dir, '../scripts/generate-native-assets.ts');
const ARM64_BYTES = new TextEncoder().encode('synthetic darwin arm64 addon v1');
const X64_BYTES = new TextEncoder().encode('synthetic darwin x64 addon v1 bytes');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCommand(
  cmd: readonly string[],
  cwd: string,
): { exitCode: number; output: string } {
  const child = Bun.spawnSync([...cmd], { cwd, stdout: 'pipe', stderr: 'pipe' });
  const output = `${child.stdout.toString()}${child.stderr.toString()}`;
  return { exitCode: child.exitCode, output };
}

function createFixtureRepo(): { repoRoot: string; packageRoot: string } {
  const repoRoot = makeTempDir('stitchkit-native-prepack-repo-');
  const packageRoot = join(repoRoot, 'packages/core');
  mkdirSync(join(packageRoot, 'native-src'), { recursive: true });
  mkdirSync(join(packageRoot, 'scripts'), { recursive: true });
  writeFileSync(
    join(packageRoot, 'native-layout.json'),
    `${JSON.stringify(
      {
        loader: 'darwin-native.cjs',
        assets: {
          arm64: 'native/darwin-arm64.node',
          x64: 'native/darwin-x64.node',
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(packageRoot, 'native-src/contained_files_darwin.c'),
    'int contained_files_stub(void) { return 0; }\n',
  );
  writeFileSync(
    join(packageRoot, 'native-src/service_host_darwin.h'),
    '#define SERVICE_HOST_STUB 1\n',
  );
  writeFileSync(
    join(packageRoot, 'scripts/build-contained-files-native.mjs'),
    '// synthetic build script\n',
  );

  for (const args of [
    ['git', 'init', '--quiet'],
    ['git', 'config', 'user.email', 'test@example.com'],
    ['git', 'config', 'user.name', 'Test'],
    ['git', 'add', '.'],
    ['git', 'commit', '--quiet', '-m', 'initial native sources'],
    ['git', 'tag', 'v0.143.1'],
  ]) {
    const res = runCommand(args, repoRoot);
    if (res.exitCode !== 0) {
      throw new Error(`fixture git setup failed (${args.join(' ')}): ${res.output}`);
    }
  }
  return { repoRoot, packageRoot };
}

function createPublishedTarball(options: {
  arm64?: Uint8Array;
  x64?: Uint8Array;
  tamperArm64File?: boolean;
}): { tarballPath: string; tarballBytes: Uint8Array<ArrayBuffer>; integrity: string } {
  const stage = makeTempDir('stitchkit-native-tarball-');
  const pkg = join(stage, 'package');
  mkdirSync(join(pkg, 'native'), { recursive: true });

  const assets: Record<string, { path: string; size: number; sha256: string }> = {};
  if (options.arm64) {
    assets.arm64 = {
      path: 'native/darwin-arm64.node',
      ...nativeAssetDigest(options.arm64),
    };
    const written = options.tamperArm64File
      ? new Uint8Array([
          ...options.arm64.slice(0, -1),
          (options.arm64.at(-1) ?? 0) ^ 0xff,
        ])
      : options.arm64;
    writeFileSync(join(pkg, 'native/darwin-arm64.node'), written);
  }
  if (options.x64) {
    assets.x64 = { path: 'native/darwin-x64.node', ...nativeAssetDigest(options.x64) };
    writeFileSync(join(pkg, 'native/darwin-x64.node'), options.x64);
  }

  writeFileSync(
    join(pkg, 'native-assets.json'),
    `${JSON.stringify({ formatVersion: 2, loader: 'darwin-native.cjs', assets }, null, 2)}\n`,
  );

  const tarballPath = join(stage, 'stitchkit-0.143.1.tgz');
  const tarResult = runCommand(
    ['tar', '-czf', tarballPath, '-C', stage, 'package'],
    stage,
  );
  if (tarResult.exitCode !== 0) {
    throw new Error(`tar creation failed: ${tarResult.output}`);
  }
  const tarballBytes = Uint8Array.from(readFileSync(tarballPath));
  const integrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`;
  return { tarballPath, tarballBytes, integrity };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('prepack native assets guard and published addon hydration', () => {
  test('regular build allows empty native/ while prepack --require-all refuses with recovery commands', () => {
    const { packageRoot } = createFixtureRepo();

    // Regular Linux dev/CI build still writes an empty manifest cleanly.
    const generated = generateNativeAssets(packageRoot);
    expect(generated.missing).toEqual(['arm64', 'x64']);
    expect(generated.manifest.assets).toEqual({});

    // Prepack guard refuses when native/ is empty.
    const cliEmpty = runCommand(
      [process.execPath, GENERATE_SCRIPT, '--root', packageRoot, '--require-all'],
      packageRoot,
    );
    expect(cliEmpty.exitCode).toBe(1);
    expect(cliEmpty.output).toContain('native/darwin-arm64.node');
    expect(cliEmpty.output).toContain('native/darwin-x64.node');
    expect(cliEmpty.output).toContain('NATIVE_ASSET_MISSING');
    expect(cliEmpty.output).toContain('build:native-contained-files');
    expect(cliEmpty.output).toContain('fetch:native-contained-files');

    // Partial native/ (only arm64 present) is also refused, naming only the missing x64 path.
    mkdirSync(join(packageRoot, 'native'), { recursive: true });
    writeFileSync(join(packageRoot, 'native/darwin-arm64.node'), ARM64_BYTES);
    expect(() => assertPrepackNativeAssetsReady(packageRoot)).toThrow(
      /Refusing to pack without required Darwin native addons: native\/darwin-x64\.node/,
    );
  });

  test('--verify-manifest catches an empty or mismatched native-assets.json even when addons exist on disk', () => {
    const { packageRoot } = createFixtureRepo();
    mkdirSync(join(packageRoot, 'native'), { recursive: true });
    writeFileSync(join(packageRoot, 'native/darwin-arm64.node'), ARM64_BYTES);
    writeFileSync(join(packageRoot, 'native/darwin-x64.node'), X64_BYTES);

    // Empty manifest written beforehand must fail --verify-manifest.
    writeFileSync(
      join(packageRoot, 'native-assets.json'),
      JSON.stringify({ formatVersion: 2, loader: 'darwin-native.cjs', assets: {} }),
    );
    expect(() =>
      assertPrepackNativeAssetsReady(packageRoot, { verifyManifest: true }),
    ).toThrow(/missing Darwin arm64 entry/);

    // Generating manifest aligns both digests and passes --verify-manifest via CLI.
    generateNativeAssets(packageRoot);
    const cliVerify = runCommand(
      [process.execPath, GENERATE_SCRIPT, '--root', packageRoot, '--verify-manifest'],
      packageRoot,
    );
    expect(cliVerify.exitCode, cliVerify.output).toBe(0);

    // Mutating an addon on disk after generating manifest fails --verify-manifest.
    writeFileSync(
      join(packageRoot, 'native/darwin-x64.node'),
      new TextEncoder().encode('tampered'),
    );
    expect(() =>
      assertPrepackNativeAssetsReady(packageRoot, { verifyManifest: true }),
    ).toThrow(/digest for Darwin x64 disagrees/);
  });

  test('fetchPublishedNativeAssets hydrates verified addons when native-src matches tag and prepack catches later edits', async () => {
    const { repoRoot, packageRoot } = createFixtureRepo();
    const { tarballPath } = createPublishedTarball({
      arm64: ARM64_BYTES,
      x64: X64_BYTES,
    });

    const fetched = await fetchPublishedNativeAssets({
      repoRoot,
      packageRoot,
      fromTarball: tarballPath,
    });
    expect(fetched.fromVersion).toBe('0.143.1');
    expect(fetched.assets.arm64.sha256).toBe(nativeAssetDigest(ARM64_BYTES).sha256);
    expect(fetched.assets.x64.sha256).toBe(nativeAssetDigest(X64_BYTES).sha256);
    expect(existsSync(join(packageRoot, NATIVE_SOURCE_STAMP_RELATIVE))).toBe(true);

    const manifest = NativeAssetManifestSchema.parse(
      JSON.parse(readFileSync(join(packageRoot, 'native-assets.json'), 'utf8')),
    );
    expect(manifest.assets.arm64?.sha256).toBe(fetched.assets.arm64.sha256);
    expect(manifest.assets.x64?.sha256).toBe(fetched.assets.x64.sha256);

    // Prepack passes while native-src is unchanged.
    expect(() =>
      assertPrepackNativeAssetsReady(packageRoot, { verifyManifest: true }),
    ).not.toThrow();

    // Editing native-src after hydration makes prepack refuse the stale fetched addons.
    writeFileSync(
      join(packageRoot, 'native-src/contained_files_darwin.c'),
      'int contained_files_stub(void) { return 42; }\n',
    );
    expect(() => assertPrepackNativeAssetsReady(packageRoot)).toThrow(
      /fetched from stitchkit@0\.143\.1, but native-src\/ or its build inputs changed/,
    );

    // Rebuilding fresh addons replaces the hydrated bytes, clears the stamp, and unblocks prepack.
    writeFileSync(
      join(packageRoot, 'native/darwin-arm64.node'),
      new TextEncoder().encode('fresh arm64'),
    );
    writeFileSync(
      join(packageRoot, 'native/darwin-x64.node'),
      new TextEncoder().encode('fresh x64'),
    );
    generateNativeAssets(packageRoot);
    expect(existsSync(join(packageRoot, NATIVE_SOURCE_STAMP_RELATIVE))).toBe(false);
    expect(() =>
      assertPrepackNativeAssetsReady(packageRoot, { verifyManifest: true }),
    ).not.toThrow();
  });

  test('fetchPublishedNativeAssets refuses modified native-src, untracked headers, incomplete tarballs, and digest mismatches', async () => {
    const { repoRoot, packageRoot } = createFixtureRepo();
    const { tarballPath, tarballBytes, integrity } = createPublishedTarball({
      arm64: ARM64_BYTES,
      x64: X64_BYTES,
    });

    // Tampered tarball addon bytes fail SHA-256 verification against native-assets.json.
    const tampered = createPublishedTarball({
      arm64: ARM64_BYTES,
      x64: X64_BYTES,
      tamperArm64File: true,
    });
    await expect(
      fetchPublishedNativeAssets({
        repoRoot,
        packageRoot,
        fromTarball: tampered.tarballPath,
      }),
    ).rejects.toThrow(/digest mismatch/);

    // Incomplete tarball (missing x64) is refused.
    const incomplete = createPublishedTarball({ arm64: ARM64_BYTES });
    await expect(
      fetchPublishedNativeAssets({
        repoRoot,
        packageRoot,
        fromTarball: incomplete.tarballPath,
      }),
    ).rejects.toThrow(/missing Darwin addon entries: x64/);

    // Registry download verifies SHA-512 integrity before extracting.
    const makeFetch = (integrityValue: string) =>
      Object.assign(
        async (url: string | URL | Request) => {
          const target = String(url);
          if (target.endsWith('/stitchkit/0.143.1')) {
            return new Response(
              JSON.stringify({
                version: '0.143.1',
                dist: {
                  tarball:
                    'https://registry.example.test/stitchkit/-/stitchkit-0.143.1.tgz',
                  integrity: integrityValue,
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(tarballBytes, { status: 200 });
        },
        { preconnect: fetch.preconnect },
      );

    await expect(
      fetchPublishedNativeAssets({
        repoRoot,
        packageRoot,
        registry: 'https://registry.example.test',
        fetchImpl: makeFetch(`sha512-${Buffer.from('wrong').toString('base64')}`),
      }),
    ).rejects.toThrow(/SHA-512 integrity mismatch/);

    // Good registry SHA-512 integrity succeeds.
    const viaRegistry = await fetchPublishedNativeAssets({
      repoRoot,
      packageRoot,
      registry: 'https://registry.example.test',
      fetchImpl: makeFetch(integrity),
    });
    expect(viaRegistry.fromVersion).toBe('0.143.1');

    // Adding an untracked file under native-src/ is detected as source drift and refused.
    writeFileSync(join(packageRoot, 'native-src/extra.h'), '#define EXTRA 1\n');
    await expect(
      fetchPublishedNativeAssets({ repoRoot, packageRoot, fromTarball: tarballPath }),
    ).rejects.toThrow(/native sources in the working tree .* differ from tag v0\.143\.1/);
  });

  test('packages/core/package.json prepack enforces both --require-all and --verify-manifest and does not ship .source-stamp.json', () => {
    const pkg = z
      .object({ files: z.array(z.string()), scripts: z.record(z.string(), z.string()) })
      .parse(
        JSON.parse(readFileSync(resolve(import.meta.dir, '../package.json'), 'utf8')),
      );
    expect(pkg.scripts.prepack).toContain('generate-native-assets.ts --require-all');
    expect(pkg.scripts.prepack).toContain('generate-native-assets.ts --verify-manifest');
    expect(pkg.scripts['fetch:native-contained-files']).toBe(
      'bun scripts/fetch-contained-files-native.ts',
    );
    expect(pkg.files).toContain('native/*.node');
    expect(pkg.files).not.toContain(NATIVE_SOURCE_STAMP_RELATIVE);
  });
});
