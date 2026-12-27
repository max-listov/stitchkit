import { AppError } from '../../../contract/errors';
import { type MacosWindowErrorCode, macosWindowErrors } from './window-errors';

/** A refusal as it is declared, with its cause: a factory of the vocabulary takes none. */
export function windowRefusal(
  code: MacosWindowErrorCode,
  message: string,
  options: { hint?: string; cause?: unknown } = {},
): AppError<MacosWindowErrorCode> {
  const { status, retryable } = macosWindowErrors.definitions[code];
  return new AppError(code, { message, status, retryable, ...options });
}
