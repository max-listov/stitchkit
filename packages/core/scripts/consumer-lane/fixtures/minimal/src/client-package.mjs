/**
 * A typed client of a contract, built into an npm package by the installed framework.
 *
 * The framework is the client's peer here, as it is for a real consumer: the proof inside
 * `buildClientPackage` installs the archive beside this fixture's own `stitchkit` and `zod`,
 * imports both entries in Node and Bun and typechecks a strict consumer under both resolutions.
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildClientPackage,
  ClientPackageError,
  ForbiddenModuleError,
} from 'stitchkit/files/packaging';

const fixture = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(fixture, 'src', 'client-package');
const framework = JSON.parse(
  readFileSync(join(fixture, 'node_modules', 'stitchkit', 'package.json'), 'utf8'),
).version;
const work = mkdtempSync(join(tmpdir(), 'stitchkit-client-package-proof-'));

try {
  const consumerProof = join(work, 'consumer-proof.ts');
  const profile = join(work, 'stream-profile.json');
  writeFileSync(profile, `${JSON.stringify({ maxFrameBytes: 65536 })}\n`);
  writeFileSync(
    consumerProof,
    "import { type Session, sessions } from '@example/sessions-client';\n" +
      "import { isBusy } from '@example/sessions-client/monitoring';\n" +
      "import pkg from '@example/sessions-client/package.json' with { type: 'json' };\n" +
      "import stream from '@example/sessions-client/stream-profile.json' with { type: 'json' };\n" +
      'const revision: string = pkg.version;\n' +
      'const frameBytes: number = stream.maxFrameBytes;\n' +
      'const path: string = sessions.endpoints.list.path;\n' +
      "const busy: boolean = isBusy({ id: 'a', state: 'busy' });\n" +
      '// @ts-expect-error state is a closed enum: an unresolved declaration would make it `any`\n' +
      "const bad: Session = { id: 'a', state: 'nope' };\n" +
      'export { bad, busy, frameBytes, path, revision };\n',
  );
  const options = {
    name: '@example/sessions-client',
    version: '1.0.0',
    entries: {
      '.': join(source, 'index.ts'),
      './monitoring': join(source, 'monitoring.ts'),
    },
    tsconfig: join(fixture, 'tsconfig.json'),
    peerDependencies: { stitchkit: `^${framework}`, zod: '^4.0.0' },
    outDir: join(work, 'out'),
    files: { 'stream-profile.json': profile },
    // The archive's own manifest and a data file, imported by name like the entries.
    exportedFiles: ['./package.json', './stream-profile.json'],
    proof: {
      typecheck: [consumerProof],
      browserEntries: ['.', './monitoring'],
      exports: { '.': ['sessions'], './monitoring': ['isBusy'] },
      types: ['@types/node'],
    },
  };

  const isTempTsconfig = (name) =>
    name.endsWith('.tsconfig.json') && name !== 'tsconfig.json';
  const tempTsconfigsAppeared = new Set();
  const fixtureWatcher = watch(fixture, (_event, filename) => {
    if (filename && isTempTsconfig(String(filename))) {
      tempTsconfigsAppeared.add(String(filename));
    }
  });
  let built;
  try {
    built = await buildClientPackage(options);
  } finally {
    fixtureWatcher.close();
  }
  assert.deepEqual([...tempTsconfigsAppeared], []);
  assert.deepEqual(readdirSync(fixture).filter(isTempTsconfig), []);
  // The contract, its schema and its error class are one object across both entries.
  assert.deepEqual(built.sharedExports, ['SessionError', 'SessionSchema', 'sessions']);
  assert.deepEqual(built.proof.runtimes, ['node', 'bun']);
  assert.deepEqual(built.proof.browser, {
    entries: ['.', './monitoring'],
    target: 'browser',
    execution: 'node:vm',
  });
  assert.deepEqual(built.proof.resolutions, ['bundler', 'NodeNext']);
  assert.deepEqual(built.proof.exportedFiles, [
    './package.json',
    './stream-profile.json',
  ]);
  assert.deepEqual(built.exports['./package.json'], ['default']);
  assert.equal(built.proof.externals.stitchkit, framework);
  // Nothing of the framework or of zod is in the package: three modules of the client itself.
  assert.deepEqual(
    built.modules.map((module) => module.slice(source.length + 1)),
    ['contract.ts', 'index.ts', 'monitoring.ts'],
  );
  assert.ok(built.files.every((file) => !file.path.includes('node_modules')));
  assert.ok(
    built.bytes < 4096,
    `archive of ${built.bytes} bytes carries more than the client`,
  );

  const sdkProof = join(work, 'sdk-proof.ts');
  writeFileSync(
    sdkProof,
    `
    import { sdk } from '@example/projected';
    const api = sdk({ baseUrl: 'https://service.test' });
    const text: Promise<string> = api.account.grants();
    const number: Promise<number> = api.admin.grants({id: 1});
    const signal = AbortSignal.abort();
    api.admin.ping();
    api.admin.lookup({id:'i'});
    api.admin.lookup({slug:'s'});
    api.admin.search();
    api.admin.search({query:'term'});
    // @ts-expect-error a disjoint union still requires one of its variants
    api.admin.lookup();
    api.account.empty();
    api.account.grants({}, {signal});
    api.admin.run({value:'before parsing'}, {signal});
    // @ts-expect-error input is required
    api.admin.grants();
    // @ts-expect-error wire value precedes the string transform
    api.admin.run({value:2});
    // @ts-expect-error another namespace owns run
    api.account.run({value:'x'});
    // @ts-expect-error the CLI-only operation is absent
    api.account.hidden();
    // @ts-expect-error the result is concrete
    const wrong: Promise<number> = api.account.grants();
    // @ts-expect-error only signal is exposed
    api.account.empty({}, {timeout: 200});
    const request = {signal, timeout: 1};
    // @ts-expect-error named options cannot carry transport overrides
    api.admin.ping({}, request);
    // @ts-expect-error a top-level array is not a request argument object
    api.admin.list(['a']);
    // @ts-expect-error ping takes no fields
    api.admin.ping({id:1});
  `,
  );
  const projected = await buildClientPackage({
    name: '@example/projected',
    version: '1.0.0',
    entries: {
      '.': join(source, 'sdk.ts'),
      './inferred': join(source, 'sdk-inferred.ts'),
    },
    tsconfig: options.tsconfig,
    peerDependencies: options.peerDependencies,
    outDir: options.outDir,
    proof: {
      typecheck: [sdkProof, join(source, 'sdk-prepare.ts')],
      types: ['@types/node'],
    },
  });
  const size = (name) =>
    projected.files.find((file) => file.path.endsWith(`/${name}.d.ts`))?.bytes;
  assert.ok(size('sdk') > 0 && size('sdk') < size('sdk-inferred'));
  console.log(
    'SDK declaration bytes, named and inferred',
    size('sdk'),
    size('sdk-inferred'),
  );

  // Only the installed browser bundle follows zod past the peer boundary. The rule names a part of
  // zod that zod alone imports: `zod/v4/core` is a public subpath the framework imports itself.
  await assert.rejects(
    buildClientPackage({
      ...options,
      proof: { browserEntries: ['.'] },
      forbiddenModules: ['zod/v4/classic'],
    }),
    (error) =>
      error instanceof ForbiddenModuleError &&
      error.subpath === '.' &&
      error.rule === 'zod/v4/classic' &&
      error.module.includes('/node_modules/zod/v4/classic/') &&
      error.importedBy?.includes('/node_modules/zod/'),
  );
  assert.equal(existsSync(built.tarball), false);

  // A subpath of the external peer is refused by the import that names it.
  await assert.rejects(
    buildClientPackage({ ...options, forbiddenModules: ['stitchkit/contract'] }),
    (error) =>
      error instanceof ForbiddenModuleError &&
      error.module === 'stitchkit/contract' &&
      error.importedBy.endsWith('contract.ts'),
  );
  // The runtime graph never imports this peer subpath. Only the declaration does.
  await assert.rejects(
    buildClientPackage({ ...options, forbiddenModules: ['stitchkit/http'] }),
    (error) =>
      error instanceof ForbiddenModuleError &&
      error.module === 'stitchkit/http' &&
      error.rule === 'stitchkit/http' &&
      error.importedBy === 'dist/src/client-package/index.d.ts',
  );
  // A range the installed framework is outside of is a typed refusal, and leaves no archive.
  await assert.rejects(
    buildClientPackage({
      ...options,
      peerDependencies: { ...options.peerDependencies, stitchkit: '^999.0.0' },
    }),
    (error) =>
      error instanceof ClientPackageError &&
      error.reason === 'peer-range' &&
      error.details.package === 'stitchkit',
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log('packed client package: ok');
