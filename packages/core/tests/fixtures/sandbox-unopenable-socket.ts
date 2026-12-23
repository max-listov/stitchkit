// A filesystem where `realpath` of a Unix socket fails with EOPNOTSUPP although the socket
// exists, the way Bun answers on macOS. A `.sock` name stands in for a socket so the scenario
// runs on any host. Prints one JSON object of what `resolveRealOrAncestor` answered per path.

import { mock } from 'bun:test';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { loadOnDemand } from '../support/load-on-demand';

const [root] = process.argv.slice(2);
if (!root) throw new Error('Expected a scratch directory');

const realRealpathSync = fs.realpathSync;
function unopenable(path: fs.PathLike): void {
  if (String(path).endsWith('.sock')) {
    throw Object.assign(new Error(`EOPNOTSUPP: unknown error, lstat '${String(path)}'`), {
      code: 'EOPNOTSUPP',
      syscall: 'lstat',
    });
  }
}
mock.module('node:fs', () => ({
  ...fs,
  realpathSync: Object.assign(
    (path: fs.PathLike, options?: fs.EncodingOption) => {
      unopenable(path);
      return realRealpathSync(path, options);
    },
    { native: realRealpathSync.native },
  ),
}));

const { resolveRealOrAncestor } = await loadOnDemand(
  () => import('../../src/agent-runtime/sandbox/sandbox-process-spec'),
);

fs.mkdirSync(join(root, 'real'));
fs.writeFileSync(join(root, 'real', 'ok.sock'), '');
fs.symlinkSync(join(root, 'real'), join(root, 'alias'));
fs.symlinkSync('ok.sock', join(root, 'real', 'link.sock'));

function answer(path: string): string {
  try {
    return resolveRealOrAncestor(path);
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error ? error.code : '';
    return `refused: ${String(code)}`;
  }
}

process.stdout.write(
  JSON.stringify({
    realRoot: realRealpathSync(root),
    socket: answer(join(root, 'real', 'ok.sock')),
    throughSymlinkedParent: answer(join(root, 'alias', 'ok.sock')),
    symlinkToSocket: answer(join(root, 'real', 'link.sock')),
    belowSocket: answer(join(root, 'real', 'ok.sock', 'child')),
  }),
);
