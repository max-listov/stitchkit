import { afterEach, describe, expect, test } from 'bun:test';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { missingInDarwinSignature } from '../scripts/darwin-signature';
import {
  assertPrepackNativeAssetsReady,
  generateNativeAssets,
  recordSignedNative,
  SIGNED_NATIVE_RECORD,
} from '../scripts/native-assets-lib';

const PACKAGE = resolve(import.meta.dir, '..');
const GENERATE_SCRIPT = join(PACKAGE, 'scripts/generate-native-assets.ts');
const ARM64 = 'native/darwin-arm64.node';
const X64 = 'native/darwin-x64.node';
const SOURCE = 'native-src/contained_files_darwin.c';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** A copy of what the check reads: the source, the build script and the signed modules of this repository. */
function copyOfNative(): string {
  const root = mkdtempSync(join(tmpdir(), 'stitchkit-native-prepack-'));
  directories.push(root);
  mkdirSync(join(root, 'scripts'));
  for (const path of [
    'native',
    'native-src',
    'native-layout.json',
    'scripts/build-contained-files-native.mjs',
  ])
    cpSync(join(PACKAGE, path), join(root, path), { recursive: true });
  return root;
}

function generate(root: string, flag: string): { exitCode: number; output: string } {
  const child = Bun.spawnSync([process.execPath, GENERATE_SCRIPT, '--root', root, flag]);
  return { exitCode: child.exitCode, output: `${child.stdout}${child.stderr}` };
}

/** The module with every occurrence of these bytes changed, at the same length. */
function without(path: string, part: Buffer): Buffer {
  const bytes = Buffer.from(readFileSync(join(PACKAGE, path)));
  let at = bytes.indexOf(part);
  if (at < 0) throw new Error(`${path} does not hold the expected bytes`);
  for (; at >= 0; at = bytes.indexOf(part, at)) bytes.fill(0, at, at + part.length);
  return bytes;
}

describe('the native modules that a package carries', () => {
  test('are signed with a Developer ID and built from the source of this repository', () => {
    expect(() => assertPrepackNativeAssetsReady(PACKAGE)).not.toThrow();
  });

  test('a build without them writes an empty manifest, and a pack is refused with what to run', () => {
    const root = copyOfNative();
    rmSync(join(root, ARM64));
    rmSync(join(root, X64));
    expect(generateNativeAssets(root).missing).toEqual(['arm64', 'x64']);
    const refused = generate(root, '--require-all');
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain(`${ARM64} lacks the file`);
    expect(refused.output).toContain('sign:native-contained-files');
  });

  test('what a signature lacks is named, for either module', () => {
    const certificate = Buffer.from('Developer ID Application: ');
    const timestamp = Buffer.from('060b2a864886f70d010910020e', 'hex');
    for (const path of [ARM64, X64]) {
      expect(missingInDarwinSignature(readFileSync(join(PACKAGE, path)))).toEqual([]);
      expect(missingInDarwinSignature(without(path, certificate))).toEqual([
        'the certificate of a Developer ID Application',
      ]);
      expect(missingInDarwinSignature(without(path, timestamp))).toEqual([
        'a secure timestamp',
      ]);
    }
    // The header alone, with no load command that names a signature.
    const header = Buffer.from(readFileSync(join(PACKAGE, X64)).subarray(0, 32));
    header.writeUInt32LE(0, 16);
    for (const unsigned of [header, Buffer.from('not a module'), Buffer.alloc(0)])
      expect(missingInDarwinSignature(unsigned)).toEqual(['a signature']);
  });

  test('a pack is refused with a module that is not signed so', () => {
    const root = copyOfNative();
    writeFileSync(
      join(root, X64),
      without(X64, Buffer.from('Developer ID Application: ')),
    );
    const refused = generate(root, '--require-all');
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain(
      `${X64} lacks the certificate of a Developer ID Application`,
    );
    expect(() => recordSignedNative(root)).toThrow(/lacks the certificate/);
  });

  test('a pack is refused when the source, the module or the record is another one', () => {
    const edited = copyOfNative();
    writeFileSync(join(edited, SOURCE), 'int changed(void) { return 42; }\n');
    expect(() => assertPrepackNativeAssetsReady(edited)).toThrow(
      /native-src\/ or its build inputs changed after the modules were signed/,
    );
    recordSignedNative(edited);
    expect(() => assertPrepackNativeAssetsReady(edited)).not.toThrow();

    const added = copyOfNative();
    writeFileSync(join(added, 'native-src/extra.h'), '#define EXTRA 1\n');
    expect(() => assertPrepackNativeAssetsReady(added)).toThrow(/changed after/);

    const swapped = copyOfNative();
    cpSync(join(swapped, X64), join(swapped, ARM64));
    expect(() => assertPrepackNativeAssetsReady(swapped)).toThrow(
      /darwin-arm64\.node is not the file that native\/signed\.json names/,
    );

    const unrecorded = copyOfNative();
    rmSync(join(unrecorded, SIGNED_NATIVE_RECORD));
    expect(() => assertPrepackNativeAssetsReady(unrecorded)).toThrow(
      /signed\.json is missing/,
    );
  });

  test('the manifest names the size and sum of exactly these files', () => {
    const root = copyOfNative();
    writeFileSync(
      join(root, 'native-assets.json'),
      JSON.stringify({ formatVersion: 2, loader: 'darwin-native.cjs', assets: {} }),
    );
    expect(() => assertPrepackNativeAssetsReady(root, { verifyManifest: true })).toThrow(
      /missing Darwin arm64 entry/,
    );
    const { manifest } = generateNativeAssets(root);
    const verified = generate(root, '--verify-manifest');
    expect(verified.exitCode, verified.output).toBe(0);

    const { arm64, x64 } = manifest.assets;
    writeFileSync(
      join(root, 'native-assets.json'),
      JSON.stringify({ ...manifest, assets: { arm64, x64: { ...x64, size: 1 } } }),
    );
    expect(() => assertPrepackNativeAssetsReady(root, { verifyManifest: true })).toThrow(
      /digest for Darwin x64 disagrees/,
    );
  });

  test('the package runs both checks and does not carry the record', () => {
    const { files, scripts } = z
      .object({ files: z.array(z.string()), scripts: z.record(z.string(), z.string()) })
      .parse(JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')));
    expect(scripts.prepack).toContain('generate-native-assets.ts --require-all');
    expect(scripts.prepack).toContain('generate-native-assets.ts --verify-manifest');
    expect(files.filter((path) => path.startsWith('native'))).toEqual([
      'native/*.node',
      'native-guard/owner_loss_guard.c',
      'native-guard/bin/*',
      'native-assets.json',
    ]);
  });
});
