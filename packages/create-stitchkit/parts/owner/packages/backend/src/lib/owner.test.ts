import { afterAll, describe, expect, test } from 'bun:test';
import { ownerContract } from '@app/shared';
import { createContractFactory } from 'stitchkit';
import {
  createAuthHook,
  createHandler,
  createPasswordHasher,
  implement,
} from 'stitchkit/server';
import { z } from 'zod';
import { onError } from '../transport/errors';
import { openOwner } from './owner';
import { createOwnerSession } from './owner-session';

const SecretSchema = z.object({ secret: z.string() });
const { defineContract } = createContractFactory<'owner'>().configure({
  toolExposure: { default: ['HTTP'] },
});
const privateContract = defineContract(
  { prefix: 'private', scope: 'owner' },
  {
    read: {
      method: 'GET',
      path: '/',
      desc: 'Read what only the owner may',
      output: SecretSchema,
    },
  },
);

const password = 'correct horse battery';
const passwordHash = await createPasswordHasher().hash(password);
const session = createOwnerSession(passwordHash, false);
const owner = openOwner({ passwordHash, session });
afterAll(() => owner.close?.());

function serve(feature: typeof owner, cookie: typeof session | undefined) {
  return createHandler({
    groups: [
      {
        pathPrefix: '/api',
        services: [
          feature.service,
          implement(privateContract, { read: () => ({ secret: 'the plan' }) }),
        ],
      },
    ],
    hooks: {
      authorize: createAuthHook<{ role: 'owner' }>({
        resolve: async ({ req }) => (req && cookie?.get(req)) || null,
        rules: { public: 'public', owner: 'authenticated' },
      }),
      onError,
    },
  });
}
const fetch = serve(owner, session);

const signIn = (word: string) =>
  fetch(
    new Request('http://app.example/api/owner/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: word }),
    }),
  );
const ask = (path: string, cookie = '') =>
  fetch(new Request(`http://app.example/api/${path}`, { headers: { cookie } }));
const cookieOf = (answer: Response) =>
  (answer.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

describe('the owner of the site', () => {
  test('the contract has no way to become one without the password', () => {
    expect(Object.keys(ownerContract.endpoints)).toEqual([
      'session',
      'signIn',
      'signOut',
    ]);
  });

  test('the password opens what is closed to everybody else', async () => {
    expect((await ask('private')).status).toBe(401);
    const answer = await signIn(password);
    expect(answer.status).toBe(200);
    expect(answer.headers.get('set-cookie')).toContain('HttpOnly');
    expect(answer.headers.get('set-cookie')).toContain('SameSite=Strict');
    const cookie = cookieOf(answer);
    expect(await (await ask('owner/session', cookie)).json()).toEqual({
      state: 'signed-in',
    });
    expect(await (await ask('private', cookie)).json()).toEqual({ secret: 'the plan' });
  });

  test('a wrong password is an error of its field', async () => {
    const answer = await signIn('something else');
    expect(answer.status).toBe(401);
    expect(await answer.json()).toMatchObject({
      error: { details: { issues: [{ path: 'password', message: 'passwordWrong' }] } },
    });
  });

  test('a new password signs every browser out', async () => {
    const cookie = cookieOf(await signIn(password));
    const next = createOwnerSession(
      await createPasswordHasher().hash('another one'),
      false,
    );
    const request = new Request('http://app.example', { headers: { cookie } });
    expect(session.get(request)).toEqual({ role: 'owner' });
    expect(next.get(request)).toBeUndefined();
  });

  test('guessing is stopped', async () => {
    const guessed = openOwner({ passwordHash, session });
    const ask = serve(guessed, session);
    const statuses: number[] = [];
    for (let guess = 0; guess < 31; guess += 1) {
      const answer = await ask(
        new Request('http://app.example/api/owner/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: `guess ${guess}` }),
        }),
      );
      statuses.push(answer.status);
    }
    await guessed.close?.();
    expect(statuses.slice(0, 30).every((status) => status === 401)).toBe(true);
    expect(statuses[30]).toBe(429);
  });

  test('without a password nobody signs in, and the page can say why', async () => {
    const nobody = openOwner({ passwordHash: undefined, session: undefined });
    const ask = serve(nobody, undefined);
    const answer = await ask(new Request('http://app.example/api/owner/session'));
    expect(await answer.json()).toEqual({ state: 'no-password' });
    await nobody.close?.();
  });
});
