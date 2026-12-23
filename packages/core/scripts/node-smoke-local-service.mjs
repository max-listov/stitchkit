// biome-ignore-all lint/plugin/no-unapproved-dynamic-import: an installed entrypoint is loaded inside the check that judges how it loads.
/**
 * Node-runtime smoke of a local service — run under `node`, against the built `dist/`: the entry
 * loads without Bun, and `serveNode` answers on a private Unix socket. Node cannot ask the kernel
 * who calls, and has to say so instead of guessing.
 */
import assert from 'node:assert';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

await import('stitchkit/local-service');
const { createUnixClientTransport, defineContract, implement, serveNode, unixPeerOf } = {
  ...(await import('stitchkit/contract')),
  ...(await import('stitchkit/node')),
};
const { z } = await import('zod');

const contract = defineContract(
  { prefix: 'home' },
  { peer: { method: 'GET', path: '/peer', desc: 'Who calls', output: z.boolean() } },
);
const directory = await mkdtemp(join(tmpdir(), 'sk-smoke-'));
const socketPath = join(directory, 'home.sock');
const server = await serveNode({
  services: [implement(contract, { peer: (ctx) => unixPeerOf(ctx) !== undefined })],
  unix: { path: socketPath, mode: 0o600 },
});
assert.equal(server.url, `unix://${socketPath}`);
assert.equal((await stat(socketPath)).mode & 0o777, 0o600, 'the socket file is private');

const transport = createUnixClientTransport({ socketPath });
const answer = await transport.fetch('http://service/home/peer');
assert.equal(answer.status, 200);
assert.equal(await answer.json(), false, 'Node does not name a peer');
await transport.close();

assert.equal((await server.shutdown()).outcome, 'clean');
await assert.rejects(stat(socketPath), { code: 'ENOENT' }, 'the socket file is removed');
await rm(directory, { recursive: true });
console.log('local service on a Unix socket under Node: OK');
