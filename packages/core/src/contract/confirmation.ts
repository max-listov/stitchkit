import { z } from 'zod';
import { AppError } from './errors';

/** The code of a call that is carried out only after a person confirmed it. */
export const CONFIRMATION_REQUIRED = 'CONFIRMATION_REQUIRED';

/** The request header that carries the confirmation of a person. */
export const CONFIRMATION_HEADER = 'x-stitchkit-confirmed';

/** What the person has to know before confirming: the `details` of the refusal. */
export const ConfirmationDetailsSchema = z.object({
  reasons: z.array(z.string()).min(1),
});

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
  throw confirmationRequired(reasons);
}

/** The refusal itself, for a call that carries its confirmation in another place than the header. */
export function confirmationRequired(reasons: readonly string[]): AppError {
  const details: z.input<typeof ConfirmationDetailsSchema> = { reasons: [...reasons] };
  return new AppError(CONFIRMATION_REQUIRED, {
    message: `This needs a confirmation: ${reasons.join('; ')}`,
    retryable: false,
    details,
  });
}
