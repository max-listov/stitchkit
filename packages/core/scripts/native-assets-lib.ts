import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import {
  type NativeAssetManifest,
  NativeAssetManifestSchema,
  NativeLayoutSchema,
  nativeAssetDigest,
  nativeLoaderSource,
} from '../src/files/native-packaging-layout';

export const NATIVE_ARCHITECTURES = ['arm64', 'x64'] as const;
export type NativeArchitecture = (typeof NATIVE_ARCHITECTURES)[number];

/** Relative paths under `packages/core` that determine the compiled Darwin `.node` binaries. */
export const NATIVE_SOURCE_DIRS = ['native-src'] as const;
export const NATIVE_SOURCE_FILES = [
  'native-layout.json',
  'scripts/build-contained-files-native.mjs',
] as const;

/** Gitignored metadata beside hydrated `.node` binaries so stale copies are refused after edits. */
export const NATIVE_SOURCE_STAMP_RELATIVE = 'native/.source-stamp.json';

const DigestPairSchema = z.strictObject({
  size: z.int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export const NativeSourceStampSchema = z.strictObject({
  formatVersion: z.literal(1),
  fromVersion: z.string().min(1),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  assets: z.strictObject({
    arm64: DigestPairSchema,
    x64: DigestPairSchema,
  }),
});

export type NativeSourceStamp = z.infer<typeof NativeSourceStampSchema>;

export interface NativeInputEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

function compareCodePoint(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Deterministic SHA-256 over sorted `(path, byteLength, bytes)` tuples of native build inputs. */
export function hashNativeInputEntries(entries: readonly NativeInputEntry[]): string {
  const sorted = [...entries].sort((left, right) =>
    compareCodePoint(left.path, right.path),
  );
  if (sorted.length === 0) {
    throw new Error('Expected at least one native source input to hash');
  }
  const hash = createHash('sha256');
  for (const entry of sorted) {
    hash.update(entry.path);
    hash.update('\0');
    hash.update(String(entry.bytes.byteLength));
    hash.update('\0');
    hash.update(entry.bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function collectDirectoryEntries(
  packageRoot: string,
  relativeDir: string,
  out: NativeInputEntry[],
): void {
  const dirPath = resolve(packageRoot, relativeDir);
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Expected regular directory at ${relativeDir}`);
  }
  for (const name of readdirSync(dirPath).sort(compareCodePoint)) {
    const childRel = `${relativeDir}/${name}`;
    const childPath = join(dirPath, name);
    const childStat = lstatSync(childPath);
    if (childStat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in native build inputs: ${childRel}`);
    }
    if (childStat.isDirectory()) {
      collectDirectoryEntries(packageRoot, childRel, out);
    } else if (childStat.isFile()) {
      out.push({ path: childRel, bytes: readFileSync(childPath) });
    } else {
      throw new Error(`Refusing non-regular file in native build inputs: ${childRel}`);
    }
  }
}

/** Deterministic digest of `native-src/`, `native-layout.json`, and the Darwin build script. */
export function nativeSourceDigest(packageRoot: string): string {
  const root = resolve(packageRoot);
  const entries: NativeInputEntry[] = [];
  for (const dir of NATIVE_SOURCE_DIRS) {
    collectDirectoryEntries(root, dir, entries);
  }
  for (const file of NATIVE_SOURCE_FILES) {
    const full = resolve(root, file);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Expected regular file at ${file}`);
    }
    entries.push({ path: file, bytes: readFileSync(full) });
  }
  return hashNativeInputEntries(entries);
}

export function readNativeLayout(packageRoot: string) {
  return NativeLayoutSchema.parse(
    JSON.parse(readFileSync(resolve(packageRoot, 'native-layout.json'), 'utf8')),
  );
}

function writeIfChanged(path: string, contents: string): void {
  if (!existsSync(path) || readFileSync(path, 'utf8') !== contents) {
    writeFileSync(path, contents);
  }
}

function readRegularAssetBytes(
  packageRoot: string,
  relPath: string,
): Uint8Array | undefined {
  const full = resolve(packageRoot, relPath);
  if (!existsSync(full)) return undefined;
  const stat = lstatSync(full);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) return undefined;
  return readFileSync(full);
}

/**
 * Generate the default beside-loader and `native-assets.json` for whatever Darwin addons are
 * currently present on disk (0 on Linux dev/CI, 1 on single-arch macOS CI, 2 on release/prepack).
 */
export function generateNativeAssets(packageRoot: string): {
  manifest: NativeAssetManifest;
  missing: NativeArchitecture[];
} {
  const root = resolve(packageRoot);
  const layout = readNativeLayout(root);
  const loader = resolve(root, layout.loader);
  const specifiers = Object.fromEntries(
    Object.entries(layout.assets).map(([arch, asset]) => {
      const specifier = relative(dirname(loader), resolve(root, asset))
        .split('\\')
        .join('/');
      return [arch, specifier.startsWith('.') ? specifier : `./${specifier}`];
    }),
  );

  const missing: NativeArchitecture[] = [];
  const entryFor = (arch: NativeArchitecture): NativeAssetManifest['assets']['arm64'] => {
    const assetPath = layout.assets[arch];
    const bytes = readRegularAssetBytes(root, assetPath);
    if (!bytes) {
      missing.push(arch);
      return undefined;
    }
    return { path: assetPath, ...nativeAssetDigest(bytes) };
  };

  const manifest = NativeAssetManifestSchema.parse({
    formatVersion: 2,
    loader: layout.loader,
    assets: {
      arm64: entryFor('arm64'),
      x64: entryFor('x64'),
    },
  });

  writeIfChanged(loader, nativeLoaderSource(specifiers, 'beside-loader'));
  writeIfChanged(
    resolve(root, 'native-assets.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  clearSupersededStamp(root, manifest);
  return { manifest, missing };
}

function clearSupersededStamp(packageRoot: string, manifest: NativeAssetManifest): void {
  const stampPath = resolve(packageRoot, NATIVE_SOURCE_STAMP_RELATIVE);
  if (!existsSync(stampPath)) return;
  const parsed = NativeSourceStampSchema.safeParse(
    (() => {
      try {
        return JSON.parse(readFileSync(stampPath, 'utf8'));
      } catch {
        return undefined;
      }
    })(),
  );
  if (!parsed.success) return;
  const matchesArm =
    manifest.assets.arm64?.sha256 === parsed.data.assets.arm64.sha256 &&
    manifest.assets.arm64?.size === parsed.data.assets.arm64.size;
  const matchesX64 =
    manifest.assets.x64?.sha256 === parsed.data.assets.x64.sha256 &&
    manifest.assets.x64?.size === parsed.data.assets.x64.size;
  if (!matchesArm || !matchesX64) {
    rmSync(stampPath, { force: true });
  }
}

function readHydrationStamp(packageRoot: string): NativeSourceStamp | undefined {
  const stampPath = resolve(packageRoot, NATIVE_SOURCE_STAMP_RELATIVE);
  if (!existsSync(stampPath)) return undefined;
  try {
    return NativeSourceStampSchema.parse(JSON.parse(readFileSync(stampPath, 'utf8')));
  } catch (cause) {
    throw new Error(
      `[stitchkit prepack] Corrupt native source stamp at ${NATIVE_SOURCE_STAMP_RELATIVE}. ` +
        'Remove it and rebuild or re-fetch the Darwin addons.',
      { cause },
    );
  }
}

/**
 * Enforce that a packed package carries every Darwin addon declared in `native-layout.json`,
 * that hydrated addons still match the current `native-src/` tree, and (when `verifyManifest`
 * is true) that `native-assets.json` records matching size and SHA-256 digests for every addon.
 */
export function assertPrepackNativeAssetsReady(
  packageRoot: string,
  options: { verifyManifest?: boolean } = {},
): NativeAssetManifest {
  const root = resolve(packageRoot);
  const layout = readNativeLayout(root);
  const missingPaths: string[] = [];
  const diskAssets: Partial<
    Record<NativeArchitecture, { path: string; size: number; sha256: string }>
  > = {};

  for (const arch of NATIVE_ARCHITECTURES) {
    const relPath = layout.assets[arch];
    const bytes = readRegularAssetBytes(root, relPath);
    if (!bytes) {
      missingPaths.push(relPath);
    } else {
      diskAssets[arch] = { path: relPath, ...nativeAssetDigest(bytes) };
    }
  }

  if (missingPaths.length > 0) {
    throw new Error(
      [
        `[stitchkit prepack] Refusing to pack without required Darwin native addons: ${missingPaths.join(', ')}`,
        'Packing without both addons writes an incomplete native-assets.json and fails consumers with NATIVE_ASSET_MISSING.',
        '',
        'To populate the Darwin addons:',
        '  - On macOS (or after editing native-src/):',
        '      bun --filter stitchkit build:native-contained-files --arch arm64',
        '      bun --filter stitchkit build:native-contained-files --arch x64',
        '  - On Linux when native-src/ is unchanged from the last published release:',
        '      bun --filter stitchkit fetch:native-contained-files',
      ].join('\n'),
    );
  }

  const arm64 = diskAssets.arm64;
  const x64 = diskAssets.x64;
  if (!arm64 || !x64) {
    throw new Error('[stitchkit prepack] Missing computed Darwin asset digests');
  }

  const stamp = readHydrationStamp(root);
  if (
    stamp &&
    stamp.assets.arm64.sha256 === arm64.sha256 &&
    stamp.assets.arm64.size === arm64.size &&
    stamp.assets.x64.sha256 === x64.sha256 &&
    stamp.assets.x64.size === x64.size
  ) {
    const currentDigest = nativeSourceDigest(root);
    if (currentDigest !== stamp.sourceDigest) {
      throw new Error(
        [
          `[stitchkit prepack] Darwin addons in packages/core/native/ were fetched from stitchkit@${stamp.fromVersion}, ` +
            `but native-src/ or its build inputs changed (${stamp.sourceDigest.slice(0, 12)} -> ${currentDigest.slice(0, 12)}).`,
          'Rebuild both addons on macOS before packing:',
          '  bun --filter stitchkit build:native-contained-files --arch arm64',
          '  bun --filter stitchkit build:native-contained-files --arch x64',
        ].join('\n'),
      );
    }
  }

  if (!options.verifyManifest) {
    return NativeAssetManifestSchema.parse({
      formatVersion: 2,
      loader: layout.loader,
      assets: { arm64, x64 },
    });
  }

  const manifestPath = resolve(root, 'native-assets.json');
  if (!existsSync(manifestPath)) {
    throw new Error(
      '[stitchkit prepack] Missing generated native-assets.json after build',
    );
  }
  const manifest = NativeAssetManifestSchema.parse(
    JSON.parse(readFileSync(manifestPath, 'utf8')),
  );
  for (const arch of NATIVE_ARCHITECTURES) {
    const expected = arch === 'arm64' ? arm64 : x64;
    const actual = manifest.assets[arch];
    if (!actual) {
      throw new Error(
        `[stitchkit prepack] Generated native-assets.json is missing Darwin ${arch} entry`,
      );
    }
    if (
      actual.path !== expected.path ||
      actual.size !== expected.size ||
      actual.sha256 !== expected.sha256
    ) {
      throw new Error(
        `[stitchkit prepack] Generated native-assets.json digest for Darwin ${arch} disagrees with ${expected.path}`,
      );
    }
  }
  return manifest;
}
