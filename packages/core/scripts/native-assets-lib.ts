import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import {
  type NativeAssetManifest,
  NativeAssetManifestSchema,
  NativeLayoutSchema,
  nativeAssetDigest,
  nativeLoaderSource,
} from '../src/files/native-packaging-layout';
import { missingInDarwinSignature } from './darwin-signature';

export const NATIVE_ARCHITECTURES = ['arm64', 'x64'] as const;
export type NativeArchitecture = (typeof NATIVE_ARCHITECTURES)[number];

/** Relative paths under `packages/core` that determine the compiled Darwin `.node` binaries. */
export const NATIVE_SOURCE_DIRS = ['native-src'] as const;
export const NATIVE_SOURCE_FILES = [
  'native-layout.json',
  'scripts/build-contained-files-native.mjs',
] as const;

/** Beside the signed modules, in the repository and not in the package: which source they were built from. */
export const SIGNED_NATIVE_RECORD = 'native/signed.json';

const DigestPairSchema = z.strictObject({
  size: z.int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const SignedNativeRecordSchema = z.strictObject({
  formatVersion: z.literal(1),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  assets: z.strictObject({ arm64: DigestPairSchema, x64: DigestPairSchema }),
});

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
 * currently present on disk.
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
  return { manifest, missing };
}

const SIGN_ON_A_MAC = [
  'Build and sign both on a Mac that has the Developer ID, and keep the files with their record:',
  '  bun --filter stitchkit sign:native-contained-files --identity "Developer ID Application: …"',
].join('\n');

type SignedNative = Record<
  NativeArchitecture,
  { path: string; size: number; sha256: string }
>;

/** Both modules as they are on disk; refused when one is absent or not signed as Apple asks. */
function readSignedNative(root: string): SignedNative {
  const layout = readNativeLayout(root);
  const read = (arch: NativeArchitecture) => {
    const path = layout.assets[arch];
    const bytes = readRegularAssetBytes(root, path);
    const missing = bytes ? missingInDarwinSignature(bytes) : ['the file'];
    if (bytes && missing.length === 0) return { path, ...nativeAssetDigest(bytes) };
    throw new Error(
      `[stitchkit prepack] ${path} lacks ${missing.join(', ')}.\n${SIGN_ON_A_MAC}`,
    );
  };
  return { arm64: read('arm64'), x64: read('x64') };
}

/** Notes from which source the signed modules were built. Only right after they were built from it. */
export function recordSignedNative(packageRoot: string): void {
  const root = resolve(packageRoot);
  const { arm64, x64 } = readSignedNative(root);
  const record = SignedNativeRecordSchema.parse({
    formatVersion: 1,
    sourceDigest: nativeSourceDigest(root),
    assets: {
      arm64: { size: arm64.size, sha256: arm64.sha256 },
      x64: { size: x64.size, sha256: x64.sha256 },
    },
  });
  writeFileSync(
    resolve(root, SIGNED_NATIVE_RECORD),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

function assertBuiltFromThisSource(root: string, signed: SignedNative): void {
  const path = resolve(root, SIGNED_NATIVE_RECORD);
  if (!existsSync(path))
    throw new Error(
      `[stitchkit prepack] ${SIGNED_NATIVE_RECORD} is missing.\n${SIGN_ON_A_MAC}`,
    );
  const record = SignedNativeRecordSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  for (const arch of NATIVE_ARCHITECTURES)
    if (record.assets[arch].sha256 !== signed[arch].sha256)
      throw new Error(
        `[stitchkit prepack] ${signed[arch].path} is not the file that ${SIGNED_NATIVE_RECORD} names.\n${SIGN_ON_A_MAC}`,
      );
  if (record.sourceDigest !== nativeSourceDigest(root))
    throw new Error(
      `[stitchkit prepack] native-src/ or its build inputs changed after the modules were signed.\n${SIGN_ON_A_MAC}`,
    );
}

/**
 * Enforce that a packed package carries both Darwin modules, signed with a Developer ID and built from the
 * `native-src/` of this tree, and (when `verifyManifest` is true) that `native-assets.json` records the
 * size and SHA-256 of exactly those files.
 */
export function assertPrepackNativeAssetsReady(
  packageRoot: string,
  options: { verifyManifest?: boolean } = {},
): NativeAssetManifest {
  const root = resolve(packageRoot);
  const layout = readNativeLayout(root);
  const signed = readSignedNative(root);
  const { arm64, x64 } = signed;
  assertBuiltFromThisSource(root, signed);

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
