import { AppError, STITCH_ERROR_STATUS } from '../../contract/errors';
import { type ToolFailure, toolResultFromError } from '../execute-result';
import { didYouMean, nearestNames } from './nearest-name';

/** One refusal for direct dispatch and a known, unavailable --wait target. */
export function unavailableCommand(reason: string): ToolFailure {
  return toolResultFromError(
    new AppError('CLI_COMMAND_UNAVAILABLE', {
      message: reason,
      status: STITCH_ERROR_STATUS.CLI_COMMAND_UNAVAILABLE,
      retryable: false,
    }),
  );
}

/**
 * One refusal for a name no command answers to, on the command line and in process. It names the
 * nearest of the commands that can be called; `next` is what the caller can do besides.
 */
export function unknownCliCommand(
  command: string,
  callable: Iterable<string>,
  next?: string,
): ToolFailure & {
  readonly details: Readonly<Record<string, unknown>> & { readonly message: string };
} {
  const nearest = nearestNames(command, callable);
  const hint = [
    ...(nearest.length > 0 ? [didYouMean(nearest)] : []),
    ...(next === undefined ? [] : [next]),
  ].join(' ');
  return {
    ok: false,
    code: 'UNKNOWN_OPERATION',
    details: {
      message: `Unknown command "${command}"`,
      operation: command,
      ...(nearest.length > 0 && { didYouMean: nearest }),
    },
    ...(hint !== '' && { hint }),
  };
}
