/**
 * The consumer lane — build the package, install it the way a consuming project
 * does, and exercise it through the published entrypoints only.
 *
 * Why this exists. The test suite imports from `src`, in one process, with
 * everything in scope. A consumer gets a tarball, an `exports` map and the
 * emitted declarations. Four defects in one day lived in the gap between those
 * two views and were all reported from outside: a bundler-folded environment
 * read that made the structured log line unreachable in every published copy, a
 * tool error whose cause no consumer hook could see, a type named in a public
 * signature and exported nowhere, and a raw value delivered to the wrong hook.
 *
 * `check-browser-clean` and `check-env-live` are the same instinct, one scar at
 * a time. This is the net for the next one nobody has thought of.
 *
 * Fixtures are split by the axis that actually matters — **what a consumer
 * had to install**. The optional-peer matrix then classifies every public export
 * and mixed-barrel feature by target, installed peers, runtime bundle budget,
 * declaration budget and execution policy. Adding an export without adding a
 * matrix row is therefore a release-gate failure rather than an implicit choice.
 *
 * Usage: `bun scripts/consumer-lane/run.mjs [--contained-files-only]` from
 * `packages/core`, after a build. The narrow mode is the real-macOS qualifier:
 * it still packs and installs the public package, but executes only the surface
 * whose platform implementation differs. `--peer-floor-only` runs just `peer-floor.mjs`.
 * `--native-owners-only [--repeat=<N>]` repeats installed native ownership proofs against
 * one packed install.
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  parseConsumerLaneArgs,
  resolveConsumerLaneConcurrency,
  runAsync,
  runBoundedPool,
  verifyFixture,
} from './fixture-checks.mjs';
import { placeFixtureSupport } from './fixture-support/place.mjs';
import { runBunInstallAsync } from './install.mjs';
import { laneProofFixtures, runLaneInstalledProofs } from './lane-installed-proofs.mjs';
import { qualifyNeutralLibrary } from './neutral-library.mjs';
import { runOptionalPeerMatrix } from './optional-peer-matrix.mjs';
import * as peerFloor from './peer-floor.mjs';
import { runSelfContainedSocketProof } from './self-contained-socket.mjs';
import { runSelfContainedSocketClientProof } from './self-contained-socket-client.mjs';

const here = import.meta.dirname;
const pkgRoot = join(here, '..', '..');

/**
 * Declaration references that do not resolve on a minimal install, accepted
 * knowingly. Every entry is an **optional** peer, so a consumer who did not opt
 * in genuinely does not have its types — and `skipLibCheck: true`, the near
 * universal default, never looks. The list exists so that a *new* name is a
 * failure: an unresolved reference that is not on it means the package started
 * demanding something it does not declare.
 *
 * A name that stops appearing is reported, not failed — shrinking this list is
 * a good change and should not break an unrelated release. Read the report.
 */
const ACCEPTED_UNRESOLVED = [
  'Bun',
  'bun',
  'node:http',
  'socket.io',
  '@socket.io/bun-engine',
];

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Pack `packages/core` into `destination` via `bun pm pack --ignore-scripts`.
 * Builds `dist/` first when `forceBuild` is set or `dist/entrypoints/index.js` is absent
 * (and `buildIfMissing` is true). A package without `dist/` is refused: `bun pm pack` leaves the
 * missing folder out and says nothing. Reused by both consumer-lane and local consumer replay tooling.
 */
export function packCoreTarball(options) {
  const targetPkgRoot = options.pkgRoot ?? pkgRoot;
  const { destination, buildIfMissing = true, forceBuild = false, onStep } = options;
  const measure = onStep ?? ((_label, fn) => fn());
  if (
    forceBuild ||
    (buildIfMissing && !existsSync(join(targetPkgRoot, 'dist/entrypoints/index.js')))
  ) {
    measure('build', () => run('bun', ['run', 'build'], targetPkgRoot));
  }
  if (!existsSync(join(targetPkgRoot, 'dist'))) {
    throw new Error(`[consumer-lane] ${targetPkgRoot} is not built: it has no dist/`);
  }
  const packOutput = measure('pack', () =>
    run(
      'bun',
      ['pm', 'pack', '--ignore-scripts', '--destination', destination],
      targetPkgRoot,
    ),
  );
  const matched = packOutput.match(/[\w.@-]+\.tgz/);
  const tarball = matched ? join(destination, matched[0]) : undefined;
  if (!tarball || !existsSync(tarball)) {
    throw new Error(`[consumer-lane] pack produced no tarball\n${packOutput}`);
  }
  return { tarball, packOutput };
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const { containedFilesOnly, nativeUIDOnly, nativeOwnersOnly, peerFloorOnly, repeat } =
    parseConsumerLaneArgs(process.argv.slice(2));
  if (nativeUIDOnly && (process.platform !== 'linux' || process.getuid?.() !== 0)) {
    throw new Error('Mandatory mixed-UID qualification requires Linux UID0');
  }

  const narrowNative = nativeUIDOnly || nativeOwnersOnly;
  const LANE_FIXTURES = containedFilesOnly
    ? ['minimal', 'node']
    : narrowNative
      ? nativeOwnersOnly
        ? ['minimal', 'node']
        : ['node']
      : [
          'minimal',
          'native-client',
          'declarations',
          'nodenext',
          'mcp-only',
          'full',
          'node',
          'grammy',
          'geo',
          'vitals',
          'google',
          'apple',
          ...peerFloor.VARIANTS,
        ];
  const FIXTURES = peerFloorOnly ? peerFloor.VARIANTS : LANE_FIXTURES;
  const subset = containedFilesOnly || narrowNative || peerFloorOnly;

  let failed = false;
  const timings = [];
  const laneStarted = Date.now();

  function step(label, fn) {
    const started = Date.now();
    const result = fn();
    timings.push([label, Date.now() - started]);
    return result;
  }

  /** `step`, for a proof that has to wait on a real process. */
  async function asyncStep(label, fn) {
    const started = Date.now();
    const result = await fn();
    timings.push([label, Date.now() - started]);
    return result;
  }

  if (!existsSync(join(pkgRoot, 'dist'))) {
    console.error('[consumer-lane] no dist/ — run the build first');
    process.exit(1);
  }

  const workdir = mkdtempSync(join(tmpdir(), 'stitchkit-consumer-'));
  const concurrency = resolveConsumerLaneConcurrency(
    availableParallelism(),
    process.env.STITCHKIT_CONSUMER_LANE_CONCURRENCY,
  );

  try {
    // 1. Pack. `bun pm pack` is ~17× faster than `npm pack` and was verified to
    //    produce an identical file list, so the artifact under test is the one
    //    that ships. Build ran in the sequential prefix (and before every CI
    //    consumer-lane step); pack the built dist with `--ignore-scripts` so
    //    parallel lanes never race `build:unlocked`'s `rm -rf dist`.
    const { tarball } = packCoreTarball({ pkgRoot, destination: workdir, onStep: step });

    const unresolved = new Set();
    const fixtureDirectories = {};

    await runBoundedPool(FIXTURES, concurrency, async (name) => {
      const dir = join(workdir, name);
      fixtureDirectories[name] = dir;
      cpSync(join(here, 'fixtures', peerFloor.fixtureSource(name)), dir, {
        recursive: true,
      });
      if (existsSync(join(dir, 'src'))) placeFixtureSupport(join(dir, 'src'));

      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      manifest.dependencies.stitchkit = `file:${tarball}`;
      const pinned = peerFloor.pinFixtureFloors(name, manifest, pkgRoot);
      writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

      // Templates map local source for editor typing; remove `paths` so the lane checks the tarball.
      const tsconfigPath = join(dir, 'tsconfig.json');
      const tsconfig = JSON.parse(readFileSync(tsconfigPath, 'utf8'));
      delete tsconfig.compilerOptions.paths;
      writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`);

      await asyncStep(`${name}: install`, () =>
        runBunInstallAsync(dir, ['install', '--no-save']),
      );
      if (pinned) peerFloor.assertInstalled(name, dir, pinned);
    });

    // A floor variant runs the installed proofs that load a peer it pins (`lane-installed-proofs.mjs`).
    const proofFixtures = laneProofFixtures(FIXTURES, pkgRoot);
    for (let attempt = 0; attempt < repeat; attempt += 1) {
      if (repeat > 1) {
        console.log(
          `[consumer-lane] native-owners qualification ${attempt + 1}/${repeat}`,
        );
      }
      await runLaneInstalledProofs({
        fixtures: FIXTURES,
        fixtureDirectories,
        pkgRoot,
        proofFixtures,
        nativeUIDOnly,
        nativeOwnersOnly,
        asyncStep,
        runAsync,
      });
    }

    // `qualifyNeutralLibrary` mutates temporary files in `fixtureDirectories.node`, so run it
    // sequentially outside the concurrent per-fixture verification pool.
    if (!narrowNative && fixtureDirectories.node) {
      step('neutral library install and types', () =>
        qualifyNeutralLibrary(fixtureDirectories.node),
      );
    }

    const verificationContext = {
      fixtureDirectories,
      proofFixtures,
      narrowNative,
      containedFilesOnly,
      asyncStep,
    };
    const fixtureResults = await runBoundedPool(FIXTURES, concurrency, (name) =>
      verifyFixture(verificationContext, name),
    );
    for (const result of fixtureResults) {
      if (result.failed) failed = true;
      for (const symbol of result.unresolved) unresolved.add(symbol);
    }

    if (!subset) {
      try {
        step('optional-peer matrix', () => runOptionalPeerMatrix({ fixtureDirectories }));
      } catch (error) {
        failed = true;
        console.error(error instanceof Error ? error.message : error);
      }

      try {
        step('self-contained socket artifact', () =>
          runSelfContainedSocketProof({ workdir, tarball, pkgRoot }),
        );
      } catch (error) {
        failed = true;
        console.error(error instanceof Error ? error.message : error);
      }

      try {
        await asyncStep('self-contained socket client artifact', () =>
          runSelfContainedSocketClientProof({ workdir, tarball, pkgRoot }),
        );
      } catch (error) {
        failed = true;
        console.error(error instanceof Error ? error.message : error);
      }
    }

    const unexpected =
      containedFilesOnly || narrowNative
        ? []
        : [...unresolved].filter((n) => !ACCEPTED_UNRESOLVED.includes(n));
    const gone = subset ? [] : ACCEPTED_UNRESOLVED.filter((n) => !unresolved.has(n));
    if (unexpected.length > 0) {
      failed = true;
      console.error(
        `[consumer-lane] the published declarations reference something new that a consumer cannot resolve: ${unexpected.join(', ')}\n` +
          '  Either it belongs in ACCEPTED_UNRESOLVED (an optional peer, knowingly), or the package now needs a dependency it does not declare.',
      );
    }
    if (gone.length > 0) {
      console.log(
        `[consumer-lane] no longer unresolved — drop from ACCEPTED_UNRESOLVED: ${gone.join(', ')}`,
      );
    }

    const wallMs = Date.now() - laneStarted;
    const total = timings.reduce((sum, [, ms]) => sum + ms, 0);
    console.log(
      `[consumer-lane] ${wallMs} ms wall / ${total} ms steps (${timings.map(([l, ms]) => `${l} ${ms}`).join(', ')})`,
    );
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed) console.error(`[consumer-lane] workdir kept for inspection: ${workdir}`);
    else rmSync(workdir, { recursive: true, force: true });
  }

  if (failed) process.exit(1);
  console.log(
    nativeUIDOnly
      ? '[consumer-lane] installed Linux mixed-UID qualification succeeded'
      : nativeOwnersOnly
        ? '[consumer-lane] installed native ownership qualification succeeded'
        : containedFilesOnly
          ? '[consumer-lane] packed contained files work for a macOS consumer'
          : '[consumer-lane] the published package works for a consumer',
  );
}
