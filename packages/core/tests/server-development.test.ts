/** Bun is in its development mode unless somebody says otherwise, and then prints source code into the log. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/entrypoints/server';

const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

test('`development` reaches Bun as it was given, on a port and on a Unix socket', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sk-development-'));
  closing.push(() => rmSync(directory, { recursive: true }));
  const serving = spyOn(Bun, 'serve');
  closing.push(() => serving.mockRestore());
  const places = [
    () => ({ port: 0 }),
    () => ({
      unix: { path: join(directory, `${serving.mock.calls.length}.sock`), mode: 0o600 },
    }),
  ];
  for (const place of places) {
    for (const development of [false, true]) {
      const server = createServer({ ...place(), services: [], development });
      closing.push(() => server.shutdown({ gracePeriodMs: 100 }));
      expect(serving.mock.lastCall?.[0]).toMatchObject({ development });
    }
    const server = createServer({ ...place(), services: [] });
    closing.push(() => server.shutdown({ gracePeriodMs: 100 }));
    // Bun decides, by `NODE_ENV`.
    expect(serving.mock.lastCall?.[0]).not.toHaveProperty('development');
  }
});
