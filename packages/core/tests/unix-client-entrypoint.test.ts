/**
 * `stitchkit/unix-client` is for a small program that only calls a service: what its import brings
 * is the reason it exists, so the imports are walked here and a server among them is a failure.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import * as node from '../src/entrypoints/node';
import * as server from '../src/entrypoints/server';
import * as unixClient from '../src/entrypoints/unix-client';
import { loadedBy } from './support/loaded-by';

const SRC = join(import.meta.dir, '../src');

describe('stitchkit/unix-client', () => {
  test('loads two modules of Node and no package', () => {
    expect(loadedBy('entrypoints/unix-client.ts').packages).toEqual([
      'node:fs',
      'node:path',
    ]);
  });

  test('the same walk finds what the server brings', () => {
    const { files, packages } = loadedBy('entrypoints/server.ts');
    expect(packages).toContain('zod');
    expect(files).toContain('internal/unix-socket-lock.ts');
  });

  test('is the one transport of the server entries', () => {
    expect(unixClient.createUnixClientTransport).toBe(server.createUnixClientTransport);
    expect(unixClient.createUnixClientTransport).toBe(node.createUnixClientTransport);
    expect(unixClient.UnixClientTransportError).toBe(server.UnixClientTransportError);
  });

  test('on Bun a call never loads node:http', async () => {
    const program = `
      import { mkdtempSync, rmSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      import { createUnixClientTransport } from ${JSON.stringify(join(SRC, 'entrypoints/unix-client.ts'))};
      const asked = [];
      const get = process.getBuiltinModule;
      process.getBuiltinModule = (name) => { asked.push(name); return get.call(process, name); };
      const dir = mkdtempSync(join(tmpdir(), 'uc-'));
      const socketPath = join(dir, 's.sock');
      const service = Bun.serve({ unix: socketPath, fetch: () => new Response('hello') });
      const transport = createUnixClientTransport({ socketPath });
      const text = await (await transport.fetch('http://service/')).text();
      await transport.close();
      await service.stop(true);
      rmSync(dir, { recursive: true });
      console.log(JSON.stringify({ text, asked }));
    `;
    const run = Bun.spawnSync([process.execPath, '-e', program], { timeout: 20_000 });
    expect(run.stderr.toString()).toBe('');
    expect(JSON.parse(run.stdout.toString())).toEqual({ text: 'hello', asked: [] });
  });
});
