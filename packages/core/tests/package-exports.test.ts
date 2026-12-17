import { expect, test } from 'bun:test';
import { z } from 'zod';
import packageJson from '../package.json';

const ExportEntry = z.strictObject({
  types: z.string().endsWith('.d.ts'),
  import: z.string().endsWith('.js'),
  default: z.string().endsWith('.js'),
});

test('every entrypoint resolves for a CommonJS loader through a default condition naming the same file', () => {
  // Next.js loads `next.config.ts` with require under Node; without `default`
  // that loader finds no entrypoint of the package at all.
  const entries = Object.entries(packageJson.exports).map(([subpath, entry]) => ({
    subpath,
    entry: ExportEntry.parse(entry),
  }));
  expect(entries.length).toBeGreaterThan(0);
  expect(entries.filter(({ entry }) => entry.default !== entry.import)).toEqual([]);
});
