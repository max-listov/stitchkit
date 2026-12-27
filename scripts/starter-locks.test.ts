import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { DATABASE_LOCKS, TEMPLATE_LOCK } from './starter-locks';
import { lockedResolutions } from './update-starter';

test('a database resolves everything the clean project has to the same versions', async () => {
  const template = lockedResolutions(await readFile(TEMPLATE_LOCK, 'utf8'));
  expect(template.size).toBeGreaterThan(100);
  expect(DATABASE_LOCKS.length).toBeGreaterThan(0);
  for (const { lock } of DATABASE_LOCKS) {
    const own = lockedResolutions(await readFile(lock, 'utf8'));
    expect(own.size).toBeGreaterThan(template.size);
    const different = [...template].filter(
      ([name, version]) => own.get(name) !== version,
    );
    expect(different).toEqual([]);
  }
});
