/** What launchd starts for a service, and what it is told about it. */
import { access, constants } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { SERVICE_PROGRAMS_VARIABLE } from '../../process/service-helper';
import { renderLaunchdPlist } from '../launchd-render';
import type { ServicePrograms } from '../service-programs';
import { MacosAppError } from './app-error';
import { signingIdentifierOf } from './codesign-verify';
import { readLauncherManifest, refusalOf } from './launcher-job';
import { isDroppedByLauncher } from './launcher-source';
import { type MacosCommandRunner, macosPathExists } from './runner';
import type { AnyMacosServiceOptions } from './service-options';
import { launcherOf, serviceAppPath } from './service-place';
import { launcherName, macosServicePrograms } from './service-programs';
import { modeOf } from './service-schedule';

const RESTART_PAUSE_SECONDS = 2;
/** Where the definition keeps `installation` of the options. */
export const INSTALLATION_VARIABLE = 'STITCHKIT_SERVICE_INSTALLATION';

export interface ServiceProgram {
  /** What launchd starts: the program itself, or the launcher that is given the program. */
  readonly path: string;
  readonly args: readonly string[];
  /** The program the launcher starts. */
  readonly launched?: string;
  /** The names of the program, for a service with `processes`. */
  readonly programs?: ServicePrograms;
  /** The programs outside the app that `install` may replace, besides their names. */
  readonly replaced: readonly string[];
  /** Whether the names are the program that stands there now. */
  isNamed?(): Promise<boolean>;
  /** Gives the names again to a program that was replaced since. */
  link?(): Promise<{ readonly state: string }>;
  /** Puts the program, or the app around it, in its place and says whether anything changed. */
  install(): Promise<{ readonly state: string }>;
}

/** launchd would only say that the service did not start. */
async function assertRuns(file: string): Promise<void> {
  await access(file, constants.X_OK).catch((cause) => {
    throw new MacosAppError('NOT_INSTALLED', `There is no program to run at ${file}`, {
      cause,
    });
  });
}

export function programOf(
  options: AnyMacosServiceOptions,
  home: string,
  runner: MacosCommandRunner,
  root?: string,
): ServiceProgram & { readonly app?: string } {
  const { label, bundle, program, processes, runAs, environment = {} } = options;
  const invalid = (message: string) => new MacosAppError('INVALID_CONFIG', message);
  const { args = [] } = program;
  const app =
    bundle &&
    serviceAppPath(
      { name: bundle.name, homeDirectory: home, machine: runAs !== undefined },
      root,
    );
  const inApp = (name: string) => join(app ?? '', 'Contents', 'MacOS', name);
  const placeApp = async () =>
    bundle && app ? bundle.install(app) : { state: 'current' };
  const dropped = Object.keys(environment).filter(isDroppedByLauncher);
  const assertPassedOn = () => {
    if (dropped.length > 0)
      throw invalid(`the launcher does not pass on ${dropped.join(', ')}`);
  };
  /** The launcher would refuse the job, and launchd would only say that the service ended. */
  const assertStarts = async (launcher: string, ours: boolean) => {
    if (ours) await assertRuns(launcher);
    else if (!(await macosPathExists(launcher))) return;
    const manifest = await readLauncherManifest(launcher);
    if (ours && !manifest?.programs)
      throw invalid(
        `${launcher} does not say which program and which commands it starts: any program could run others with the rights of the app; build it again with this version of StitchKit`,
      );
    const refusal =
      manifest &&
      refusalOf(manifest, {
        args,
        environment: Object.keys(environment),
        workingDirectory: options.workingDirectory,
        home,
      });
    if (refusal !== undefined) throw invalid(refusal);
  };
  /** The same for the program, once it stands in its place; a refusal brings the one before back. */
  const assertIsProgramOf = async (launcher: string, file: string) => {
    const programs = (await readLauncherManifest(launcher))?.programs ?? [];
    const identifier = await signingIdentifierOf(file, runner);
    if (identifier === null || !programs.includes(identifier))
      throw invalid(
        `the launcher of the app starts a program signed as ${programs.join(' or ')}, and ${file} is ${identifier === null ? 'not signed' : `signed as ${identifier}`}: name it in \`programIdentifiers\` when the app is built`,
      );
  };
  if (processes && !app)
    throw invalid('processes is for a service with `bundle`: its launcher starts them');
  if (processes && app) {
    if ('executable' in program)
      throw invalid(
        'with processes the program stands outside the app: macOS would take it for the app; give program.path or program.install',
      );
    assertPassedOn();
    const launcher = inApp(launcherName(processes.product));
    const programs = macosServicePrograms(
      join(dirname(app), `${label}.programs`),
      processes,
    );
    const source = program.path ?? programs.service;
    if (!isAbsolute(source)) throw invalid('program.path must be absolute');
    const link = async () => {
      await assertRuns(source);
      return programs.place(source);
    };
    return {
      isNamed: () => programs.areOf(source),
      ...{ app, programs, link, path: launcher, launched: programs.service },
      args: [programs.service, ...args],
      replaced: program.path !== undefined && program.install ? [program.path] : [],
      async install() {
        // The app first: without its launcher the program would stand there for nothing.
        const around = await placeApp();
        await assertStarts(launcher, true);
        const placed = (await program.install?.(source)) ?? { state: 'current' };
        await assertRuns(source);
        await assertIsProgramOf(launcher, source);
        const linked = await link();
        return (
          [placed, around, linked].find(({ state }) => state !== 'current') ?? around
        );
      },
    };
  }
  if ('executable' in program) {
    if (!app)
      throw invalid('program.executable is a file of `bundle`, which is not given');
    const path = inApp(program.executable);
    if (dirname(path) !== dirname(inApp('program')))
      throw invalid('program.executable must be a file name');
    return {
      ...{ path, args, app, replaced: [] },
      async install() {
        const around = await placeApp();
        await assertStarts(path, false);
        return around;
      },
    };
  }
  const { path } = program;
  if (path === undefined)
    throw invalid(
      'program.install without program.path is for a service with `processes`',
    );
  if (!isAbsolute(path)) throw invalid('program.path must be absolute');
  if (bundle) assertPassedOn();
  return {
    path: bundle ? inApp(launcherOf(bundle.name)) : path,
    args: bundle ? [path, ...args] : args,
    ...(app && { app, launched: path }),
    replaced: program.install ? [path] : [],
    async install() {
      // The app first: its launcher may refuse the job, and the program is then left alone.
      const around = await placeApp();
      if (bundle) await assertStarts(inApp(launcherOf(bundle.name)), true);
      const placed = (await program.install?.()) ?? { state: 'current' };
      await assertRuns(path);
      if (bundle) await assertIsProgramOf(inApp(launcherOf(bundle.name)), path);
      return placed.state === 'current' ? around : placed;
    },
  };
}

/** What launchd is told about the service. */
export function definitionOf(
  options: AnyMacosServiceOptions,
  program: ServiceProgram,
  { home, exitTimeoutSeconds }: { home: string; exitTimeoutSeconds: number },
): string {
  const { label, logPath } = options;
  const { schedule } = modeOf(options);
  const associatedApp = options.associatedApp ?? options.bundle?.identifier;
  return renderLaunchdPlist({
    label,
    programArguments: [program.path, ...program.args],
    workingDirectory: options.workingDirectory ?? (program.programs ? '/' : home),
    environmentVariables: {
      HOME: home,
      ...options.environment,
      ...(program.programs && { [SERVICE_PROGRAMS_VARIABLE]: program.programs.prefix }),
      ...(options.installation !== undefined && {
        [INSTALLATION_VARIABLE]: options.installation,
      }),
    },
    ...(schedule
      ? {
          ...{ keepAlive: false, runAtLoad: schedule.atLoad ?? false },
          startInterval: schedule.everySeconds,
        }
      : { keepAlive: true, runAtLoad: true }),
    standardOutPath: logPath,
    standardErrorPath: logPath,
    throttleInterval: RESTART_PAUSE_SECONDS,
    exitTimeoutSec: exitTimeoutSeconds,
    ...(options.runAs !== undefined && { userName: options.runAs }),
    ...(options.umask !== undefined && { umask: options.umask }),
    ...(options.processType !== undefined && { processType: options.processType }),
    ...(associatedApp !== undefined && { associatedBundleIdentifiers: [associatedApp] }),
  });
}
