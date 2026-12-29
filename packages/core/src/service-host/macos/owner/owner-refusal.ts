import { AppError } from '../../../contract/errors';
import { type MacosOwnerErrorCode, macosOwnerErrors } from './owner-errors';

/** Says that the owner could not be asked, with the status that belongs to the code. */
export function ownerRefusal(
  code: MacosOwnerErrorCode,
  message: string,
  options: { hint?: string; cause?: unknown } = {},
): AppError<MacosOwnerErrorCode> {
  const { status, retryable } = macosOwnerErrors.definitions[code];
  return new AppError(code, { message, status, retryable, ...options });
}
