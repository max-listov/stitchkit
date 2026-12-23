import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installedConsumerProofs } from '../scripts/consumer-lane/installed-proofs.ts';
import {
  assertInstalled,
  fixtureSource,
  PEER_FLOOR_FIXTURES,
  peerFloor,
  pinFixtureFloors,
  runsInstalledProof,
  unpinnedPeerFloors,
  VARIANTS,
} from '../scripts/consumer-lane/peer-floor.mjs';

const PKG_ROOT = new URL('..', import.meta.url).pathname;
const FIXTURES = new URL('../scripts/consumer-lane/fixtures/', import.meta.url).pathname;

function fixtureManifest(name) {
  return JSON.parse(readFileSync(join(FIXTURES, name, 'package.json'), 'utf8'));
}

describe('consumer-lane peer floor', () => {
  test('reads the lowest version of each range form the manifest uses', () => {
    expect(peerFloor('^1.46.0', '^1.48.0')).toBe('1.46.0');
    expect(peerFloor('>=5', '^5.101.4')).toBe('5.0.0');
    expect(peerFloor('^0.12.5 || ^1.0.5', '^0.12.5')).toBe('0.12.5');
    expect(peerFloor('^0.12.5 || ^1.0.5', '^1.0.5')).toBe('1.0.5');
  });

  test('tells two 0.x lines apart by their minor, as a caret range does', () => {
    expect(peerFloor('^0.12.0 || ^0.13.0', '^0.13.4')).toBe('0.13.0');
    expect(peerFloor('^0.12.0 || ^0.13.0', '^0.12.9')).toBe('0.12.0');
    expect(peerFloor('^0.0.3 || ^0.0.4', '^0.0.4')).toBe('0.0.4');
  });

  test('refuses a range it cannot read and a fixture on no release line of it', () => {
    expect(() => peerFloor('~1.2.3', '^1.2.3')).toThrow('cannot read the floor');
    expect(() => peerFloor('^0.12.5 || ^1.0.5', '^2.0.0')).toThrow('on no release line');
    expect(() => peerFloor('^0.12.0 || ^0.13.0', '^0.14.0')).toThrow(
      'on no release line',
    );
  });

  test('every peer and every alternative of its range is pinned by some floor variant', () => {
    const { peerDependencies } = JSON.parse(
      readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'),
    );
    const pins = VARIANTS.map((variant) =>
      pinFixtureFloors(variant, fixtureManifest(fixtureSource(variant)), PKG_ROOT),
    );
    expect(unpinnedPeerFloors(peerDependencies, pins)).toEqual([]);
    // A peer or an alternative added to the manifest without a variant is named, not passed.
    expect(
      unpinnedPeerFloors(
        {
          ...peerDependencies,
          'new-peer': '^2.1.0',
          srvx: '^0.12.5 || ^1.0.5 || ^2.0.0',
        },
        pins,
      ),
    ).toEqual(['srvx@2.0.0', 'new-peer@2.1.0']);
  });

  test('a floor variant runs the installed proofs that load a peer it pins', () => {
    const { peerDependenciesMeta } = JSON.parse(
      readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'),
    );
    const runs = (name) =>
      installedConsumerProofs
        .filter((proof) => runsInstalledProof(name, proof, peerDependenciesMeta))
        .map((proof) => proof.id);
    expect(runs('declarations-peer-floor')).toEqual([
      'realtime-rooms',
      'public-declarations',
    ]);
    expect(runs('declarations')).toEqual(['realtime-rooms', 'public-declarations']);
    expect(runs('native-client-peer-floor').sort()).toEqual([
      'native-client-hermes',
      'native-client-types',
    ]);
    // zod is a required peer: a proof that loads only zod meets the floor in the fixture's run.
    expect(runs('node-peer-floor')).not.toContain('native-owners');
    expect(runs('node-peer-floor')).toContain('request-ingress');
    expect(runs('grammy-peer-floor')).toEqual([]);
  });

  test('every floor variant pins peers its fixture installs at the floors the package declares', () => {
    const corePeers = JSON.parse(
      readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'),
    ).peerDependencies;
    expect(VARIANTS.length).toBe(Object.keys(PEER_FLOOR_FIXTURES).length);
    for (const variant of VARIANTS) {
      const source = fixtureSource(variant);
      expect(source).not.toBe(variant);
      const manifest = fixtureManifest(source);
      const declared = { ...manifest.dependencies, ...manifest.devDependencies };
      const pinned = pinFixtureFloors(variant, manifest, PKG_ROOT);
      expect(Object.keys(pinned).sort()).toEqual([...PEER_FLOOR_FIXTURES[source]].sort());
      for (const [peer, version] of Object.entries(pinned)) {
        expect(version).toMatch(/^\d+\.\d+\.\d+$/);
        expect(version).toBe(peerFloor(corePeers[peer], declared[peer]));
        expect(manifest.dependencies[peer] ?? manifest.devDependencies[peer]).toBe(
          version,
        );
      }
    }
  });

  test('a fixture that is not a floor variant pins nothing', () => {
    const manifest = fixtureManifest('grammy');
    expect(pinFixtureFloors('grammy', manifest, PKG_ROOT)).toBeUndefined();
    expect(manifest.dependencies.grammy).toBe(
      fixtureManifest('grammy').dependencies.grammy,
    );
  });

  test('a table peer the fixture does not install is refused, not skipped', () => {
    const manifest = fixtureManifest('grammy');
    delete manifest.dependencies.grammy;
    expect(() => pinFixtureFloors('grammy-peer-floor', manifest, PKG_ROOT)).toThrow(
      'grammy does not install peer grammy',
    );
  });

  test('an install that missed the pinned floor is refused', () => {
    const directory = mkdtempSync(join(tmpdir(), 'stitchkit-peer-floor-'));
    try {
      mkdirSync(join(directory, 'node_modules', 'grammy'), { recursive: true });
      writeFileSync(
        join(directory, 'node_modules', 'grammy', 'package.json'),
        JSON.stringify({ version: '1.48.0' }),
      );
      expect(() =>
        assertInstalled('grammy-peer-floor', directory, { grammy: '1.46.0' }),
      ).toThrow('grammy pinned to the floor 1.46.0, installed 1.48.0');
      expect(() =>
        assertInstalled('grammy-peer-floor', directory, { grammy: '1.48.0' }),
      ).not.toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
