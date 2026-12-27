import { secret } from 'stitchkit/env';
import { z } from 'zod';

/** The variables of the owner's sign-in. They join the common ones in `variables.ts`. */
export const ownerVariables = {
  /**
   * What `bun run owner:password` writes: the hash of the password, in base64url because
   * a hash is full of `$`, which many programs that read an environment file replace.
   * Without it nobody signs in, and the page says how to get one.
   */
  OWNER_PASSWORD_HASH: secret(z.base64url().min(1)).optional(),
  /**
   * How many proxies of yours stand between a visitor and the web role. The web role then
   * tells the API the address of the visitor, and whatever address the visitor wrote into
   * the request is dropped. Unset, the API sees the web role and nobody behind it.
   */
  TRUSTED_PROXIES: z.coerce.number().int().positive().optional(),
};
