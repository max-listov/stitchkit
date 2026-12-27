/**
 * The Node project of the consumer lane reads the declarations of every entrypoint it has the peers
 * for, without the types of Bun and with `skipLibCheck: false`. It read only the ones a proof
 * happened to import, so a type of Bun reached `stitchkit/service-host/macos` and the lane was green.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ENTRYPOINTS } from '../entrypoints.mjs';
import { OPTIONAL_PEER_MATRIX } from '../scripts/consumer-lane/optional-peer-matrix.mjs';

const FIXTURE = `${import.meta.dir}/../scripts/consumer-lane/fixtures/node`;

test('the Node project of the consumer lane reads every entrypoint it has the peers for', () => {
  const { dependencies } = JSON.parse(readFileSync(`${FIXTURE}/package.json`, 'utf8'));
  // `socket.io` brings its emitter.
  const installed = [...Object.keys(dependencies), '@socket.io/component-emitter'];
  const readable = ({ subpath }) =>
    OPTIONAL_PEER_MATRIX.filter((entry) => entry.subpath === subpath)
      .flatMap((entry) => entry.declarationPeers)
      .every((peer) => installed.includes(peer));
  const expected = ENTRYPOINTS.filter((entry) => !entry.browser && readable(entry)).map(
    ({ subpath }) => `stitchkit${subpath.slice(1)}`,
  );
  const source = readFileSync(`${FIXTURE}/src/node-entries.ts`, 'utf8');
  const read = [...source.matchAll(/ from '([^']+)';/g)].map(([, from]) => from);
  expect(read.sort()).toEqual(expected.sort());
  expect(expected).toContain('stitchkit/service-host/macos');
  // The one entrypoint whose types are those of Bun.
  expect(expected).not.toContain('stitchkit/server');
});
