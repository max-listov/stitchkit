import { z } from 'zod';

/**
 * Where a request stands. `replaced`: the client asked for something else before the owner
 * answered; `revoked`: the client was revoked while it waited.
 */
export const LocalClientRequestStateSchema = z.enum([
  'waiting',
  'accepted',
  'denied',
  'expired',
  'replaced',
  'revoked',
]);
