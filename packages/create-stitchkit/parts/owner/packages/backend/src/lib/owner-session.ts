import { env } from '@app/config';
import { webOrigins } from '@app/config/addresses';
import { defineSignedCookie } from 'stitchkit/server';
import { z } from 'zod';

const THIRTY_DAYS = 30 * 24 * 60 * 60;

/**
 * The cookie of the owner's browser. It is signed with the hash of the password, so a new
 * password signs every browser out, and there is no second secret to keep.
 */
export function createOwnerSession(passwordHash: string, secure: boolean) {
  return defineSignedCookie({
    name: 'owner',
    purpose: 'owner-session',
    schema: z.object({ role: z.literal('owner') }),
    secret: passwordHash,
    ttlSeconds: THIRTY_DAYS,
    httpOnly: true,
    // Never sent with a request that another site starts.
    sameSite: 'Strict',
    path: '/',
    secure,
  });
}
export type OwnerSessionCookie = ReturnType<typeof createOwnerSession>;

/** The hash as the hasher wrote it. */
export const ownerPasswordHash =
  env.OWNER_PASSWORD_HASH &&
  Buffer.from(env.OWNER_PASSWORD_HASH, 'base64url').toString('utf8');

const origins = webOrigins(env);

/** Nothing until the owner has a password. */
export const ownerSession = ownerPasswordHash
  ? createOwnerSession(
      ownerPasswordHash,
      // A browser keeps a `Secure` cookie only from an HTTPS page.
      origins.length > 0 && origins.every((origin) => origin.startsWith('https:')),
    )
  : undefined;
