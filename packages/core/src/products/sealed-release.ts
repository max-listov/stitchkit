/**
 * Read one release and prove it before anything of it is used: signature over the checksums,
 * checksum of every file taken, then the product and version the signed manifest names. A GitHub
 * Release and a folder differ only in how a file is fetched.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { join } from 'node:path';
import { openRegularFile, readBoundedFile } from '../internal/bounded-file-read';
import { errnoOf } from '../internal/errno';
import { messageOf } from '../internal/error-message';
import type { SafeFetch } from '../internal/safe-fetch';
import { readCapped } from '../internal/secure-fetch';
import type { ProductDescription, ProductSource } from './description';
import type { MachineFacts } from './machine-reading';
import { oneLine, violation } from './reason';
import {
  PRODUCT_RELEASE_FILES,
  type ProductReleaseAsset,
  type ProductReleaseManifest,
  ProductReleaseManifestSchema,
  ProductVersionSchema,
  parseProductReleaseSums,
  splitProductReleaseSignatures,
} from './release';
import type { ProductRefusalCode } from './result';

const MAX_TEXT_BYTES = 1024 * 1024;

/** A release that will not be installed, with the code a plan refuses it under. */
export class ProductReleaseError extends Error {
  constructor(
    readonly code: Extract<
      ProductRefusalCode,
      | 'release-unavailable'
      | 'release-unverified'
      | 'release-invalid'
      | 'unsupported-machine'
    >,
    message: string,
    options?: ErrorOptions,
  ) {
    super(oneLine(message), options);
    this.name = 'ProductReleaseError';
  }
}

/** A release whose signature, checksums, product and version all matched. */
export interface SealedRelease {
  readonly manifest: ProductReleaseManifest;
  readonly keyId: string;
  readonly publicKey: string;
  /** SHA-256 of `SHA256SUMS`: names this exact set of files. */
  readonly sumsSha256: string;
  readonly installer: Uint8Array;
}

/** The files of one release, by name. */
type ReadFile = (name: string) => Promise<Uint8Array>;

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Download one bounded document over HTTPS. GitHub's API answers 403 to a request without a user agent. */
export async function download(
  fetch: SafeFetch,
  url: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  let response: Response;
  let body: Uint8Array | null;
  try {
    response = await fetch(url, { signal, headers: { 'user-agent': 'stitchkit' } });
    body = response.ok ? await readCapped(response, MAX_TEXT_BYTES) : null;
    if (!response.ok) await response.body?.cancel().catch(() => undefined);
  } catch (error) {
    signal.throwIfAborted();
    throw new ProductReleaseError('release-unavailable', `${url}: ${messageOf(error)}`, {
      cause: error,
    });
  }
  if (!response.ok)
    throw new ProductReleaseError(
      'release-unavailable',
      `${url} answered ${response.status}`,
    );
  if (body === null)
    throw new ProductReleaseError(
      'release-invalid',
      `${url} is larger than ${MAX_TEXT_BYTES} bytes`,
    );
  return body;
}

function folderFile(folder: string, signal: AbortSignal): ReadFile {
  return async (name) => {
    try {
      const { bytes } = await readBoundedFile(join(folder, name), MAX_TEXT_BYTES, {
        signal,
      });
      return bytes;
    } catch (error) {
      signal.throwIfAborted();
      throw new ProductReleaseError(
        'release-unavailable',
        `cannot read ${name} in ${folder}: ${messageOf(error)}`,
        { cause: error },
      );
    }
  };
}

function releaseUrl(product: ProductDescription, path: string): string {
  return `https://github.com/${product.repository}/releases/${path}`;
}

/** The key a signature verifies against, among those the application pins. */
function verifiedKey(
  product: ProductDescription,
  sums: Uint8Array,
  signature: Uint8Array,
): { keyId: string; publicKey: string } {
  let signatures: readonly Uint8Array[];
  try {
    signatures = splitProductReleaseSignatures(signature);
  } catch (error) {
    throw new ProductReleaseError('release-unverified', messageOf(error), {
      cause: error,
    });
  }
  for (const [keyId, publicKey] of Object.entries(product.publicKeys)) {
    const key = createPublicKey(publicKey);
    if (signatures.some((one) => verify(null, sums, key, one)))
      return { keyId, publicKey };
  }
  throw new ProductReleaseError(
    'release-unverified',
    `the signature of the ${product.label} release matches none of its known keys`,
  );
}

function parsed<T>(what: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new ProductReleaseError('release-invalid', `${what}: ${messageOf(error)}`, {
      cause: error,
    });
  }
}

function readManifest(bytes: Uint8Array): ProductReleaseManifest {
  const json: unknown = parsed('manifest.json', () =>
    JSON.parse(new TextDecoder().decode(bytes)),
  );
  const result = ProductReleaseManifestSchema.safeParse(json);
  if (result.success) return result.data;
  throw new ProductReleaseError(
    'release-invalid',
    `manifest.json does not follow the release contract: ${violation(result.error)}`,
  );
}

async function fileSha256(path: string, signal: AbortSignal): Promise<string> {
  const { handle } = await openRegularFile(path);
  try {
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false, signal }))
      hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

/** Whether this machine needs the file: it is built for the machine, or for any. */
function isFor(machine: MachineFacts, { platform, arch }: ProductReleaseAsset): boolean {
  return (
    (platform === 'any' || platform === machine.os) &&
    (arch === 'any' || arch === machine.arch)
  );
}

/**
 * Every asset the machine needs is in the folder, and every asset in the folder is the one that was
 * signed. A build for another machine may be left out: it is large, and nothing here reads it.
 */
async function verifyFolderAssets(
  folder: string,
  manifest: ProductReleaseManifest,
  machine: MachineFacts,
  signal: AbortSignal,
): Promise<void> {
  for (const asset of manifest.assets) {
    let actual: string;
    try {
      actual = await fileSha256(join(folder, asset.name), signal);
    } catch (error) {
      signal.throwIfAborted();
      if (errnoOf(error) === 'ENOENT' && !isFor(machine, asset)) continue;
      throw new ProductReleaseError(
        'release-unavailable',
        `cannot read ${asset.name} in ${folder}: ${messageOf(error)}`,
        { cause: error },
      );
    }
    if (actual !== asset.sha256)
      throw new ProductReleaseError(
        'release-unverified',
        `${asset.name} in ${folder} is not the file that was signed`,
      );
  }
}

export interface ReadReleaseOptions {
  readonly product: ProductDescription;
  readonly source: ProductSource;
  readonly fetch: SafeFetch;
  readonly signal: AbortSignal;
}

/** The newest version the source names. Not yet verified: only {@link readSealedRelease} proves it. */
export async function newestVersion(options: ReadReleaseOptions): Promise<string> {
  const { product, source, fetch, signal } = options;
  const name = PRODUCT_RELEASE_FILES.manifest;
  const bytes =
    source.kind === 'folder'
      ? await folderFile(source.path, signal)(name)
      : await download(fetch, releaseUrl(product, `latest/download/${name}`), signal);
  return readManifest(bytes).version;
}

/** Read and prove the release of exactly `version`, for the machine it goes to. */
export async function readSealedRelease(
  options: ReadReleaseOptions & {
    readonly version: string;
    readonly machine: MachineFacts;
  },
): Promise<SealedRelease> {
  const { product, source, machine, fetch, signal } = options;
  const version = ProductVersionSchema.parse(options.version);
  const read: ReadFile =
    source.kind === 'folder'
      ? folderFile(source.path, signal)
      : (name) =>
          download(fetch, releaseUrl(product, `download/v${version}/${name}`), signal);

  const { installer, manifest, signature, sums } = PRODUCT_RELEASE_FILES;
  const [sumsBytes, signatureBytes] = await Promise.all([read(sums), read(signature)]);
  const key = verifiedKey(product, sumsBytes, signatureBytes);
  const listed = parsed(sums, () =>
    parseProductReleaseSums(new TextDecoder().decode(sumsBytes)),
  );
  const readListed: ReadFile = async (name) => {
    const bytes = await read(name);
    if (listed.get(name) !== sha256(bytes))
      throw new ProductReleaseError(
        'release-unverified',
        `${name} of ${product.label} ${version} does not match the signed checksums`,
      );
    return bytes;
  };

  const document = readManifest(await readListed(manifest));
  // The signature covers the checksums and names neither: an older signed set, or another product
  // under the same key, would pass every check above.
  if (document.tool !== product.id || document.version !== version)
    throw new ProductReleaseError(
      'release-unverified',
      `the signed release is ${document.tool} ${document.version}, not ${product.id} ${version}`,
    );
  const astray = document.assets.find((asset) => listed.get(asset.name) !== asset.sha256);
  if (astray)
    throw new ProductReleaseError(
      'release-invalid',
      `manifest.json and SHA256SUMS disagree about ${astray.name}`,
    );
  const installerBytes = await readListed(installer);
  if (source.kind === 'folder')
    await verifyFolderAssets(source.path, document, machine, signal);
  return {
    manifest: document,
    ...key,
    sumsSha256: sha256(sumsBytes),
    installer: installerBytes,
  };
}
