/**
 * Where the app of a service stands, which earlier places were its own, and who else uses it.
 *
 * The app is for macOS, which reads the name and the rights of the service from it, and not for the
 * person. Spotlight and the list of apps show whatever stands in an Applications folder, also an
 * app marked as a background one, so it stands in a hidden directory.
 */
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { errnoOf } from '../../internal/errno';
import { PS_PATH } from '../../internal/process-identity';
import { programFileName } from './app-build';
import { MacosAppError } from './app-error';
import { uninstallMacosApp } from './app-install';
import { MacosCodesignError } from './codesign';
import { verifyDeveloperIdArtifact, verifySignedBundle } from './codesign-verify';
import {
  CODESIGN_PATH,
  type MacosCommandRunner,
  macosPathExists,
  OSASCRIPT_PATH,
} from './runner';
import { machineAppDirectory } from './service-scope';

const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

/** The name of a service's app, by the name of its product: `Home Service`. */
export const macosServiceAppName = (name: string) => `${name} Service`;

/** Where {@link createMacosService} keeps the app of a service. */
export function macosServiceAppPath(options: {
  /** The name of the product, as in the name of its own app: `Home`. */
  readonly name: string;
  /** Absolute path of the home directory. Default: the one of the current user. */
  readonly homeDirectory?: string;
  /** For a service with `runAs`: the place only root can write, instead of a home directory. */
  readonly machine?: boolean;
}): string {
  return serviceAppPath(options);
}

export function serviceAppPath(
  options: Parameters<typeof macosServiceAppPath>[0],
  root?: string,
): string {
  const { name, homeDirectory = homedir(), machine = false } = options;
  if (!APP_NAME.test(name) || name.endsWith(' '))
    throw new MacosAppError(
      'INVALID_CONFIG',
      `the name of a service must be a plain file name, got ${JSON.stringify(name)}`,
    );
  const app = `${macosServiceAppName(name)}.app`;
  return machine
    ? join(machineAppDirectory(root), app)
    : join(homeDirectory, '.local', 'libexec', app);
}

/** The launcher in the app of a service, as `buildMacosApp` names it. */
export const launcherOf = (name: string) => programFileName(macosServiceAppName(name));

/** The app a program is the main one of. */
function appAround(program: string): string | undefined {
  return /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(program)?.[1];
}

/** Paths of the apps macOS knows by a bundle identifier, wherever they stand. */
export async function findRegisteredApps(options: {
  readonly bundleIdentifier: string;
  readonly runner: MacosCommandRunner;
}): Promise<string[]> {
  const ask =
    "ObjC.import('AppKit');function run(a){return JSON.stringify(ObjC.deepUnwrap($.NSWorkspace.sharedWorkspace.URLsForApplicationsWithBundleIdentifier(a[0]).valueForKey('path')))}";
  const { exitCode, stdout, stderr } = await options.runner.runCommand(OSASCRIPT_PATH, [
    '-l',
    'JavaScript',
    '-e',
    ask,
    options.bundleIdentifier,
  ]);
  const paths = z.array(z.string()).safeParse(exitCode === 0 ? jsonOf(stdout) : null);
  if (!paths.success)
    throw new MacosAppError(
      'COMMAND_FAILED',
      `macOS did not say where ${options.bundleIdentifier} stands: ${stderr.trim() || stdout.trim()}`,
    );
  return paths.data;
}

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function isIntact(target: string, runner: MacosCommandRunner): Promise<boolean> {
  return (await runner.runCommand(CODESIGN_PATH, ['--verify', target])).exitCode === 0;
}

/**
 * Whether a process still runs what stands at `path`. macOS checks a running process against its
 * file, so one whose file was replaced no longer passes.
 */
export async function runsStandingBuild(
  pid: number,
  path: string,
  runner: MacosCommandRunner,
): Promise<boolean> {
  // An unsigned file says nothing about the process either.
  return (await isIntact(String(pid), runner)) || !(await isIntact(path, runner));
}

/** The processes a process has started. */
export async function childrenOf(
  pid: number,
  runner: MacosCommandRunner,
): Promise<number[]> {
  const { stdout } = await runner.runCommand(PS_PATH, ['-axo', 'pid=,ppid=']);
  return stdout.split('\n').flatMap((line) => {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    return child !== undefined && parent === pid ? [child] : [];
  });
}

/** An earlier place of the same service. */
export interface EarlierPlace {
  readonly program: string;
  /** Its app, when that is the service's own and is removed after the move. */
  readonly app: string | undefined;
}

/** What is asked about the places of one service. */
export interface ServicePlaces {
  /** The earlier place a program belongs to; `undefined` for one of somebody else. */
  earlier(program: string): Promise<EarlierPlace | undefined>;
  /** Removes an app of the service unless another launchd job runs from it. */
  removeApp(path: string): Promise<boolean>;
  /** Removes the apps of the service that stand in an Applications folder. */
  removeEarlierApps(earlier: EarlierPlace | undefined): Promise<void>;
}

export function createServicePlaces(options: {
  readonly app: string;
  readonly identifier: string;
  readonly teamIdentifier: () => Promise<string>;
  /** Without a `teamIdentifier` the program is of the developer of the service. */
  readonly movedFrom: readonly {
    readonly path: string;
    readonly teamIdentifier?: string;
  }[];
  readonly home: string;
  /** The definition of this service; the others beside it are of other jobs. */
  readonly plistPath: string;
  readonly runner: MacosCommandRunner;
}): ServicePlaces {
  const { app, identifier, movedFrom, home, plistPath, runner } = options;

  /** Whether an app carries the identifier of the service and the signature of its developer. */
  async function isOwnApp(path: string): Promise<boolean> {
    if (!(await macosPathExists(path))) return false;
    try {
      await verifySignedBundle({
        bundlePath: path,
        expectedBundleId: identifier,
        expectedTeamId: await options.teamIdentifier(),
        requireHardenedRuntime: false,
        runner,
      });
      return true;
    } catch (error) {
      if (error instanceof MacosCodesignError && error.code === 'VERIFICATION_FAILED')
        return false;
      throw error;
    }
  }

  /** Whether another job of this account runs a program of the app. */
  async function isUsedByOthers(path: string): Promise<boolean> {
    const directory = dirname(plistPath);
    const names = await readdir(directory).catch((error: unknown) => {
      if (errnoOf(error) === 'ENOENT') return [];
      throw error;
    });
    const inside = `${path}/`;
    const written = inside.replaceAll('&', '&amp;');
    for (const name of names) {
      if (!name.endsWith('.plist') || name === basename(plistPath)) continue;
      const text = await readFile(join(directory, name), 'latin1');
      const bytes = (value: string) => Buffer.from(value).toString('latin1');
      if (text.includes(bytes(inside)) || text.includes(bytes(written))) return true;
    }
    return false;
  }

  const removeApp = async (path: string) =>
    !(await isUsedByOthers(path)) &&
    (await uninstallMacosApp({
      bundlePath: path,
      bundleIdentifier: identifier,
      runner,
    }));

  return {
    removeApp,

    async earlier(program) {
      const around = appAround(program);
      if (around !== undefined && (await isOwnApp(around)))
        return { program, app: around };
      const named = movedFrom.find(({ path }) => path === program);
      if (!named) return undefined;
      // The app of the person, or a file: named by the caller, and it stays. A program that is gone
      // has nothing to show, and nothing to lose either.
      if (await macosPathExists(program)) {
        try {
          await verifyDeveloperIdArtifact({
            targetPath: around ?? program,
            expectedTeamId: named.teamIdentifier ?? (await options.teamIdentifier()),
            requireHardenedRuntime: false,
            deep: false,
            runner,
          });
        } catch (error) {
          if (error instanceof MacosCodesignError && error.code === 'VERIFICATION_FAILED')
            return undefined;
          throw error;
        }
      }
      return { program, app: undefined };
    },

    async removeEarlierApps(earlier) {
      const folders = ['/Applications', join(home, 'Applications')];
      // A move that was cut off leaves its app under a name only macOS still knows.
      const known = await findRegisteredApps({
        bundleIdentifier: identifier,
        runner,
      }).catch(() => []);
      const found = new Set([
        ...(earlier?.app === undefined ? [] : [earlier.app]),
        ...folders.map((folder) => join(folder, basename(app))),
        ...known.filter((path) => folders.includes(dirname(path))),
      ]);
      found.delete(app);
      for (const path of found) if (await isOwnApp(path)) await removeApp(path);
    },
  };
}
