/**
 * The program of a service as it was before an installation, for the way back. It may be large, so it is
 * kept by one more name of the same file: whatever installs it puts a new file in its place, as
 * `installProgram` and `installMacosProgram` do.
 */
import { link, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isNativeOwnerLossGuardBinary } from '../process/native-guard';
import { statOf } from './file-stat';
import { guardPathOf } from './program-guard';
import type { ServicePrograms } from './service-programs';

export interface KeptFiles {
  /** Whether the installation replaced any of them. */
  isChanged(): Promise<boolean>;
  /** Whether a program is one of what is kept. */
  holds(program: string): boolean;
  /** Puts back what was replaced; nothing happens a second time or after `forget`. */
  restore(): Promise<void>;
  forget(): Promise<void>;
}

export async function keepFiles(
  files: readonly string[],
  programs: ServicePrograms | undefined,
  /** Whether every name is the program already, when nothing puts another one there. */
  areNamed: () => Promise<boolean>,
): Promise<KeptFiles> {
  const names = (await programs?.standing()) ?? [];
  // Another name is a change of the file itself, and whoever reads the program then would see it.
  const replaceable =
    files.length === 0 && (await areNamed())
      ? []
      : [...names, ...files, ...files.map(guardPathOf)];
  const kept: { readonly path: string; readonly aside: string }[] = [];
  const isReplaced = async ({ path, aside }: (typeof kept)[number]) =>
    (await statOf(path))?.ino !== (await statOf(aside))?.ino;

  async function forget() {
    for (const { aside } of kept.splice(0)) await rm(aside, { force: true });
  }
  let isKept = true;
  try {
    for (const path of new Set(replaceable)) {
      if (!(await statOf(path))?.isFile()) continue;
      const aside = join(dirname(path), `.${basename(path)}.before`);
      // An installation that was cut off leaves its own, and the next one takes the place.
      await rm(aside, { force: true });
      await link(path, aside);
      kept.push({ path, aside });
    }
  } catch (error) {
    await forget();
    throw error;
  }
  const paths = new Set([...names, ...kept.map(({ path }) => path)]);
  // An installation may bring the first guard, and the program before it had none.
  const guardless = files.map(guardPathOf).filter((guard) => !paths.has(guard));

  return {
    holds: (program) => paths.has(program),

    async isChanged() {
      for (const each of kept) if (await isReplaced(each)) return true;
      return ((await programs?.standing()) ?? []).some((path) => !names.includes(path));
    },

    async restore() {
      if (!isKept) return;
      isKept = false;
      // Two names of one file: a rename would leave both.
      for (const each of kept.splice(0))
        if (await isReplaced(each)) await rename(each.aside, each.path);
        else await rm(each.aside);
      for (const guard of guardless)
        if (isNativeOwnerLossGuardBinary(guard)) await rm(guard);
      await programs?.removeOthers(names);
    },

    async forget() {
      isKept = false;
      await forget();
    },
  };
}
