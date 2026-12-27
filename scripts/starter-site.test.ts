import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (path: string) => readFileSync(resolve(import.meta.dir, '..', path), 'utf8');

test('the site, the starter and the image of CI use one Playwright', () => {
  const { playwright } = JSON.parse(
    read('packages/create-stitchkit/template/package.json'),
  ).overrides;
  // Another one downloads its own browsers in every job of the matrix.
  expect(JSON.parse(read('package.json')).devDependencies.playwright).toBe(playwright);
  expect(read('.github/workflows/ci.yml')).toContain(
    `mcr.microsoft.com/playwright:v${playwright}-noble@sha256:`,
  );
});
