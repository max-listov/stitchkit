/** Lets the person at the terminal read why macOS, launchd or systemd refused. */
import { AppError } from '../contract/errors';
import { LaunchdJobError, type LaunchdJobErrorCode } from './launchd-render';
import { MacosAppError, type MacosAppErrorCode } from './macos/app-error';
import {
  MacosBundleInstallError,
  type MacosBundleInstallErrorCode,
} from './macos/bundle-staging';
import { MacosCodesignError, type MacosCodesignErrorCode } from './macos/codesign';
import { SystemdUnitError, type SystemdUnitErrorCode } from './systemd-render-shared';

/** Why the system did not install, start or remove a service or an app. */
export type HostRefusalCode =
  | LaunchdJobErrorCode
  | MacosAppErrorCode
  | MacosBundleInstallErrorCode
  | MacosCodesignErrorCode
  | SystemdUnitErrorCode;

/** Everything a call of a service or an app fails with. */
const isRefusal = (error: unknown) =>
  error instanceof MacosAppError ||
  error instanceof SystemdUnitError ||
  error instanceof MacosCodesignError ||
  error instanceof MacosBundleInstallError ||
  error instanceof LaunchdJobError;

/** What the person can do about a refusal, by its code: `{ NOT_INSTALLED: 'Run: home install' }`. */
export type HostRefusalHints = Readonly<Partial<Record<HostRefusalCode, string>>>;

/** The others say that something stands in the way, which the person can change. */
const STATUS: Partial<Record<HostRefusalCode, number>> = {
  COMMAND_FAILED: 500,
  NOT_READY: 503,
};

/** Whether the service from before runs again, where there was one. */
function wayBackOf(error: unknown): { readonly earlierIsBack?: boolean } {
  const earlierIsBack =
    error instanceof MacosAppError
      ? error.earlierIsBack
      : error instanceof SystemdUnitError && error.code === 'NOT_READY'
        ? error.rolledBack || undefined
        : undefined;
  return earlierIsBack === undefined ? {} : { earlierIsBack };
}

/**
 * Runs a command that changes the service or the app of this machine, such as
 * `() => service.install()`, and makes a refusal of the system an `AppError` with its code, its words
 * and the next step. The CLI hides the text of every other error, because it may not be meant for the
 * caller. These are: whoever runs such a command owns the machine. Do not wrap a handler that someone else
 * can call.
 */
export async function explainHostRefusal<Result>(
  work: () => Promise<Result>,
  hints: HostRefusalHints = {},
): Promise<Result> {
  try {
    return await work();
  } catch (cause) {
    if (!isRefusal(cause)) throw cause;
    const { code, message } = cause;
    const owner = cause instanceof MacosAppError ? cause.owner : undefined;
    const hint = hints[code];
    throw new AppError(code, {
      ...{ message, cause, status: STATUS[code] ?? 409 },
      details: {
        message,
        ...wayBackOf(cause),
        ...(owner !== undefined && { owner }),
      },
      ...(hint !== undefined && { hint }),
    });
  }
}
