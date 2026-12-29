import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyCliUpdate,
  CliTrustRootSchema,
  checkCliUpdate,
  compareCliVersions,
  renderCliInstaller,
  rollbackCliUpdate,
  verifyCliManifest,
} from 'stitchkit/cli';
import {
  assertCleanCliSource,
  CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE,
  cliShippingInputsChanged,
  createCliDistributionRoutes,
  deriveCliVersionFromShippingInputs,
  isCliDistributionUnpublishedResponse,
  publishCli,
} from 'stitchkit/cli/publish';
import { createHandler } from 'stitchkit/handler';
import {
  assertBinary,
  assertIndependentConnections,
  distributionServer,
  execute,
} from './cli-publication-support.mjs';

const require = createRequire(import.meta.url);
for (const peer of ['ai', '@modelcontextprotocol/server']) {
  assert.throws(() => require.resolve(peer), { code: 'MODULE_NOT_FOUND' });
}

assert.ok(
  ['linux', 'darwin'].includes(process.platform),
  'compiled publisher proof needs a POSIX directory durability host',
);
const root = await mkdtemp(join(tmpdir(), 'stitchkit-packed-publication-'));
const storageRoot = join(root, 'distribution');
const server = await distributionServer(storageRoot);
const keys = generateKeyPairSync('ed25519');
const trust = {
  keys: { release: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString() },
};
const signing = {
  keyId: 'release',
  privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
};
const source = fileURLToPath(new URL('./cli-publication-binary.ts', import.meta.url));
const installDir = join(root, 'installed');
const binary = join(installDir, 'publisher-proof');
let builds = 0;
let admittedIdentity;
let phase = 'publish first version';
const publish = (version, commit, overrides = {}) =>
  publishCli({
    name: 'publisher-proof',
    version,
    commit,
    storageRoot,
    baseUrl: server.baseUrl,
    targets: [{ platform: process.platform, arch: process.arch }],
    signing,
    trust,
    admit({ identity }) {
      // The application selects and admits the CLI identity, independently of its backend's release commit.
      assert.deepEqual(identity, admittedIdentity);
    },
    async build({ stamp, signal }) {
      builds++;
      const output = join(root, `compiled-${version}`);
      // compiles-in: the temporary copy of this project that the consumer lane works in and removes.
      await execute(
        'bun',
        [
          'build',
          source,
          '--compile',
          '--outfile',
          output,
          '--define',
          `PUBLICATION_STAMP=${JSON.stringify(stamp)}`,
        ],
        { signal },
      );
      await assertBinary(output, stamp);
      return new Uint8Array(await readFile(output));
    },
    ...overrides,
  });

try {
  const commit = 'a'.repeat(40);
  admittedIdentity = { name: 'publisher-proof', version: '1.0.0', commit };
  const first = await publish('1.0.0', commit);
  assert.equal(first.outcome, 'published');
  assert.equal(builds, 1);
  assert.equal(
    verifyCliManifest(first.manifest, first.manifest.signature, trust),
    'valid',
  );
  phase = 'verify fixture connection isolation';
  await assertIndependentConnections(server.baseUrl);
  const prior = await readFile(join(storageRoot, 'manifest.json'));
  const installer = join(root, 'install.sh');
  await writeFile(installer, renderCliInstaller({ manifest: first.manifest }));
  phase = 'install first version';
  await execute('sh', [installer], { env: { ...process.env, INSTALL_DIR: installDir } });
  const firstStamp = {
    version: first.manifest.version,
    commit: first.manifest.commit,
    builtAt: first.manifest.builtAt,
  };
  await assertBinary(binary, firstStamp);
  const installedFirst = await readFile(binary);
  await publish('1.0.0', commit);
  assert.equal(builds, 1);
  assert.deepEqual(await readFile(join(storageRoot, 'manifest.json')), prior);
  await assert.rejects(
    publish('1.0.0', 'b'.repeat(40), { admit: () => undefined }),
    /bump the version/,
  );

  // The shell installer proves decompressed digest and size. Authorship is checked by the updater below.
  phase = 'reject corrupt installer download';
  server.corrupt(true);
  await assert.rejects(
    execute('sh', [installer], { env: { ...process.env, INSTALL_DIR: installDir } }),
    (error) => /checksum mismatch/.test(error.stderr),
  );
  assert.deepEqual(await readFile(binary), installedFirst);
  server.corrupt(false);
  const wrongSize = {
    ...first.manifest,
    assets: first.manifest.assets.map((asset) => ({ ...asset, size: asset.size + 1 })),
  };
  phase = 'reject wrong installer size';
  await writeFile(installer, renderCliInstaller({ manifest: wrongSize }));
  await assert.rejects(
    execute('sh', [installer], { env: { ...process.env, INSTALL_DIR: installDir } }),
    (error) => /size mismatch/.test(error.stderr),
  );
  assert.deepEqual(await readFile(binary), installedFirst);

  const nextCommit = 'b'.repeat(40);
  phase = 'publish second version through interruption';
  admittedIdentity = { name: 'publisher-proof', version: '1.1.0', commit: nextCommit };
  await assert.rejects(
    publish('1.1.0', nextCommit, {
      admit({ phase, identity }) {
        assert.deepEqual(identity, admittedIdentity);
        if (phase === 'promote') throw new Error('bounded interruption');
      },
    }),
    /version committed/,
  );
  assert.deepEqual(await readFile(join(storageRoot, 'manifest.json')), prior);
  const completed = await readFile(join(storageRoot, '1.1.0', 'manifest.json'));
  const second = await publish('1.1.0', nextCommit);
  assert.equal(builds, 2);
  assert.deepEqual(await readFile(join(storageRoot, 'manifest.json')), completed);
  phase = 'check published update';
  const current = await checkCliUpdate({
    manifestUrl: `${server.baseUrl}manifest.json`,
    currentVersion: '1.0.0',
    trust,
    allowPrivateHosts: true,
  });
  assert.equal(current.status, 'outdated');
  assert.equal(current.signature, 'valid');
  phase = 'reject tampered manifest';
  server.manifest({ ...second.manifest, commit: 'tampered' });
  const altered = await checkCliUpdate({
    manifestUrl: `${server.baseUrl}manifest.json`,
    currentVersion: '1.0.0',
    trust,
    allowPrivateHosts: true,
  });
  assert.equal(altered.status, 'unknown');
  assert.match(altered.reason, /signature: invalid/);
  server.manifest(undefined);
  const asset = second.manifest.assets[0];
  assert.ok(asset);
  const requests = server.assetRequests;
  phase = 'reject unknown signing key';
  await assert.rejects(
    applyCliUpdate({
      asset,
      manifest: second.manifest,
      trust: { keys: { unknown: trust.keys.release } },
      targetPath: binary,
      allowPrivateHosts: true,
    }),
    /unknown-key/,
  );
  assert.equal(server.assetRequests, requests);
  assert.deepEqual(await readFile(binary), installedFirst);
  phase = 'reject corrupt update';
  server.corrupt(true);
  await assert.rejects(
    applyCliUpdate({
      asset,
      manifest: second.manifest,
      trust,
      targetPath: binary,
      allowPrivateHosts: true,
    }),
    /manifest says|checksum/,
  );
  assert.deepEqual(await readFile(binary), installedFirst);
  server.corrupt(false);
  phase = 'apply verified update';
  const secondStamp = {
    version: second.manifest.version,
    commit: second.manifest.commit,
    builtAt: second.manifest.builtAt,
  };
  const backupPath = join(root, 'previous');
  const applied = await applyCliUpdate({
    asset,
    manifest: second.manifest,
    trust,
    targetPath: binary,
    backupPath,
    allowPrivateHosts: true,
    verify: (candidate) => assertBinary(candidate, secondStamp),
  });
  await assertBinary(binary, secondStamp);
  assert.ok(applied.backupSha256);
  phase = 'verify rollback digest';
  await assert.rejects(
    Promise.resolve().then(() =>
      rollbackCliUpdate({
        targetPath: binary,
        backupPath,
        expectedSha256: '0'.repeat(64),
      }),
    ),
    /does not match/,
  );
  await assertBinary(binary, secondStamp);
  phase = 'roll back verified binary';
  rollbackCliUpdate({
    targetPath: binary,
    backupPath,
    expectedSha256: applied.backupSha256,
  });
  await assertBinary(binary, firstStamp);
  assert.deepEqual((await readdir(storageRoot)).sort(), [
    '1.0.0',
    '1.1.0',
    'manifest.json',
  ]);

  // Prove shipping-input versioning, clean source checks, and portable distribution routes from the packed tarball.
  phase = 'verify shipping-input source helpers';
  const gitRepo = join(root, 'source-repo');
  await mkdir(join(gitRepo, 'packages', 'cli'), { recursive: true });
  const gitEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? tmpdir(),
    GIT_AUTHOR_NAME: 'Consumer Proof',
    GIT_AUTHOR_EMAIL: 'proof@example.test',
    GIT_COMMITTER_NAME: 'Consumer Proof',
    GIT_COMMITTER_EMAIL: 'proof@example.test',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const runGit = (args) => execute('git', args, { cwd: gitRepo, env: gitEnv });
  await runGit(['init', '--initial-branch=main']);
  await writeFile(
    join(gitRepo, 'packages', 'cli', 'package.json'),
    JSON.stringify({ name: 'proof-cli', version: '3.2.0' }),
  );
  await runGit(['add', '.']);
  await runGit(['commit', '-m', 'init']);
  const c1 = (await runGit(['rev-parse', 'HEAD'])).stdout.trim();
  await writeFile(join(gitRepo, 'README.md'), 'docs\n');
  await runGit(['add', '.']);
  await runGit(['commit', '-m', 'docs']);
  const c2 = (await runGit(['rev-parse', 'HEAD'])).stdout.trim();
  assert.equal(
    await deriveCliVersionFromShippingInputs({
      repository: gitRepo,
      commit: c2,
      packageJsonPath: 'packages/cli/package.json',
      shippingPaths: ['packages/cli'],
    }),
    '3.2.1',
  );
  assert.equal(
    await cliShippingInputsChanged({
      repository: gitRepo,
      previousCommit: c1,
      nextCommit: c2,
      shippingPaths: ['packages/cli'],
    }),
    false,
  );
  assert.equal(
    await assertCleanCliSource({ repository: gitRepo, expectedCommit: c2 }),
    c2,
  );

  phase = 'verify createCliDistributionRoutes over createHandler';
  const distRoot = join(root, 'dist-routes');
  const stableChannelDir = join(distRoot, 'channels', 'stable');
  await mkdir(stableChannelDir, { recursive: true });
  await publishCli({
    name: 'proof-cli',
    version: '3.2.1',
    commit: c2,
    storageRoot: stableChannelDir,
    baseUrl: 'https://example.test/cli/channels/stable/',
    targets: [{ platform: process.platform, arch: process.arch }],
    signing,
    trust,
    admit: () => undefined,
    build: () => new TextEncoder().encode('#!/bin/sh\necho proof\n'),
  });
  const distHandler = createHandler({
    rawRoutes: createCliDistributionRoutes({ root: distRoot, name: 'proof-cli', trust }),
  });
  const manifestRes = await distHandler(
    new Request('https://example.test/cli/channels/stable/manifest.json'),
  );
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get('cache-control'), 'no-store');
  const versionManifestRes = await distHandler(
    new Request('https://example.test/cli/channels/stable/3.2.1/manifest.json'),
  );
  assert.equal(versionManifestRes.status, 200);
  assert.equal(
    versionManifestRes.headers.get('cache-control'),
    'public, max-age=31536000, immutable',
  );
  const assetName = `proof-cli-${process.platform}-${process.arch}.gz`;
  const assetRes = await distHandler(
    new Request(`https://example.test/cli/channels/stable/3.2.1/${assetName}`),
  );
  assert.equal(assetRes.status, 200);
  assert.ok((await assetRes.arrayBuffer()).byteLength > 0);
  const installRes = await distHandler(
    new Request('https://example.test/cli/install.sh'),
  );
  assert.equal(installRes.status, 200);
  assert.match(await installRes.text(), /binary='proof-cli'/);
  const betaRes = await distHandler(
    new Request('https://example.test/cli/channels/beta/manifest.json'),
  );
  assert.equal(betaRes.status, CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.status);
  assert.equal(isCliDistributionUnpublishedResponse(betaRes), true);
  assert.equal(betaRes.bodyUsed, false);
  assert.equal(await betaRes.text(), CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE.body);

  const emptyTrustHandler = createHandler({
    rawRoutes: createCliDistributionRoutes({
      root: distRoot,
      name: 'proof-cli',
      trust: { keys: {} },
    }),
  });
  const faultRes = await emptyTrustHandler(
    new Request('https://example.test/cli/channels/stable/manifest.json'),
  );
  assert.equal(faultRes.status, 503);
  assert.equal(isCliDistributionUnpublishedResponse(faultRes), false);
  assert.equal(await faultRes.text(), 'CLI distribution is unavailable');

  assert.equal(CliTrustRootSchema.safeParse(trust).success, true);
  assert.equal(CliTrustRootSchema.safeParse({ keys: {} }).success, false);
  await assert.rejects(
    publishCli({
      name: 'proof-cli',
      version: '3.2.2',
      commit: c2,
      storageRoot: stableChannelDir,
      baseUrl: 'https://example.test/cli/channels/stable/',
      targets: [{ platform: process.platform, arch: process.arch }],
      trust: { keys: {} },
      admit: () => undefined,
      build: () => new Uint8Array([1]),
    }),
  );
  assert.equal(compareCliVersions('1.2.0garbage', '1.2.0'), undefined);
  assert.equal(compareCliVersions('1.2.0+build.1', '1.2.0'), 0);
} catch (error) {
  console.error(JSON.stringify({ phase, distribution: server.trace }));
  throw error;
} finally {
  await server.close();
  await rm(root, { recursive: true, force: true });
}
console.log('packed CLI publication: ok');
