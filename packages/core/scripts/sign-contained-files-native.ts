/**
 * Builds both Darwin modules, signs them with a Developer ID and records from which source, on a Mac that has
 * the identity. The files stay in the repository, so no CI holds the key.
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  NATIVE_ARCHITECTURES,
  readNativeLayout,
  recordSignedNative,
} from './native-assets-lib';

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  strict: true,
  options: { identity: { type: 'string' } },
});
const root = resolve(import.meta.dir, '..');

function run(...command: string[]): void {
  const child = Bun.spawnSync(command, {
    cwd: root,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (child.exitCode !== 0)
    throw new Error(`${command[0]} exited with ${child.exitCode}`);
}

if (process.platform !== 'darwin' || !values.identity)
  throw new Error('Run it on a Mac: --identity "Developer ID Application: …"');
const layout = readNativeLayout(root);
for (const arch of NATIVE_ARCHITECTURES) {
  const file = resolve(root, layout.assets[arch]);
  run('node', 'scripts/build-contained-files-native.mjs', '--arch', arch);
  const signature = ['--timestamp', '--options', 'runtime', '--sign', values.identity];
  const identifier = ['--identifier', `stitchkit.darwin-${arch}`];
  run('codesign', '--force', ...signature, ...identifier, file);
  run('codesign', '--verify', '--strict', '--verbose=2', file);
}
recordSignedNative(root);
