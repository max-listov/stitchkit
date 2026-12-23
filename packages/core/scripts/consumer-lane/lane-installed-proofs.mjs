/**
 * The lane's installed proofs, dispatched to the lane fixtures that run them.
 *
 * Every fixture's installed proofs share one pool, so the slowest proof of one fixture overlaps
 * the proofs of the others instead of holding them back. A proof runs in each lane fixture that
 * `runsInstalledProof` names: its own fixture, and every floor variant of it that pins an optional
 * peer the proof loads — so a variant whose only check is an installed proof (`declarations`)
 * meets its floors in that proof rather than passing having checked nothing.
 */
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import {
  declarationProofArguments,
  declarationProofVariants,
} from './installed-proof-contract.ts';
import { runInstalledConsumerProofs } from './installed-proof-runner.ts';
import { installedConsumerProofs } from './installed-proofs.ts';
import * as peerFloor from './peer-floor.mjs';

const NATIVE_OWNER_PROOFS = [
  'native-primitives',
  'native-owners',
  'native-cross-entry-owner',
  'native-command-reasons',
  'native-owner-loss',
  'native-owner-loss-lazy-bundle',
];

/** The lane fixtures, of `fixtures`, that run each installed proof. */
export function laneProofFixtures(fixtures, pkgRoot) {
  const { peerDependenciesMeta } = JSON.parse(
    readFileSync(join(pkgRoot, 'package.json'), 'utf8'),
  );
  return (proof) =>
    fixtures.filter((name) =>
      peerFloor.runsInstalledProof(name, proof, peerDependenciesMeta),
    );
}

/** Whether a lane fixture runs at least one installed proof. */
export function runsAnyInstalledProof(name, proofFixtures) {
  return installedConsumerProofs.some((proof) => proofFixtures(proof).includes(name));
}

/**
 * Run the installed proofs of the lane fixtures in `fixtureDirectories`; a narrow native mode
 * keeps only its own proofs. `asyncStep` times a step, `runAsync` runs a command in a directory.
 */
export async function runLaneInstalledProofs({
  fixtures,
  fixtureDirectories,
  pkgRoot,
  proofFixtures,
  nativeUIDOnly,
  nativeOwnersOnly,
  asyncStep,
  runAsync,
}) {
  await runInstalledConsumerProofs({
    fixtures: [...new Set(fixtures.map(peerFloor.fixtureSource))],
    platform: process.platform,
    uid: process.getuid?.(),
    ids: installedConsumerProofs
      .filter((proof) => proofFixtures(proof).length > 0)
      .map((proof) => proof.id)
      .filter((id) =>
        nativeUIDOnly
          ? id === 'native-owner-uid'
          : nativeOwnersOnly
            ? NATIVE_OWNER_PROOFS.includes(id)
            : true,
      ),
    requireCapabilities: nativeUIDOnly,
    concurrency: availableParallelism(),
    run: async (proof, runtime) => {
      let output = '';
      for (const name of proofFixtures(proof)) {
        const dir = fixtureDirectories[name];
        if (runtime !== 'types') {
          const ran = await asyncStep(`${name}: ${proof.id} (${runtime})`, () =>
            runAsync(runtime, [`src/${proof.entry}`], dir),
          );
          // The runner checks the marker once for the whole output; each fixture owes its own.
          if (!ran.split(/\r?\n/).some((line) => line === proof.marker))
            throw new Error(
              `Installed proof ${proof.id}/${runtime} in ${name} has no exact success marker`,
            );
          output += ran;
          continue;
        }
        for (const variant of declarationProofVariants(proof))
          output += await asyncStep(`${name}: ${proof.id} (${variant.id})`, () =>
            runAsync(
              'bun',
              [
                join(pkgRoot, '..', '..', 'node_modules', 'typescript', 'bin', 'tsc'),
                ...declarationProofArguments(`src/${proof.entry}`, variant),
              ],
              dir,
            ),
          );
      }
      return output;
    },
    verdict: (proof, runtime, state) =>
      console.log(`[consumer-lane] ${proof.id}/${runtime}: ${state}`),
  });
}
