/** What `buildBunProgram` puts into a program beside its code: native addons and files. */
import {
  constants,
  cp,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { embedNative } from '../files/native-packaging';
import type { NativePackagingPlugin } from '../files/native-packaging-plugin';
import { writeFileAtomic } from '../internal/atomic-file';
import type { ProgramParts } from '../internal/bun-compile';
import { computeSha256Hex } from './artifact-manifest';
import { BunProgramError } from './bun-program-error';
import { signBundle } from './macos/codesign';
import { verifyDeveloperIdArtifact } from './macos/codesign-verify';
import type { MacosCommandRunner } from './macos/runner';

/** What StitchKit itself needs on a Mac is a native addon, and one file has to hold it. */
export function nativePlugins(architecture: string): {
  readonly addons: ReadonlyMap<string, Uint8Array>;
  readonly plugins: readonly NativePackagingPlugin[];
} {
  const { result, addons } = embedNative({
    platform: 'darwin',
    architecture,
    delivery: 'embedded',
  });
  if (result.state === 'ready') return { addons, plugins: [result.plugin] };
  throw new BunProgramError(
    'INVALID_CONFIG',
    `buildBunProgram: the native addon of StitchKit cannot be used (${result.code})`,
  );
}

/** The first bytes of a program or a library of macOS: for one processor, and for several. */
const MACH_O = ['cffaedfe', 'cafebabe', 'cafebabf'];

/** With what a part of a program is signed, and where the signed one stays. */
export interface PartSigning {
  readonly identifier: string;
  readonly identity: string;
  /** Absolute path of the directory the signed ones stay in. */
  readonly kept: string;
  readonly runner: MacosCommandRunner;
  readonly timestamp?: boolean | undefined;
  readonly work: string;
}

/**
 * A part signed like the program, under the identifier of the program with a name of its own.
 *
 * A signature has its time in it, so a part that is signed again makes another program of the same code,
 * and an installation would start the service again for nothing. The signed one is kept apart from the
 * program, whose directory is what somebody releases, and taken while it is in order.
 */
export async function signedPart(
  part: { readonly bytes: Uint8Array; readonly name: string; readonly suffix: string },
  { identifier, identity, kept, runner, timestamp, work }: PartSigning,
): Promise<Buffer> {
  const { bytes, name, suffix } = part;
  const as = `${identifier}.${name}`;
  const digest = computeSha256Hex(
    [as, identity, timestamp !== false, computeSha256Hex(bytes)].join('\0'),
  );
  const signedOnce = join(kept, `${digest}${suffix}`);
  const isInOrder = await verifyDeveloperIdArtifact({
    ...{ targetPath: signedOnce, expectedIdentifier: as, runner },
    ...{ requireHardenedRuntime: true, deep: false },
  }).then(
    () => true,
    () => false,
  );
  if (!isInOrder) {
    // Two files of one name in different folders have the same `as`, and never the same digest.
    const file = join(work, `${digest}-${name}${suffix}`);
    await writeFile(file, bytes);
    await signBundle({
      ...{ bundlePath: file, identifier: as, identity, runner },
      ...(timestamp !== undefined && { timestamp }),
    });
    // The directory may be on another volume, where a file cannot be renamed to.
    await mkdir(kept, { recursive: true, mode: 0o700 });
    await writeFileAtomic(signedOnce, await readFile(file), { mode: 0o600 });
  }
  return readFile(signedOnce);
}

/**
 * Signs every addon like the program that holds it. The hardened runtime loads only what the same
 * developer signed, and Bun loads an addon from the folder for temporary files, so this is also what
 * keeps a replaced one out. An addon for another system is left as it is.
 */
export function signedAddons({
  addons,
  ...signing
}: PartSigning & {
  /** Bytes that were checked already, by path; any other addon is read. */
  readonly addons: ReadonlyMap<string, Uint8Array>;
}): ProgramParts['plugins'][number] {
  return {
    name: 'stitchkit-signed-addons',
    setup(build) {
      build.onLoad({ filter: /\.node$/ }, async ({ path }) => {
        const bytes = addons.get(path) ?? (await readFile(path));
        const start = Buffer.from(bytes.subarray(0, 4)).toString('hex');
        if (!MACH_O.includes(start)) return undefined;
        const name = basename(path, '.node').replaceAll(/[^A-Za-z0-9._-]/g, '-');
        const part = { bytes, name, suffix: '.node' };
        return { contents: await signedPart(part, signing), loader: 'napi' };
      });
    },
  };
}

/**
 * Lays the files out under the names the program will know them by. Answers what to embed, and where
 * each file came from: a directory given is every file in it.
 */
export async function stageFiles(
  files: Readonly<Record<string, string>>,
  { directory, program }: { readonly directory: string; readonly program: string },
): Promise<{ readonly assets: string[]; readonly sources: string[] }> {
  await mkdir(directory);
  const sources: string[] = [];
  for (const [name, path] of Object.entries(files)) {
    if (name.split('/').some((part) => part === '' || part === '.' || part === '..'))
      throw new BunProgramError(
        'INVALID_CONFIG',
        `buildBunProgram: a file is called by a relative path, got ${JSON.stringify(name)}`,
      );
    // Bun gives the code of the program that name beside the files.
    if (name.split('/')[0] === program)
      throw new BunProgramError(
        'INVALID_CONFIG',
        `buildBunProgram: ${program} is the name of the program itself, so no file or directory in it is called that, got ${name}`,
      );
    if (!isAbsolute(path))
      throw new BunProgramError(
        'INVALID_CONFIG',
        `buildBunProgram: files holds absolute paths, got ${path} for ${name}`,
      );
    const place = join(directory, name);
    await mkdir(dirname(place), { recursive: true });
    await cp(path, place, {
      ...{ recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE },
    });
    if (!(await stat(place)).isDirectory()) sources.push(path);
    else
      for (const file of await readdir(place, { recursive: true, withFileTypes: true }))
        if (file.isFile())
          sources.push(join(path, relative(place, join(file.parentPath, file.name))));
  }
  const assets = (await readdir(directory)).map((name) => join(directory, name));
  return { assets, sources };
}
