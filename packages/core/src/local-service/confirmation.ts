import type { z } from 'zod';
import {
  CONFIRMATION_HEADER,
  CONFIRMATION_REQUIRED,
  type ConfirmationDetailsSchema,
} from '../contract/confirmation';
import { AppError } from '../contract/errors';

/**
 * Refuses a call until a person has confirmed it: `409 CONFIRMATION_REQUIRED` with the reasons. Call
 * it before anything is changed. Without reasons there is nothing to confirm, and the call goes on. A
 * call of a tool has no request, so nobody can have confirmed it.
 *
 * It asks the interface to ask, and proves nothing: a program that may make the call can also send
 * the confirmation. Decide who may call with `verifyPeerApp` or a key.
 */
export function requireConfirmation(
  request: Request | undefined,
  reasons: readonly string[],
): void {
  if (reasons.length === 0 || request?.headers.get(CONFIRMATION_HEADER) === 'yes') return;
  const details: z.input<typeof ConfirmationDetailsSchema> = { reasons: [...reasons] };
  throw new AppError(CONFIRMATION_REQUIRED, {
    message: `This needs a confirmation: ${reasons.join('; ')}`,
    retryable: false,
    details,
  });
}
