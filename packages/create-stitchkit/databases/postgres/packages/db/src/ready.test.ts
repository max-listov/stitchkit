import { expect, test } from 'bun:test';
import { assertDatabaseReady } from './ready';

const example = ['USER', 'PASSWORD'].join(':');

test('the example address is named as such before anything is dialled', async () => {
  await expect(
    assertDatabaseReady(`postgresql://${example}@127.0.0.1:5432/app`),
  ).rejects.toThrow(/still the example/);
});

test('a server that is not there is one sentence with the address and no password', async () => {
  const port = 1; // reserved, so nothing listens on it
  const refusal = await assertDatabaseReady(
    `postgresql://${['someone', 'hidden-word'].join(':')}@127.0.0.1:${port}/app`,
  ).then(
    () => '',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(refusal).toBe(
    'PostgreSQL does not answer at 127.0.0.1:1 (ECONNREFUSED). Start it, or correct DATABASE_URL in .env.',
  );
});
