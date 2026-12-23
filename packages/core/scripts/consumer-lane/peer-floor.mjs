/**
 * Optional peers at the lowest version the package declares.
 *
 * Every other fixture installs a peer by a caret range, so it resolves to the newest
 * release and the lane proves the top of each range. A range's floor is a promise too:
 * `"grammy": "^1.46.0"` tells a consumer on 1.46.0 that nothing more is needed. Without a
 * fixture that installs exactly that version, the floor is whatever the declaration says
 * and nothing checks it. These fixtures re-run an existing fixture's sources with every
 * peer it installs pinned to the floor read from `packages/core/package.json` — the one
 * place a range is declared, so raising a floor moves the lane with it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The floor of each alternative of a peer range, in the order the range names them.
 *
 * Only the forms the manifest uses are read — `^x.y.z`, `>=x`, and `a || b`, where each
 * alternative is its own release line with its own floor. Anything else is refused rather
 * than guessed: a floor read wrong is a floor not tested.
 */
export function peerFloors(range) {
  return range.split('||').map((alternative) => {
    const matched = /^(?:\^|>=)?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(alternative.trim());
    if (!matched)
      throw new Error(`[consumer-lane] cannot read the floor of peer range "${range}"`);
    return `${matched[1]}.${matched[2] ?? '0'}.${matched[3] ?? '0'}`;
  });
}

/**
 * The release line a caret range stays on: the major from 1.0.0, the minor below it, the
 * patch below 0.1.0 — `^0.12.5` admits no 0.13, so 0.12 and 0.13 are two lines.
 */
function caretLine(version) {
  const [major, minor, patch] = version.split('.');
  if (major !== '0') return major;
  return minor !== '0' ? `0.${minor}` : `0.0.${patch}`;
}

/**
 * The lowest version a peer range admits, on the release line the fixture installs: of the
 * alternatives of `a || b`, the one on the line of the fixture's own range is the floor that
 * fixture can prove.
 */
export function peerFloor(range, installedRange) {
  const floors = peerFloors(range);
  if (floors.length === 1) return floors[0];
  const installed = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(installedRange);
  const line =
    installed &&
    caretLine(`${installed[1]}.${installed[2] ?? '0'}.${installed[3] ?? '0'}`);
  const floor = floors.find((candidate) => caretLine(candidate) === line);
  if (floor === undefined)
    throw new Error(
      `[consumer-lane] the fixture installs "${installedRange}", on no release line of peer range "${range}"`,
    );
  return floor;
}

/**
 * The fixtures re-run at the peer floor, and the peers each one pins.
 *
 * A fixture names the peers it pins rather than pinning every one it installs: a peer
 * whose floor needs companions of its own line (React 18 with its own types) gets a
 * fixture written for that floor. `react`, `claude-sdk`, `opentelemetry` and `mcp-apps`
 * are such fixtures — they run only here, as floor variants.
 */
export const PEER_FLOOR_FIXTURES = Object.freeze({
  node: ['ai', 'srvx', 'socket.io', '@modelcontextprotocol/server', 'zod'],
  full: [
    'ai',
    'react-query-kit',
    '@tanstack/react-query',
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/server',
    'zod',
  ],
  'native-client': [
    'react-query-kit',
    '@tanstack/react-query',
    'socket.io',
    'socket.io-client',
    'zod',
  ],
  declarations: [
    '@socket.io/bun-engine',
    '@socket.io/component-emitter',
    'socket.io',
    'socket.io-client',
    'srvx',
    '@types/bun',
    'zod',
  ],
  grammy: ['grammy', 'zod'],
  geo: ['maxmind', 'zod'],
  google: ['google-auth-library', 'zod'],
  apple: ['jose', 'zod'],
  vitals: ['web-vitals', 'zod'],
  react: ['react', '@tanstack/react-query', 'react-query-kit', 'zod'],
  'claude-sdk': ['@anthropic-ai/claude-agent-sdk', 'zod'],
  opentelemetry: ['@opentelemetry/api', 'zod'],
  'mcp-apps': ['@modelcontextprotocol/ext-apps', '@modelcontextprotocol/server', 'zod'],
});

const SUFFIX = '-peer-floor';

/** The floor variants the full lane runs after the fixtures they copy. */
export const VARIANTS = Object.freeze(
  Object.keys(PEER_FLOOR_FIXTURES).map((name) => name + SUFFIX),
);

/** The fixture whose sources a lane fixture runs: itself, or the one a floor variant copies. */
export function fixtureSource(name) {
  return name.endsWith(SUFFIX) ? name.slice(0, -SUFFIX.length) : name;
}

/**
 * Whether a lane fixture runs an installed proof: the fixture the proof is written for runs
 * all of them; a floor variant of it runs each one that names an optional peer the variant
 * pins, so the proof meets that peer at its floor. A variant that ran none of them would
 * install the floors and check nothing that loads them.
 */
export function runsInstalledProof(name, proof, peerDependenciesMeta) {
  const source = fixtureSource(name);
  if (source !== proof.fixture) return false;
  if (source === name) return true;
  return proof.peers.some(
    (peer) =>
      PEER_FLOOR_FIXTURES[source].includes(peer) &&
      peerDependenciesMeta[peer]?.optional === true,
  );
}

/**
 * Every floor the package declares that no floor variant pins, as `peer@floor`: each peer,
 * and each alternative of an `a || b` range, needs a variant that installs exactly it.
 */
export function unpinnedPeerFloors(peerDependencies, variantPins) {
  const pinned = new Set(
    variantPins.flatMap((pins) =>
      Object.entries(pins).map(([peer, floor]) => `${peer}@${floor}`),
    ),
  );
  return Object.entries(peerDependencies)
    .flatMap(([peer, range]) => peerFloors(range).map((floor) => `${peer}@${floor}`))
    .filter((floor) => !pinned.has(floor));
}

/**
 * Pin a floor variant's peers in its manifest to the floors `packages/core/package.json`
 * declares, and return the pins; a fixture that is not a floor variant pins nothing.
 *
 * A peer the fixture does not install, or one the package does not declare, is a
 * mistake in the table above, not something to skip.
 */
export function pinFixtureFloors(name, manifest, pkgRoot) {
  const source = fixtureSource(name);
  if (source === name) return undefined;
  const corePeers = JSON.parse(
    readFileSync(join(pkgRoot, 'package.json'), 'utf8'),
  ).peerDependencies;
  const pinned = {};
  for (const peer of PEER_FLOOR_FIXTURES[source]) {
    const range = corePeers[peer];
    if (range === undefined)
      throw new Error(`[consumer-lane] ${peer} is not a peer of stitchkit`);
    const section = ['dependencies', 'devDependencies'].find(
      (key) => manifest[key]?.[peer] !== undefined,
    );
    if (section === undefined)
      throw new Error(`[consumer-lane] ${source} does not install peer ${peer}`);
    manifest[section][peer] = peerFloor(range, manifest[section][peer]);
    pinned[peer] = manifest[section][peer];
  }
  return pinned;
}

/**
 * Refuse an install that did not land on the pinned floors, and print what it installed.
 *
 * The pin is exact, so anything else means the lane proved a different version than the one
 * it reports — the failure this file exists to prevent, one level down.
 */
export function assertInstalled(name, directory, pinned) {
  const installed = Object.entries(pinned).map(([peer, floor]) => {
    const { version } = JSON.parse(
      readFileSync(join(directory, 'node_modules', peer, 'package.json'), 'utf8'),
    );
    if (version !== floor)
      throw new Error(
        `[consumer-lane] ${name}: ${peer} pinned to the floor ${floor}, installed ${version}`,
      );
    return `${peer}@${version}`;
  });
  console.log(
    `[consumer-lane] ${name}: installed at the peer floor: ${installed.join(', ')}`,
  );
}
