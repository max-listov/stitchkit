import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import {
  NativeAssetManifestSchema,
  nativeAssetDigest,
} from '../src/files/native-packaging-layout';
import {
  generateNativeAssets,
  hashNativeInputEntries,
  NATIVE_ARCHITECTURES,
  NATIVE_SOURCE_DIRS,
  NATIVE_SOURCE_FILES,
  NATIVE_SOURCE_STAMP_RELATIVE,
  type NativeArchitecture,
  type NativeInputEntry,
  NativeSourceStampSchema,
  nativeSourceDigest,
  readNativeLayout,
} from './native-assets-lib';

const SEMVER_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const METADATA_TIMEOUT_MS = 30_000;
const TARBALL_TIMEOUT_MS = 60_000;

const RegistryVersionSchema = z.object({
  version: z.string().min(1),
  dist: z.object({
    tarball: z.url(),
    integrity: z.string().min(1),
  }),
});

export interface FetchPublishedNativeOptions {
  readonly packageRoot?: string;
  readonly repoRoot?: string;
  readonly version?: string;
  readonly fromTarball?: string;
  readonly registry?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface FetchPublishedNativeResult {
  readonly fromVersion: string;
  readonly sourceDigest: string;
  readonly assets: Record<
    NativeArchitecture,
    { path: string; size: number; sha256: string }
  >;
}

function runGitBytes(repoRoot: string, args: readonly string[]): Uint8Array {
  const child = Bun.spawnSync(['git', '-C', repoRoot, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (child.exitCode !== 0) {
    const detail = child.stderr.toString().trim() || child.stdout.toString().trim();
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
  return new Uint8Array(child.stdout);
}

function runGitText(repoRoot: string, args: readonly string[]): string {
  return new TextDecoder().decode(runGitBytes(repoRoot, args));
}

function compareSemver(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function latestCoreReleaseVersion(repoRoot: string): string {
  const raw = runGitText(repoRoot, ['tag', '--list', 'v*']);
  const versions = raw
    .split('\n')
    .map((line) => line.trim())
    .flatMap((tag) => {
      const match = SEMVER_TAG_RE.exec(tag);
      return match ? [`${match[1]}.${match[2]}.${match[3]}`] : [];
    })
    .sort(compareSemver);
  const latest = versions.at(-1);
  if (!latest) {
    throw new Error(
      `No local core release tags (vX.Y.Z) found in ${repoRoot}. Run \`git fetch origin --tags\` or pass --version <X.Y.Z>.`,
    );
  }
  return latest;
}

/**
 * Compute the exact same `nativeSourceDigest` from a published git tag tree so any edit or extra
 * file in `native-src/`, `native-layout.json`, or `build-contained-files-native.mjs` is caught.
 */
export function gitTagNativeSourceDigest(
  repoRoot: string,
  packageRoot: string,
  tag: string,
): string {
  const packageRel = relative(resolve(repoRoot), resolve(packageRoot))
    .split('\\')
    .join('/');
  const prefix = packageRel === '' || packageRel === '.' ? '' : `${packageRel}/`;
  const gitPaths = [
    ...NATIVE_SOURCE_DIRS.map((dir) => `${prefix}${dir}`),
    ...NATIVE_SOURCE_FILES.map((file) => `${prefix}${file}`),
  ];

  // Confirm the tag exists before inspecting its tree.
  runGitText(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]);

  const rawTree = runGitText(repoRoot, ['ls-tree', '-r', '-z', tag, '--', ...gitPaths]);
  const entries: NativeInputEntry[] = [];
  for (const record of rawTree.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const header = record.slice(0, tab);
    const repoPath = record.slice(tab + 1);
    const parts = header.split(' ');
    const mode = parts[0];
    const objectType = parts[1];
    const oid = parts[2];
    if (objectType !== 'blob' || !oid || mode === '120000') {
      throw new Error(`Unexpected git tree entry for ${repoPath} at ${tag}: ${header}`);
    }
    const relPath = prefix ? repoPath.slice(prefix.length) : repoPath;
    entries.push({
      path: relPath,
      bytes: runGitBytes(repoRoot, ['cat-file', 'blob', oid]),
    });
  }
  return hashNativeInputEntries(entries);
}

function verifySubresourceIntegrity(
  bytes: Uint8Array,
  integrity: string,
  label: string,
): void {
  const parts = integrity.trim().split(/\s+/);
  const sha512 = parts.find((part) => part.startsWith('sha512-'));
  if (!sha512) {
    throw new Error(
      `Unsupported npm tarball integrity format for ${label}: ${integrity}`,
    );
  }
  const expected = sha512.slice('sha512-'.length);
  const actual = createHash('sha512').update(bytes).digest('base64');
  if (actual !== expected) {
    throw new Error(
      `Tarball SHA-512 integrity mismatch for ${label}: expected ${expected}, got ${actual}`,
    );
  }
}

async function downloadPublishedTarball(
  version: string,
  registry: string,
  fetchImpl: typeof fetch,
): Promise<Uint8Array> {
  const base = registry.replace(/\/+$/, '');
  const metaUrl = `${base}/stitchkit/${encodeURIComponent(version)}`;
  const metaResponse = await fetchImpl(metaUrl, {
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (!metaResponse.ok) {
    throw new Error(
      `Failed to fetch registry metadata ${metaUrl}: HTTP ${metaResponse.status}`,
    );
  }
  const meta = RegistryVersionSchema.parse(await metaResponse.json());
  const tarballUrl = new URL(meta.dist.tarball);
  if (tarballUrl.protocol !== 'https:' && tarballUrl.protocol !== 'http:') {
    throw new Error(`Refusing non-HTTP tarball URL: ${meta.dist.tarball}`);
  }
  const tarballResponse = await fetchImpl(meta.dist.tarball, {
    signal: AbortSignal.timeout(TARBALL_TIMEOUT_MS),
  });
  if (!tarballResponse.ok) {
    throw new Error(
      `Failed to download ${meta.dist.tarball}: HTTP ${tarballResponse.status}`,
    );
  }
  const bytes = new Uint8Array(await tarballResponse.arrayBuffer());
  verifySubresourceIntegrity(bytes, meta.dist.integrity, `stitchkit@${version}`);
  return bytes;
}

function writeFileAtomic(targetPath: string, bytes: Uint8Array | string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tempPath, bytes);
    renameSync(tempPath, targetPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function extractTarEntries(
  tarballPath: string,
  destination: string,
  entries: readonly string[],
) {
  const child = Bun.spawnSync(
    ['tar', '-xzf', tarballPath, '-C', destination, ...entries],
    {
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  if (child.exitCode !== 0) {
    const detail = child.stderr.toString().trim() || child.stdout.toString().trim();
    throw new Error(`Failed to extract native assets from ${tarballPath}: ${detail}`);
  }
}

/**
 * Populate `packages/core/native/darwin-{arm64,x64}.node` from a verified published `stitchkit`
 * tarball when — and only when — `native-src/` and its build inputs are byte-identical to that
 * published release tag.
 */
export async function fetchPublishedNativeAssets(
  options: FetchPublishedNativeOptions = {},
): Promise<FetchPublishedNativeResult> {
  const packageRoot = resolve(options.packageRoot ?? resolve(import.meta.dir, '..'));
  const repoRoot = resolve(options.repoRoot ?? resolve(packageRoot, '../..'));
  const version = options.version ?? latestCoreReleaseVersion(repoRoot);
  const tag = `v${version}`;

  const workingDigest = nativeSourceDigest(packageRoot);
  const tagDigest = gitTagNativeSourceDigest(repoRoot, packageRoot, tag);
  if (workingDigest !== tagDigest) {
    throw new Error(
      [
        `Refusing to reuse published Darwin addons from stitchkit@${version}: ` +
          `native sources in the working tree (${workingDigest.slice(0, 12)}) differ from tag ${tag} (${tagDigest.slice(0, 12)}).`,
        'Build fresh Darwin addons on macOS instead:',
        '  bun --filter stitchkit build:native-contained-files --arch arm64',
        '  bun --filter stitchkit build:native-contained-files --arch x64',
      ].join('\n'),
    );
  }

  const layout = readNativeLayout(packageRoot);
  const scratch = mkdtempSync(join(tmpdir(), 'stitchkit-native-fetch-'));
  try {
    let tarballPath: string;
    if (options.fromTarball) {
      tarballPath = resolve(options.fromTarball);
      if (!existsSync(tarballPath)) {
        throw new Error(`Local tarball not found: ${tarballPath}`);
      }
    } else {
      const registry =
        options.registry ?? Bun.env.STITCHKIT_NPM_REGISTRY ?? DEFAULT_REGISTRY;
      const tarballBytes = await downloadPublishedTarball(
        version,
        registry,
        options.fetchImpl ?? fetch,
      );
      tarballPath = join(scratch, `stitchkit-${version}.tgz`);
      writeFileSync(tarballPath, tarballBytes);
    }

    const extractDir = join(scratch, 'extracted');
    mkdirSync(extractDir, { recursive: true });
    extractTarEntries(tarballPath, extractDir, ['package/native-assets.json']);

    const publishedManifestPath = join(extractDir, 'package', 'native-assets.json');
    const published = NativeAssetManifestSchema.parse(
      JSON.parse(readFileSync(publishedManifestPath, 'utf8')),
    );

    const missingPublished = NATIVE_ARCHITECTURES.filter(
      (arch) => !published.assets[arch],
    );
    if (missingPublished.length > 0) {
      throw new Error(
        `Published stitchkit@${version} native-assets.json is missing Darwin addon entries: ${missingPublished.join(', ')}`,
      );
    }

    const armEntry = published.assets.arm64;
    const x64Entry = published.assets.x64;
    if (!armEntry || !x64Entry) {
      throw new Error(`Published stitchkit@${version} native-assets.json is incomplete`);
    }

    extractTarEntries(tarballPath, extractDir, [
      `package/${armEntry.path}`,
      `package/${x64Entry.path}`,
    ]);

    const verifiedBytes: Partial<Record<NativeArchitecture, Uint8Array>> = {};
    const verifiedMeta: Partial<
      Record<NativeArchitecture, { path: string; size: number; sha256: string }>
    > = {};

    for (const arch of NATIVE_ARCHITECTURES) {
      const entry = arch === 'arm64' ? armEntry : x64Entry;
      const extractedPath = join(extractDir, 'package', entry.path);
      const bytes = new Uint8Array(readFileSync(extractedPath));
      const actual = nativeAssetDigest(bytes);
      if (actual.size !== entry.size || actual.sha256 !== entry.sha256) {
        throw new Error(
          `Published Darwin ${arch} addon digest mismatch in stitchkit@${version}: ` +
            `expected ${entry.size}:${entry.sha256}, got ${actual.size}:${actual.sha256}`,
        );
      }
      verifiedBytes[arch] = bytes;
      verifiedMeta[arch] = {
        path: layout.assets[arch],
        size: actual.size,
        sha256: actual.sha256,
      };
    }

    const armBytes = verifiedBytes.arm64;
    const x64Bytes = verifiedBytes.x64;
    const armMeta = verifiedMeta.arm64;
    const x64Meta = verifiedMeta.x64;
    if (!armBytes || !x64Bytes || !armMeta || !x64Meta) {
      throw new Error('Verified Darwin addon bytes are incomplete');
    }

    writeFileAtomic(resolve(packageRoot, layout.assets.arm64), armBytes);
    writeFileAtomic(resolve(packageRoot, layout.assets.x64), x64Bytes);

    const stamp = NativeSourceStampSchema.parse({
      formatVersion: 1,
      fromVersion: version,
      sourceDigest: workingDigest,
      assets: {
        arm64: { size: armMeta.size, sha256: armMeta.sha256 },
        x64: { size: x64Meta.size, sha256: x64Meta.sha256 },
      },
    });
    writeFileAtomic(
      resolve(packageRoot, NATIVE_SOURCE_STAMP_RELATIVE),
      `${JSON.stringify(stamp, null, 2)}\n`,
    );

    generateNativeAssets(packageRoot);

    return {
      fromVersion: version,
      sourceDigest: workingDigest,
      assets: { arm64: armMeta, x64: x64Meta },
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      args: Bun.argv.slice(2),
      strict: true,
      options: {
        version: { type: 'string' },
        from: { type: 'string' },
        registry: { type: 'string' },
        root: { type: 'string' },
        'repo-root': { type: 'string' },
      },
    });
    const result = await fetchPublishedNativeAssets({
      packageRoot: values.root,
      repoRoot: values['repo-root'],
      version: values.version,
      fromTarball: values.from,
      registry: values.registry,
    });
    console.log(
      [
        `[fetch:native-contained-files] verified Darwin addons from stitchkit@${result.fromVersion} (native-src ${result.sourceDigest.slice(0, 12)})`,
        `  arm64: ${result.assets.arm64.path} (${result.assets.arm64.size} B, sha256:${result.assets.arm64.sha256})`,
        `  x64:   ${result.assets.x64.path} (${result.assets.x64.size} B, sha256:${result.assets.x64.sha256})`,
      ].join('\n'),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
