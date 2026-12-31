/** A service that launchd starts from time to time: it runs, ends and has no process until the next time. */
import { isPositiveSafeInteger } from '../../internal/positive-integer';
import { inspectLaunchdJob, replaceLaunchdJob } from '../launchd';
import { LaunchdJobError } from '../launchd-render';
import { MacosAppError } from './app-error';
import type {
  AnyMacosServiceOptions,
  MacosServiceOptions,
  MacosServiceSchedule,
} from './service-options';

/** The schedule of a service, and `ready` of one that runs all the time; one of them is always there. */
export function modeOf(options: AnyMacosServiceOptions):
  | { readonly schedule: MacosServiceSchedule; readonly ready?: undefined }
  | {
      readonly schedule?: undefined;
      readonly ready: MacosServiceOptions['ready'];
      readonly readyTimeoutMs?: number;
    } {
  if (!('schedule' in options)) return options;
  const { schedule } = options;
  const invalid = (message: string) => new MacosAppError('INVALID_CONFIG', message);
  if ('ready' in options || 'readyTimeoutMs' in options)
    throw invalid('a service with `schedule` has no process to ask: leave `ready` out');
  if (!isPositiveSafeInteger(schedule.everySeconds))
    throw invalid(
      `schedule.everySeconds is a whole number of seconds, not ${schedule.everySeconds}`,
    );
  return { schedule };
}

/** Whether a definition is one of a service with a schedule. */
export const isScheduled = (definition: string) =>
  definition.includes('<key>StartInterval</key>');

/** Has launchd load a definition with a schedule. It may start the program much later, so nobody waits for that. */
export const loadScheduled = (options: Parameters<typeof replaceLaunchdJob>[0]) =>
  replaceLaunchdJob(options, async (label, domain, expectedProgram) => {
    const { adapter } = options;
    const job = await inspectLaunchdJob({ label, domain, ...(adapter && { adapter }) });
    if (!job.loaded)
      throw new LaunchdJobError(
        'COMMAND_FAILED',
        `launchd did not keep the job ${label}`,
      );
    if (job.program !== expectedProgram)
      throw new LaunchdJobError(
        'PROGRAM_MISMATCH',
        `Loaded launchd program mismatch for ${label}: expected ${expectedProgram}, observed ${job.program ?? 'none'}`,
      );
  });
