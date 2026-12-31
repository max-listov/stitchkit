import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isFetchBlockedPort } from '../packages/core/src/internal/fetch-port';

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

test('a new project and the framework refuse the same ports of the system', () => {
  const source = read('packages/create-stitchkit/template/scripts/free-ports.ts');
  const [, listed = ''] =
    /REFUSED_BY_BROWSERS = new Set\(\[([^\]]+)\]/.exec(source) ?? [];
  const blocked: number[] = [];
  for (let port = 1024; port <= 65_535; port += 1)
    if (isFetchBlockedPort(port)) blocked.push(port);
  expect(listed.match(/\d+/g)?.map(Number)).toEqual(blocked);
});
