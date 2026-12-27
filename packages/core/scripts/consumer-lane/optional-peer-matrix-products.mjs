/**
 * The `stitchkit/products` family of the optional-peer matrix: the contract in a browser, and the
 * installer reading this machine from Node. Beside it `stitchkit/local-service`, on `node:sqlite`,
 * and `stitchkit/program`, which keeps the settings of a program in files.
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
      id: 'local-service',
      subpath: './local-service',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { runSqliteMigrations } from 'stitchkit/application';
import { LOCAL_SERVICE_MIGRATIONS, createActivityJournal, createCommandReceipts, createLocalClientStore } from 'stitchkit/local-service';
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
if (!clients.authenticate(key).policy.write || runs !== 1 || !again.repeated || journal.list().total !== 1) {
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
