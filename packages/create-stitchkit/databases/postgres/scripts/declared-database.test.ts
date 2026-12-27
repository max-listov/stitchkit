import { expect, test } from 'bun:test';
import { appDeclaration } from '../packages/config/src/declaration';
import { renderEnvVariables } from './declaration';
import { migrationCommandFor } from './release-steps';

test('the declared migrations resolve to the one command that applies them', () => {
  expect(migrationCommandFor()).toEqual(['bun', 'run', 'db:deploy']);
});

test('the generated client is declared as output, so a build is not older than itself', () => {
  expect(appDeclaration.build?.artifacts).toContain('packages/db/src/generated');
});

test('the address of the database is required and secret: it carries the password', () => {
  expect(renderEnvVariables()).toContainEqual({
    name: 'DATABASE_URL',
    shape: 'url',
    required: true,
    secret: true,
  });
});
