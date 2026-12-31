/** Puts a signed program that is no app in its place. */
import { type InstalledProgram, placeProgram } from '../program-place';
import { MacosAppError } from './app-error';
import { verifyDeveloperIdArtifact } from './codesign-verify';
import {
  createDefaultMacosCommandRunner,
  type MacosCommandRunner,
  macosPathExists,
} from './runner';
import { ownTeamIdentifier, readMacosSignature } from './signature';

/** Options for {@link installMacosProgram}. */
export interface InstallMacosProgramOptions {
  /** Absolute path of the signed program. */
  readonly source: string;
  /** Absolute path it is started from. */
  readonly path: string;
  /** What it has to be signed as. */
  readonly identifier: string;
  /** The Team ID it has to be signed with. Default: the one this running program is signed with. */
  readonly teamIdentifier?: string;
  readonly runner?: MacosCommandRunner;
}

/** Refuses a file that the same developer did not sign. */
async function refuseStranger(
  path: string,
  teamIdentifier: string,
  runner: MacosCommandRunner,
): Promise<void> {
  const signature = await readMacosSignature(path, runner);
  if (signature.teamIdentifier === teamIdentifier) return;
  const { identifier } = signature;
  throw new MacosAppError(
    'FOREIGN_OWNER',
    `${path} is ${identifier ? `${identifier} of another developer` : 'an unsigned file'}, so it is not replaced`,
    identifier ? { owner: identifier } : {},
  );
}

/**
 * Installs or updates a signed program. The copy is checked before it takes the place, so a damaged or
 * foreign one changes nothing; a process that runs the previous build goes on with it. A file of
 * somebody else at `path` is not replaced: a command can have the same name. The guard that
 * `buildBunProgram({ guard: true })` put beside `source` is checked and comes along.
 */
export async function installMacosProgram(
  options: InstallMacosProgramOptions,
): Promise<InstalledProgram> {
  const { source, path, identifier } = options;
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  for (const [what, place] of Object.entries({ source, path }))
    if (!place.startsWith('/'))
      throw new MacosAppError(
        'INVALID_CONFIG',
        `installMacosProgram: ${what} must be an absolute path, got ${place}`,
      );
  if (!(await macosPathExists(source)))
    throw new MacosAppError('SOURCE_MISSING', `There is no program at ${source}`);
  const teamIdentifier = options.teamIdentifier ?? (await ownTeamIdentifier(runner));
  const hadProgram = await macosPathExists(path);
  if (hadProgram) await refuseStranger(path, teamIdentifier, runner);
  const buildAt = async (targetPath: string) => {
    const { cdHash } = await verifyDeveloperIdArtifact({
      ...{ targetPath, runner, requireHardenedRuntime: true, deep: false },
      ...{ expectedIdentifier: identifier, expectedTeamId: teamIdentifier },
    });
    return cdHash;
  };
  return placeProgram({
    ...{ source, path },
    async assertGuard(targetPath) {
      await verifyDeveloperIdArtifact({
        ...{ targetPath, runner, requireHardenedRuntime: true, deep: false },
        expectedTeamId: teamIdentifier,
      });
    },
    async isCurrent(copy) {
      const build = await buildAt(copy);
      // One of ours that does not pass is replaced, whatever is wrong with it.
      return hadProgram && (await buildAt(path).catch(() => undefined)) === build;
    },
  });
}
