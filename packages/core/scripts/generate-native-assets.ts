import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  assertPrepackNativeAssetsReady,
  generateNativeAssets,
} from './native-assets-lib';

// Build step: the source layout yields the default loader and the published manifest. The
// manifest records the size and SHA256 of every addon present now, so a release packed after
// the Darwin addons are in place publishes the digests of exactly the bytes it ships.
// Prepack calls this script with `--require-all` (upfront fail-fast) and `--verify-manifest`
// (post-build confirmation) so a tarball is never silently packed with an empty manifest.
const { values } = parseArgs({
  args: Bun.argv.slice(2),
  strict: true,
  options: {
    root: { type: 'string' },
    'require-all': { type: 'boolean', default: false },
    'verify-manifest': { type: 'boolean', default: false },
  },
});

const root = values.root ? resolve(values.root) : resolve(import.meta.dir, '..');

try {
  if (values['verify-manifest']) {
    assertPrepackNativeAssetsReady(root, { verifyManifest: true });
  } else if (values['require-all']) {
    assertPrepackNativeAssetsReady(root);
  } else {
    generateNativeAssets(root);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
