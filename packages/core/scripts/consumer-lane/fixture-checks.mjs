/**
 * Per-fixture consumer-lane checks, bounded concurrency pool, async process execution,
 * `tsc` failure diagnostics, and CLI argument parsing.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runsAnyInstalledProof } from './lane-installed-proofs.mjs';
import * as peerFloor from './peer-floor.mjs';

const MODE_PATTERN = /^--(?:contained-files|native-uid|native-owners|peer-floor)-only$/;
const PEER_FREE_FIXTURES = ['minimal', 'nodenext'];
const NODE_FORBIDDEN_UNRESOLVED = ['Bun', 'bun', '@socket.io/bun-engine'];
const MAX_EXEC_BUFFER = 16 * 1024 * 1024;
const TSC_EXECUTION_FAILURE_MARKER =
  'a typecheck that did not happen is not a passing typecheck';

/**
 * Derive the bounded worker concurrency for consumer-lane fixture install and verification pools.
 * Defaults to `clamp(floor(cpus / 2), 1, 4)` so multi-threaded TS7 `tsc` workers do not
 * oversubscribe 3–4 vCPU CI runners while 8–12+ vCPU development hosts keep full 4-way overlap.
 */
export function resolveConsumerLaneConcurrency(cpus, envOverride) {
  if (envOverride !== undefined && envOverride.trim() !== '') {
    const trimmed = envOverride.trim();
    const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new RangeError(
        `Invalid STITCHKIT_CONSUMER_LANE_CONCURRENCY value: ${envOverride}`,
      );
    }
    return parsed;
  }
  const cores = Number.isFinite(cpus) && cpus >= 1 ? Math.floor(cpus) : 1;
  return Math.max(1, Math.min(4, Math.floor(cores / 2)));
}

/**
 * Run `fn` across `items` with at most `concurrency` active workers.
 * Stops dispatching new items after the first failure, awaits all in-flight
 * workers to settle, and then rethrows the first error.
 */
export async function runBoundedPool(items, concurrency, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let next = 0;
  let failure;
  const worker = async () => {
    while (failure === undefined) {
      const index = next;
      if (index >= items.length) return;
      next += 1;
      try {
        results[index] = await fn(items[index], index);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  const limit =
    Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
  const width = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: width }, worker));
  if (failure !== undefined) throw failure.error;
  return results;
}

/** Run a command asynchronously without blocking the event loop; attaches stdout/stderr on rejection. */
export function runAsync(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { cwd, encoding: 'utf8', maxBuffer: MAX_EXEC_BUFFER },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve(stdout);
      },
    );
  });
}

/**
 * Format a failed `tsc` child execution so a real diagnostic exit passes compiler output
 * through, while an empty non-zero exit, signal kill, spawn error, or stdio buffer overflow
 * always yields a loud consumer-lane failure rather than an empty "passing" string.
 */
export function formatTscFailure(err, cwd) {
  const output = `${err?.stdout ?? ''}${err?.stderr ?? ''}`;
  // A real diagnostic run: the compiler ran, exited non-zero and said why.
  if (typeof err?.code === 'number' && err.signal == null && output.trim()) {
    return output;
  }
  const why =
    err?.signal !== null && err?.signal !== undefined
      ? `killed by ${err.signal}`
      : typeof err?.code === 'number'
        ? `exited with code ${err.code} without output`
        : `did not run (${err?.code ?? err?.message ?? 'unknown failure'})`;
  return `[consumer-lane] tsc ${why} in ${cwd} — ${TSC_EXECUTION_FAILURE_MARKER}\n${output}`;
}

/** Run `bunx tsc --noEmit -p tsconfig.json ...extraArgs` asynchronously and return diagnostics. */
export async function tscAsync(cwd, extraArgs) {
  try {
    await runAsync('bunx', ['tsc', '--noEmit', '-p', 'tsconfig.json', ...extraArgs], cwd);
    return '';
  } catch (err) {
    return formatTscFailure(err, cwd);
  }
}

/**
 * Parse consumer-lane CLI flags: at most one mode flag, plus an optional `--repeat=<N>`
 * positive integer supported exclusively with `--native-owners-only`.
 */
export function parseConsumerLaneArgs(argv) {
  const modes = [];
  let repeat;
  const unknown = [];

  for (const argument of argv) {
    if (MODE_PATTERN.test(argument)) {
      modes.push(argument);
      continue;
    }
    if (argument.startsWith('--repeat=')) {
      if (repeat !== undefined)
        throw new Error('Duplicate consumer-lane --repeat option');
      const raw = argument.slice('--repeat='.length);
      const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid consumer-lane --repeat value: ${raw}`);
      }
      repeat = parsed;
      continue;
    }
    unknown.push(argument);
  }

  if (unknown.length > 0)
    throw new Error(`Unknown consumer-lane option: ${unknown.join(', ')}`);
  if (modes.length > 1) throw new Error('Select one consumer-lane mode');

  const mode = modes[0];
  const nativeOwnersOnly = mode === '--native-owners-only';
  if (repeat !== undefined && !nativeOwnersOnly) {
    throw new Error('--repeat is only supported with --native-owners-only');
  }
  return {
    containedFilesOnly: mode === '--contained-files-only',
    nativeUIDOnly: mode === '--native-uid-only',
    nativeOwnersOnly,
    peerFloorOnly: mode === '--peer-floor-only',
    repeat: repeat ?? 1,
  };
}

async function runScriptChecks(ctx, dir, checks) {
  let failed = false;
  for (const [label, runtime, file, marker] of checks) {
    const output = await ctx.asyncStep(label, () =>
      runAsync(runtime, [`src/${file}`], dir),
    );
    if (!output.includes(marker)) {
      console.error(`[consumer-lane] ${label} produced no proof`, output);
      failed = true;
    }
  }
  return failed;
}

/** Verify contained-files proofs under Bun and Node concurrently, settling both on failure. */
export async function verifyContainedFilesFixture(ctx, dir) {
  const exec = ctx.runCommand ?? runAsync;
  const outcomes = await runBoundedPool(['bun', 'node'], 2, async (runtime) => {
    const output = await ctx.asyncStep(`node: contained files (${runtime})`, () =>
      exec(runtime, ['src/contained-files.mjs'], dir),
    );
    if (!output.includes('packed contained files')) {
      console.error(
        `[consumer-lane] node: ${runtime} contained-files proof produced no proof`,
      );
      return true;
    }
    return false;
  });
  return { failed: outcomes.some(Boolean), unresolved: [] };
}

/** Check optional-peer isolation and installed `stitchkit` CLI binary boundaries. */
export async function verifyFixtureInstallBoundaries(ctx, name, dir) {
  let failed = false;

  if (name === 'node' && existsSync(join(dir, 'node_modules', '@types', 'bun'))) {
    failed = true;
    console.error('[consumer-lane] node: unexpectedly installed @types/bun');
  }
  if (PEER_FREE_FIXTURES.includes(name)) {
    const forbidden = [
      ['optional peer grammy', [['grammy']]],
      ['optional peer google-auth-library', [['google-auth-library']]],
      ['optional peer jose', [['jose']]],
      [
        'optional Socket.IO peers',
        [
          ['socket.io'],
          ['socket.io-client'],
          ['@socket.io', 'component-emitter'],
          ['@socket.io', 'bun-engine'],
        ],
      ],
    ];
    for (const [label, paths] of forbidden) {
      if (paths.some((parts) => existsSync(join(dir, 'node_modules', ...parts)))) {
        failed = true;
        console.error(`[consumer-lane] ${name}: unexpectedly installed ${label}`);
      }
    }
  }

  // `stitchkit upgrade` relies on `bin`, built `dist` entry, and packaged changelog together.
  if (name === 'node') {
    const binary = join(dir, 'node_modules', '.bin', 'stitchkit');
    if (!existsSync(binary)) {
      failed = true;
      console.error('[consumer-lane] node: the install has no `stitchkit` binary');
    } else {
      const plan = await ctx.asyncStep('node: upgrade plan from the install', () =>
        runAsync(binary, ['upgrade', '--from', '0.79.0'], dir),
      );
      // 0.80.0 broke a public API, so any target above it must name it.
      if (!plan.includes('## 0.80.0') || !plan.includes('Who must act')) {
        failed = true;
        console.error(
          `[consumer-lane] node: the installed binary printed no plan\n${plan}`,
        );
      }
    }
  }

  return failed;
}

/** Run consumer default typecheck and `--skipLibCheck false` declaration check. */
export async function verifyFixtureTypechecks(ctx, name, dir) {
  const runTsc = ctx.runTsc ?? tscAsync;
  let failed = false;

  const strict = await ctx.asyncStep(`${name}: typecheck`, () => runTsc(dir, []));
  if (strict.trim()) {
    failed = true;
    console.error(
      `[consumer-lane] ${name}: does not typecheck for a consumer\n${strict}`,
    );
  }

  const libCheck = await ctx.asyncStep(`${name}: declaration check`, () =>
    runTsc(dir, ['--skipLibCheck', 'false']),
  );
  if (libCheck.includes(TSC_EXECUTION_FAILURE_MARKER)) {
    failed = true;
    console.error(
      `[consumer-lane] ${name}: declaration check did not complete\n${libCheck}`,
    );
    return { failed, unresolved: [] };
  }
  if ((name === 'nodenext' || name === 'mcp-only') && libCheck.trim()) {
    failed = true;
    console.error(
      `[consumer-lane] ${name}: packed isolated declarations are not clean\n${libCheck}`,
    );
  }

  // Every diagnostic in packed `.d.ts` other than an unresolved optional peer fails the lane.
  const unexpectedDiagnostics = libCheck
    .split('\n')
    .filter(
      (line) =>
        line.includes('node_modules/stitchkit/') &&
        /error TS\d+:/.test(line) &&
        !/Cannot find (?:module|namespace|name) '/.test(line),
    );
  if (unexpectedDiagnostics.length > 0) {
    failed = true;
    console.error(
      `[consumer-lane] ${name}: packed declarations do not typecheck strictly (${unexpectedDiagnostics.length})\n${unexpectedDiagnostics.join('\n')}`,
    );
  }

  const fixtureUnresolved = new Set();
  for (const line of libCheck.split('\n')) {
    if (!line.includes('node_modules/stitchkit/')) continue;
    const moduleMatch = line.match(/Cannot find module '([^']+)'/);
    const namespaceMatch = line.match(/Cannot find (?:namespace|name) '([^']+)'/);
    const found = moduleMatch?.[1] ?? namespaceMatch?.[1];
    if (found) fixtureUnresolved.add(found);
  }
  if (name === 'node') {
    const bunLeaks = [...fixtureUnresolved].filter((symbol) =>
      NODE_FORBIDDEN_UNRESOLVED.includes(symbol),
    );
    if (bunLeaks.length > 0) {
      failed = true;
      console.error(
        `[consumer-lane] node: Bun declarations leaked into stitchkit/node: ${bunLeaks.join(', ')}`,
      );
    }
  }

  return { failed, unresolved: [...fixtureUnresolved] };
}

/** Run the fixture's primary runtime entrypoint under Node or Bun. */
export async function verifyFixtureRuntime(ctx, name, dir) {
  let failed = false;
  const output = await ctx.asyncStep(`${name}: run`, async () => {
    try {
      return ['node', 'nodenext'].includes(peerFloor.fixtureSource(name))
        ? await runAsync('node', ['src/runtime.mjs'], dir)
        : await runAsync('bun', ['src/app.ts'], dir);
    } catch (err) {
      failed = true;
      console.error(
        `[consumer-lane] ${name}: failed\n${err?.stdout ?? ''}${err?.stderr ?? ''}`,
      );
      return '';
    }
  });
  if (output.trim()) console.log(`[consumer-lane] ${output.trim()}`);
  return failed;
}

/** Run extra runtime proofs that require the `full` fixture's optional peers. */
export function verifyFullFixtureExtras(ctx, dir) {
  const dual = ['bun', 'node'].flatMap((r) => [
    [
      `full: ${r} model invocations`,
      r,
      'model-invocations.ts',
      'model invocation consumer: ok',
    ],
    [
      `full: ${r} session and delivery`,
      r,
      'session-delivery.ts',
      'session and delivery consumer: ok',
    ],
  ]);
  const store = [
    'full: agent store conformance',
    'bun',
    'agent-store-conformance.ts',
    'agent store conformance: ok',
  ];
  return runScriptChecks(ctx, dir, [...dual, store]);
}

const MINIMAL_BUN_CHECKS = [
  ['bounded-primitives.ts', 'bounded transport primitives'],
  ['application-primitives-conformance.ts', 'application primitives conformance'],
  ['tools-contract-conformance.ts', 'tools contract conformance'],
  ['tracking-conformance.ts', 'tracking conformance'],
  ['managed-resource-conformance.ts', 'managed resource conformance'],
  ['application-migration-recipes.ts', 'application migration recipes'],
  ['streaming-subscription.ts', 'streaming subscription'],
];

/** Run extra peer-free runtime proofs against the `minimal` fixture. */
export function verifyMinimalFixtureExtras(ctx, dir) {
  const dual = ['bun', 'node'].flatMap((r) => {
    const tag = r === 'bun' ? 'Bun' : 'Node';
    return [
      [
        `minimal: packed ${tag} Unix client`,
        r,
        'unix-client-conformance.mjs',
        `packed ${tag} Unix client conformance: ok`,
      ],
      [
        `minimal: peer-free tool invoker (${r})`,
        r,
        'tool-invoker-conformance.mjs',
        `packed ${tag} tool invoker: ok`,
      ],
    ];
  });
  const bunOnly = MINIMAL_BUN_CHECKS.map(([f, n]) => [
    `minimal: ${n}`,
    'bun',
    f,
    `${n}: ok`,
  ]);
  return runScriptChecks(ctx, dir, [...dual, ...bunOnly]);
}

const NODE_RUNTIME_PAIRS = [
  ['union-annotations.mjs', 'union annotations'],
  ['conversation-purge.mjs', 'conversation purge'],
  ['stream-shutdown.mjs', 'stream shutdown'],
  ['contained-files.mjs', 'contained files', 'packed contained files'],
  ['multipart-unicode.mjs', 'Unicode multipart', 'packed multipart Unicode: ok'],
  ['route-group-error.mjs', 'route group errors'],
  ['headless-harness.mjs', 'headless harness'],
  ['durable-composition.mjs', 'durable compositions'],
  ['deferred-tools.mjs', 'deferred tools'],
  ['diagnostic-journal.mjs', 'diagnostic journal'],
  ['drain-bound.mjs', 'drain bound'],
  ['operation-revision.mjs', 'operation revision'],
  ['projections.mjs', 'projections'],
  ['event-search.mjs', 'event search'],
  ['spill.mjs', 'spill'],
  ['schedules.mjs', 'schedules'],
  ['children.mjs', 'children'],
  ['sandbox-grade.mjs', 'sandbox grade'],
  ['sandbox-backend.mjs', 'sandbox backend'],
  ['sandbox-composition.mjs', 'sandbox composition'],
  ['retry-boundary.mjs', 'retry boundary'],
  ['migration.mjs', 'migration'],
  ['local-host.mjs', 'local host'],
  ['commonjs-require.cjs', 'CommonJS require', 'packed CommonJS require: ok'],
];

/** Run Node and Bun packed capability proofs against the `node` fixture. */
export async function verifyNodeFixtureExtras(ctx, dir) {
  let failed = await runScriptChecks(ctx, dir, [
    [
      'node: real application signal/drain/force',
      'node',
      'application-signal-parent.mjs',
      'node application signal/drain/force: ok',
    ],
  ]);

  for (const runtime of ['bun', 'node']) {
    for (const [file, label, customMarker] of NODE_RUNTIME_PAIRS) {
      const marker = customMarker ?? `packed ${label}: ok`;
      const output = await ctx.asyncStep(`node: ${label} (${runtime})`, () =>
        runAsync(runtime, [`src/${file}`], dir),
      );
      if (!output.includes(marker)) {
        if (file === 'union-annotations.mjs') {
          throw new Error(`Missing ${runtime} union annotation proof`);
        }
        failed = true;
        console.error(`[consumer-lane] node: ${runtime} ${label} produced no proof`);
      }
    }
  }
  return failed;
}

/** Verify one installed fixture and return its isolated failure and unresolved-symbol report. */
export async function verifyFixture(ctx, name) {
  const dir = ctx.fixtureDirectories[name];

  if (peerFloor.fixtureSource(name) === 'declarations') {
    if (!runsAnyInstalledProof(name, ctx.proofFixtures)) {
      console.error(`[consumer-lane] ${name}: runs no installed proof`);
      return { failed: true, unresolved: [] };
    }
    return { failed: false, unresolved: [] };
  }

  if (ctx.narrowNative) return { failed: false, unresolved: [] };

  if (ctx.containedFilesOnly) {
    if (name === 'minimal') return { failed: false, unresolved: [] };
    return verifyContainedFilesFixture(ctx, dir);
  }

  let failed = await verifyFixtureInstallBoundaries(ctx, name, dir);
  const typecheck = await verifyFixtureTypechecks(ctx, name, dir);
  if (typecheck.failed) failed = true;
  if (await verifyFixtureRuntime(ctx, name, dir)) failed = true;

  if (name === 'full' && (await verifyFullFixtureExtras(ctx, dir))) failed = true;
  if (name === 'minimal' && (await verifyMinimalFixtureExtras(ctx, dir))) failed = true;
  if (name === 'node' && (await verifyNodeFixtureExtras(ctx, dir))) failed = true;

  return { failed, unresolved: typecheck.unresolved };
}
