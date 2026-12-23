import { z } from 'zod';

/** The code of a call that is carried out only after a person confirmed it. */
export const CONFIRMATION_REQUIRED = 'CONFIRMATION_REQUIRED';

/** The request header that carries the confirmation of a person. */
export const CONFIRMATION_HEADER = 'x-stitchkit-confirmed';

/** What the person has to know before confirming: the `details` of the refusal. */
export const ConfirmationDetailsSchema = z.object({
  reasons: z.array(z.string()).min(1),
});
