import { expect, test } from 'bun:test';
import { createPasswordHasher } from 'stitchkit/server';
import { hashForEnvironment, withVariable } from './owner-password';

test('the line of the variable is replaced where it stands and added where it is not', () => {
  expect(withVariable('A=1\nHASH=old\nB=2\n', 'HASH', 'x$1')).toBe(
    'A=1\nHASH=x$1\nB=2\n',
  );
  expect(withVariable('A=1\n', 'HASH', 'new')).toBe('A=1\nHASH=new\n');
});

test('what stands in the environment needs no quotes and opens with the password', async () => {
  const value = await hashForEnvironment('correct horse battery');
  expect(value).toMatch(/^[\w-]+$/);
  const hash = Buffer.from(value, 'base64url').toString('utf8');
  expect(await createPasswordHasher().verify('correct horse battery', hash)).toBe(true);
});
