/**
 * The `stitchkit/products` family of the optional-peer matrix: the contract in a browser, and the
 * installer reading this machine from Node.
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
  ];
}
