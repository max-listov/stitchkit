/**
 * The build of a service as it was before an installation, for the way back. Its programs are kept as
 * everywhere; the app is copied, because macOS may name a file with two names by either, and the rights
 * of the service belong to the app at its own path.
 */
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { errnoOf } from '../../internal/errno';
import { statOf } from '../file-stat';
import { type KeptFiles, keepFiles } from '../kept-files';
import { DITTO_PATH, runOrRefuse } from './app-command';
import { type MacosCommandRunner, macosPathExists } from './runner';
import type { ServiceProgram } from './service-definition';
import type { MacosServiceOptions } from './service-options';

/** Another value after anything in the app was written or replaced. */
async function printOf(app: string): Promise<string> {
  const found = await readdir(app, { recursive: true }).catch((error: unknown) => {
    if (errnoOf(error) === 'ENOENT') return [];
    throw error;
  });
  const lines = await Promise.all(
    ['', ...found.sort()].map(async (name) => {
      const file = await statOf(join(app, name));
      return `${name}:${file?.ino}:${file?.size}:${file?.mtimeMs}`;
    }),
  );
  return lines.join('\n');
}

const besideOf = (app: string, label: string) => join(dirname(app), `.before-${label}`);

/** Removes the copy that a killed installation left. */
export const forgetKeptApp = (app: string, label: string) =>
  rm(besideOf(app, label), { recursive: true, force: true });

export async function keepBuild({
  app,
  files,
  options: { label, program },
  source: { programs, isNamed },
  removeApp,
  runner,
}: {
  /** The place of the app, when the installation may replace it. */
  readonly app: string | undefined;
  /** Programs outside it that the installation may replace. */
  readonly files: readonly string[];
  /** Its label too: several services may stand in one app. */
  readonly options: Pick<MacosServiceOptions, 'label' | 'program'>;
  readonly source: Pick<ServiceProgram, 'programs' | 'isNamed'>;
  /** Removes an app that was not there before. */
  readonly removeApp: (path: string) => Promise<unknown>;
  readonly runner: MacosCommandRunner;
}): Promise<KeptFiles> {
  const installs = 'install' in program && program.install !== undefined;
  const areNamed = async () => !installs && ((await isNamed?.()) ?? true);
  const kept = await keepFiles(files, programs, areNamed);
  if (app === undefined) return kept;
  const before = await printOf(app);
  const directory = besideOf(app, label);
  const copy = (await macosPathExists(app)) ? join(directory, basename(app)) : undefined;
  const isAppChanged = async () => (await printOf(app)) !== before;
  let isKept = true;

  async function forget() {
    isKept = false;
    await kept.forget();
    await rm(directory, { recursive: true, force: true });
  }

  try {
    if (copy) {
      // An installation that was cut off leaves its copy, and the next one takes the place.
      await rm(directory, { recursive: true, force: true });
      await mkdir(directory, { mode: 0o700 });
      await runOrRefuse(runner, DITTO_PATH, [app, copy]);
    }
  } catch (error) {
    await forget();
    throw error;
  }

  return {
    forget,
    holds: (program) => kept.holds(program) || program.startsWith(`${app}/`),
    isChanged: async () => (await isAppChanged()) || kept.isChanged(),

    async restore() {
      if (!isKept) return;
      isKept = false;
      await kept.restore();
      if (!(await isAppChanged())) return;
      if (!copy) await removeApp(app);
      else {
        if (await macosPathExists(app)) await rename(app, join(directory, 'failed.app'));
        await rename(copy, app);
      }
    },
  };
}
