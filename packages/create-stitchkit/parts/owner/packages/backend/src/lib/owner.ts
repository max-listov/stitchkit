import { ownerContract } from '@app/shared';
import { AppError, createPasswordHasher, implement } from 'stitchkit/server';
import type { Feature } from './feature';
import type { OwnerSessionCookie } from './owner-session';
import { createVisitorLimit } from './visitor-limit';

const passwords = createPasswordHasher();

/** Signs the one owner of the site in and out. */
export function openOwner(settings: {
  passwordHash: string | undefined;
  session: OwnerSessionCookie | undefined;
}): Feature {
  const { passwordHash, session } = settings;
  const limit = createVisitorLimit({ windowSeconds: 15 * 60, each: 5, together: 30 });
  const signedOut = { state: session ? 'signed-out' : 'no-password' } as const;

  return {
    service: implement(ownerContract, {
      session: ({ req }) =>
        req && session?.get(req) ? { state: 'signed-in' } : signedOut,
      async signIn({ input, ipAddress, response }) {
        limit.take(ipAddress);
        const right = await passwords.verifyOrDummy(input.password, passwordHash);
        if (!right || !session) {
          throw new AppError('UNAUTHORIZED', {
            message: 'The password is wrong',
            // Named like an error of the schema, so the form shows it beside the field.
            details: { issues: [{ path: 'password', message: 'passwordWrong' }] },
          });
        }
        response.headers.append('set-cookie', session.set({ role: 'owner' }));
        return { state: 'signed-in' };
      },
      signOut({ response }) {
        if (session) response.headers.append('set-cookie', session.clear());
        return signedOut;
      },
    }),
    reads: ['session'],
    close: async () => limit.close(),
  };
}
