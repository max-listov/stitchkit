/**
 * The `stitchkit/products` family of the optional-peer matrix: the contract in a browser, and the
 * installer reading this machine from Node. Beside it `stitchkit/local-service`, on `node:sqlite`,
 * `stitchkit/program`, which keeps the settings of a program in files, and `stitchkit/unix-client`,
 * by which a program calls such a service.
 */
export function productsPeerCases({ minimalPeers }) {
  return [
    {
      id: 'products',
      subpath: './products',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: `import { ProductBriefStatusSchema, splitProductReleaseSignatures } from 'stitchkit/products';
const status = { tool: 'demo', version: '1.0.0', configured: true, daemonState: 'running', update: null };
if (!ProductBriefStatusSchema.safeParse(status).success || splitProductReleaseSignatures(new Uint8Array(128)).length !== 2) {
  throw new Error('products execution failed');
}
console.log('products: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'products-install',
      subpath: './products/install',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { createLocalProductMachine, createProductInstaller } from 'stitchkit/products/install';
const installer = createProductInstaller({ machine: createLocalProductMachine(), products: [] });
const [state] = await installer.status({ products: ['bun'], checkLatest: false });
if (state.product !== 'bun' || state.presence === 'unknown') {
  throw new Error('products/install execution failed: ' + state.reason);
}
console.log('products/install: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'unix-client',
      subpath: './unix-client',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      // Node, where `stitchkit/node` would ask for `srvx`; the packed Bun lane is unix-client-conformance.
      target: 'node',
      source: `import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUnixClientTransport } from 'stitchkit/unix-client';
const root = mkdtempSync(join(tmpdir(), 'stitchkit-unix-client-'));
const socketPath = join(root, 'service.sock');
const service = createServer((_request, response) => response.end('hello'));
await new Promise((resolve) => service.listen(socketPath, resolve));
const transport = createUnixClientTransport({ socketPath });
const text = await (await transport.fetch('http://service/')).text();
await transport.close();
await new Promise((resolve) => service.close(resolve));
rmSync(root, { recursive: true });
if (text !== 'hello') throw new Error('unix-client execution failed');
console.log('unix-client: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'local-service-contract',
      subpath: './local-service/contract',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      // Browser: the clients of a service read what can be allowed, and only the service has a database.
      target: 'browser',
      source: `import { z } from 'zod';
import { defineAccess } from 'stitchkit/local-service/contract';
const { schemas } = defineAccess({ where: z.string(), abilities: { lamp: { title: 'Lamp', actions: { set: { words: 'switch' } } } } });
if (schemas.want.safeParse({ where: 'desk', ability: 'door', action: 'set' }).success) throw new Error('local-service/contract execution failed');
console.log('local-service/contract: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: false,
    },
    {
      id: 'local-service',
      subpath: './local-service',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { runSqliteMigrations } from 'stitchkit/application';
import { LOCAL_SERVICE_MIGRATIONS, createActivityJournal, createCommandReceipts, createLocalAccessStore, createLocalClientStore } from 'stitchkit/local-service';
import { defineAccess } from 'stitchkit/local-service/contract';
const db = new DatabaseSync(':memory:');
runSqliteMigrations(db, LOCAL_SERVICE_MIGRATIONS);
const clients = createLocalClientStore({ db, policySchema: z.object({ write: z.boolean() }), defaults: { write: false }, widens: (a, b) => b.write && !a.write, keyPrefix: 'demo_' });
const { client, key, request } = clients.connect({ name: 'Demo', policy: { write: true } });
clients.accept(request.id);
const receipts = createCommandReceipts({ db });
const call = { clientId: client.id, requestId: 'r1', operation: 'demo.set', input: {}, result: z.number() };
let runs = 0;
await receipts.run(call, (command) => { command.sent(); return ++runs; });
const again = await receipts.run(call, () => ++runs);
const journal = createActivityJournal({ db });
journal.finish(journal.begin({ operation: 'demo.set', kind: 'change', client }), { outcome: 'succeeded' });
const access = createLocalAccessStore({ db, journal, access: defineAccess({ where: z.string(), abilities: { lamp: { title: 'Lamp', actions: { set: { words: 'switch' } } } } }), clients: { find: () => ({ machineId: null }), onChange: clients.onChange } });
const lamp = { where: 'desk', ability: 'lamp', action: 'set' };
access.allow(client.id, { wants: [lamp], once: true, until: null });
await access.use(client.id, lamp).run(() => ++runs);
access.close();
if (runs !== 2 || access.find(client.id, lamp)) throw new Error('local-service access failed');
if (!clients.authenticate(key).policy.write || !again.repeated || journal.list().total !== 1) {
  throw new Error('local-service execution failed');
}
console.log('local-service: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'program',
      subpath: './program',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineSettings, programFolders } from 'stitchkit/program';
const folders = programFolders({ name: 'demo', kind: 'user', root: mkdtempSync(join(tmpdir(), 'demo-')) });
const settings = defineSettings({ folders, settings: { places: { schema: z.int(), default: 2, changes: 'Places' } } });
await settings.change([{ name: 'places', value: 3 }], { why: 'the lane' });
if (settings.read().places !== 3 || settings.list()[0].last.why !== 'the lane') throw new Error('program execution failed');
console.log('program: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
  ];
}
