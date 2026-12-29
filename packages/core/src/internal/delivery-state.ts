import { z } from 'zod';

/**
 * How far a call got before it failed, for whoever decides about sending it again.
 *
 * - `not-dispatched`: nothing left. Sending it again is safe.
 * - `possibly-dispatched`: it may have arrived and run. Only what is safe to run twice is sent again.
 * - `response-received`: the other side answered.
 */
export const DeliveryStateSchema = z.enum([
  'not-dispatched',
  'possibly-dispatched',
  'response-received',
]);
export type DeliveryState = z.infer<typeof DeliveryStateSchema>;
