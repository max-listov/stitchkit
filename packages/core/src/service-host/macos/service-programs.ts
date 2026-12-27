/**
 * The names of the processes of a service on a Mac. All of them stand outside the app of the service:
 * macOS takes a program inside an app for the app, whatever it is signed as.
 */
import { processName, processNames, type ServiceProcesses } from '../process-names';
import { type ServicePrograms, serviceProgramsIn } from '../service-programs';
import { MacosAppError } from './app-error';

const IN_AN_APP = /\.app\/Contents\//i;

const invalid = (message: string, cause?: unknown) =>
  new MacosAppError('INVALID_CONFIG', message, { cause });

/** What the launcher of a product is called. */
export const launcherName = (product: string) =>
  processName(product, 'launcher', invalid);

export function macosServicePrograms(
  directory: string,
  processes: ServiceProcesses,
): ServicePrograms {
  if (processNames(processes, invalid).names.has(launcherName(processes.product)))
    throw invalid('launcher is the name of the launcher');
  return serviceProgramsIn({
    ...{ directory, invalid, processes },
    assertUsable(file) {
      // Every name of a file is the file: macOS may find the one in the app and take the process for it.
      if (IN_AN_APP.test(file))
        throw invalid(
          `${file} is inside an app, and whoever starts it has the rights of that app; put the program outside`,
        );
    },
  });
}
