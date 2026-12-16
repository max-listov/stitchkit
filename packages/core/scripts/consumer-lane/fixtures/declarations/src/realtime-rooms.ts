/**
 * The realtime guide's room scenarios on the installed package.
 *
 * Prints what a later reader needs to repeat the run — package, digest, transport, scenario,
 * measurements — and fails on the first scenario whose participants disagree.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRealtimeClient } from 'stitchkit';
import { createRealtimeClient as createPreviousClient } from 'stitchkit-previous';
import { ROOM_PROTOCOL } from './realtime/room-contract';
import { roomScenarios } from './realtime/room-scenarios';

const modules = join(dirname(import.meta.dir), 'node_modules');

function versionOf(name: string): string {
  return JSON.parse(readFileSync(join(modules, name, 'package.json'), 'utf8')).version;
}
function digestOf(name: string): string {
  const root = join(modules, name, 'dist');
  const hash = createHash('sha256');
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
    if (file.endsWith('.js')) hash.update(file).update(readFileSync(join(root, file)));
  }
  return `sha256:${hash.digest('hex')}`;
}
const report = (record: object): void => console.log(JSON.stringify(record));

report({
  candidate: { version: versionOf('stitchkit'), digest: digestOf('stitchkit') },
  previous: {
    version: versionOf('stitchkit-previous'),
    digest: digestOf('stitchkit-previous'),
  },
  socketIo: { server: versionOf('socket.io'), client: versionOf('socket.io-client') },
  runtime: `bun ${Bun.version}`,
  protocol: ROOM_PROTOCOL,
});
for (const [library, createClient] of [
  ['candidate', createRealtimeClient],
  ['previous', createPreviousClient],
] as const) {
  for (const scenario of roomScenarios) {
    const started = performance.now();
    const measured = await scenario.run({ createClient });
    const ms = Math.round(performance.now() - started);
    report({
      client: library,
      scenario: scenario.id,
      expected: scenario.expected,
      ms,
      measured,
    });
  }
}
console.log('packed realtime rooms: ok');
