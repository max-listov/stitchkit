import { createContractFactory } from 'stitchkit';
import { OwnerSessionSchema, SignInSchema } from '../schemas/owner';

const { defineContract } = createContractFactory<'public'>().configure({
  toolExposure: { default: ['HTTP'] },
});

/** One person owns the site: no registration and no list of users. */
export const ownerContract = defineContract(
  { prefix: 'owner', scope: 'public' },
  {
    session: {
      method: 'GET',
      path: '/session',
      desc: 'Say whether this browser belongs to the owner',
      output: OwnerSessionSchema,
    },
    signIn: {
      method: 'POST',
      path: '/session',
      desc: 'Sign the owner in with the password',
      effect: 'write',
      input: SignInSchema,
      output: OwnerSessionSchema,
      responseMeta: { status: 200 },
    },
    signOut: {
      method: 'DELETE',
      path: '/session',
      desc: 'Sign the owner out of this browser',
      effect: 'write',
      output: OwnerSessionSchema,
      responseMeta: { status: 200 },
    },
  },
);
