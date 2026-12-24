/** What launchd starts for a service, and what it is told about it. */
import { access, constants } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { renderLaunchdPlist } from '../launchd-render';
import { MacosAppError } from './app-error';
import { isDroppedByLauncher } from './launcher-source';
import type { MacosServiceOptions } from './service-options';
import { launcherOf, serviceAppPath } from './service-place';

const RESTART_PAUSE_SECONDS = 2;
/** Where the definition keeps {@link MacosServiceOptions.installation}. */
export const INSTALLATION_VARIABLE = 'STITCHKIT_SERVICE_INSTALLATION';

export interface ServiceProgram {
  /** What launchd starts: the program itself, or the launcher that is given the program. */
  readonly path: string;
  readonly args: readonly string[];
  /** The program the launcher starts. */
  readonly launched?: string;
  /** Puts the program, or the app around it, in its place and says whether anything changed. */
  install(): Promise<{ readonly state: string }>;
}

export function programOf(
  { bundle, program, runAs, environment = {} }: MacosServiceOptions,
  home: string,
  root?: string,
): ServiceProgram & { readonly app?: string } {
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
  if ('executable' in program) {
    if (!app)
      throw invalid('program.executable is a file of `bundle`, which is not given');
    const path = inApp(program.executable);
    if (dirname(path) !== dirname(inApp('program')))
      throw invalid('program.executable must be a file name');
    return { path, args, app, install: placeApp };
  }
  const { path } = program;
  if (!isAbsolute(path)) throw invalid('program.path must be absolute');
  const dropped = Object.keys(environment).filter(isDroppedByLauncher);
  if (bundle && dropped.length > 0)
    throw invalid(`the launcher does not pass on ${dropped.join(', ')}`);
  return {
    path: bundle ? inApp(launcherOf(bundle.name)) : path,
    args: bundle ? [path, ...args] : args,
    ...(app && { app, launched: path }),
    async install() {
      const placed = (await program.install?.()) ?? { state: 'current' };
      const around = await placeApp();
      for (const file of [path, ...(bundle ? [inApp(launcherOf(bundle.name))] : [])]) {
        // launchd would only say that the service did not start.
        await access(file, constants.X_OK).catch((cause) => {
          throw new MacosAppError(
            'NOT_INSTALLED',
            `There is no program to run at ${file}`,
            { cause },
          );
        });
      }
      return placed.state === 'current' ? around : placed;
    },
  };
}

/** What launchd is told about the service. */
export function definitionOf(
  options: MacosServiceOptions,
  program: ServiceProgram,
  { home, exitTimeoutSeconds }: { home: string; exitTimeoutSeconds: number },
): string {
  const { label, logPath } = options;
  const associatedApp = options.associatedApp ?? options.bundle?.identifier;
  return renderLaunchdPlist({
    label,
    programArguments: [program.path, ...program.args],
    workingDirectory: options.workingDirectory ?? home,
    environmentVariables: {
      HOME: home,
      ...options.environment,
      ...(options.installation !== undefined && {
        [INSTALLATION_VARIABLE]: options.installation,
      }),
    },
    keepAlive: true,
    runAtLoad: true,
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
