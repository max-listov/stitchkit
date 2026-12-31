/**
 * Builds both Darwin modules, signs them with a Developer ID and records from which source, on a Mac that has
 * the identity. The owner-loss guards for a Mac are signed as they are: any machine compiles them with
 * `scripts/build-owner-loss-guard.ts`. The files stay in the repository, so no CI holds the key.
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
function sign(file: string, identifier: string): void {
  const signature = [
    '--timestamp',
    '--options',
    'runtime',
    '--sign',
    String(values.identity),
  ];
  run('codesign', '--force', ...signature, '--identifier', identifier, file);
  run('codesign', '--verify', '--strict', '--verbose=2', file);
}
for (const arch of NATIVE_ARCHITECTURES) {
  const file = resolve(root, layout.assets[arch]);
  run('node', 'scripts/build-contained-files-native.mjs', '--arch', arch);
  sign(file, `stitchkit.darwin-${arch}`);
  const guard = `owner-loss-guard-darwin-${arch}`;
  sign(resolve(root, 'native-guard/bin', guard), `stitchkit.${guard}`);
}
recordSignedNative(root);
