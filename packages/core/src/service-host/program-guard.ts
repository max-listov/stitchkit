/**
 * The guard that stands beside a program, as `<program>-guard`: a small native file that ends a command
 * when the program is gone. Without it the program starts itself once more for every command, and one
 * compiled by Bun is a whole runtime. `runNativeCommand` finds the file by its name.
 */
import { readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { writeFileAtomic } from '../internal/atomic-file';
import {
  isNativeOwnerLossGuardBinary,
  nativeOwnerLossGuardBinaryPath,
} from '../process/native-guard';
import { BunProgramError } from './bun-program-error';
import { type PartSigning, signedPart } from './bun-program-parts';
import { statOf } from './file-stat';

/** Where the guard of a program stands. */
export const guardPathOf = (program: string) => `${program}-guard`;

/** The guard of this package for a system; a refusal when it has none. */
export function guardFor(platform: string, architecture: string): string {
  const shipped = nativeOwnerLossGuardBinaryPath(platform, architecture);
  if (shipped !== undefined) return shipped;
  throw new BunProgramError(
    'INVALID_CONFIG',
    `buildBunProgram: this StitchKit has no guard for ${platform}-${architecture}; leave \`guard\` out`,
  );
}

/** Puts the guard beside the program, for a Mac signed as `<identifier>.guard`. */
export async function placeGuard(
  shipped: string,
  program: string,
  signing: PartSigning | undefined,
): Promise<string> {
  const path = guardPathOf(program);
  const bytes = await readFile(shipped);
  const contents = signing
    ? await signedPart({ bytes, name: 'guard', suffix: '' }, signing)
    : bytes;
  await writeFileAtomic(path, contents, { mode: 0o755 });
  return path;
}

/**
 * Gives an installed program the guard that its source has, or takes away one its source has no more:
 * it would be the guard of another version. `true` when something changed. What is there and is no guard
 * stays, because somebody else put it there.
 */
export async function carryGuard(
  source: string,
  path: string,
  assertUsable: (guard: string) => Promise<void> = async () => undefined,
): Promise<boolean> {
  const from = guardPathOf(source);
  const to = guardPathOf(path);
  if (from === to) return false;
  const stands = (await statOf(to)) !== undefined;
  if (stands && !isNativeOwnerLossGuardBinary(to)) return false;
  if (!isNativeOwnerLossGuardBinary(from)) {
    if (stands) await rm(to);
    return stands;
  }
  const fresh = join(dirname(to), `.${basename(to)}.new`);
  try {
    // The copy is what is looked at and what takes the place, so nobody can change it in between.
    const contents = await readFile(from);
    await writeFileAtomic(fresh, contents, { mode: 0o755 });
    await assertUsable(fresh);
    if (stands && (await readFile(to)).equals(contents)) return false;
    await rename(fresh, to);
    return true;
  } finally {
    await rm(fresh, { force: true });
  }
}
