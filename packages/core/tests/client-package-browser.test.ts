import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildClientPackage,
  ClientPackageError,
  ForbiddenModuleError,
} from '../src/entrypoints/files/packaging';
import {
  clientPackageOptions,
  createClientProject,
  writeFiles,
} from './support/client-package-fixture';
import { reapAfterEachTest } from './support/process-reaper';

reapAfterEachTest();

let project: string;
beforeEach(async () => {
  project = await createClientProject('extensionless');
});
afterEach(async () => {
  await rm(project, { recursive: true, force: true });
});

test('browser entries must be distinct declared modules before any tool runs', async () => {
  for (const browserEntries of [
    ['./missing'],
    ['./package.json'],
    ['.', '.'],
    [],
  ] as const) {
    await expect(
      buildClientPackage({
        ...clientPackageOptions(project),
        exportedFiles: ['./package.json'],
        proof: { browserEntries },
        executables: { bun: 'no-such-bundler' },
      }),
    ).rejects.toThrow(/browserEntries/);
  }
});

test('only selected entries of the installed client are bundled and executed for browsers', async () => {
  await writeFiles(project, {
    'src/socket.ts':
      'declare const process: {pid: number}; export const pid = process.pid;',
  });
  const base = clientPackageOptions(project);
  const options = {
    ...base,
    entries: { ...base.entries, './socket': join(project, 'src/socket.ts') },
  };
  const built = await buildClientPackage({
    ...options,
    proof: { browserEntries: ['.', './monitoring'] },
  });
  expect(built.proof.browser).toEqual({
    entries: ['.', './monitoring'],
    target: 'browser',
    execution: 'node:vm',
  });
  expect(built.proof.runtimes).toEqual(['node', 'bun']);
  expect(built.proof.resolutions).toEqual(['bundler', 'NodeNext']);
  expect(built.exports['./socket']).toEqual(['pid']);
  expect(built.sharedExports).toEqual(['ControlError', 'SessionSchema']);
  expect(built.proof.externals.zod).toMatch(/^4\./);

  const error = await buildClientPackage({
    ...options,
    proof: { browserEntries: ['.', './socket'] },
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ClientPackageError);
  expect(error).toMatchObject({
    reason: 'install',
    details: {
      stage: 'browser-execution',
      subpath: './socket',
      output: expect.stringContaining('process is not defined'),
    },
  });
  expect(existsSync(built.tarball)).toBe(false);

  const previous = await buildClientPackage({
    ...options,
    runtime: 'bun',
    executables: { node: 'no-such-node' },
  });
  expect(previous.proof).not.toHaveProperty('browser');
  expect(previous.proof.runtimes).toEqual(['bun']);
}, 120_000);

test('a root-only proof executes the installed entry without process', async () => {
  await writeFiles(project, {
    'src/client/index.ts':
      'declare const process: {pid: number}; export const pid = process.pid;',
  });
  const error = await buildClientPackage({
    ...clientPackageOptions(project),
    proof: { browserEntries: ['.'] },
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ClientPackageError);
  expect(error).toMatchObject({
    reason: 'install',
    details: {
      stage: 'browser-execution',
      subpath: '.',
      output: expect.stringContaining('process is not defined'),
    },
  });
}, 60_000);

async function readerProject(browser: string, peer = 'fixture-reader') {
  await writeFiles(project, {
    'src/reader.ts': `export { read } from '${peer}';`,
    [`node_modules/${peer}/package.json`]: JSON.stringify({
      name: peer,
      version: '1.0.0',
      type: 'module',
      exports: {
        '.': { types: './index.d.ts', browser: './browser.js', default: './index.js' },
      },
    }),
    [`node_modules/${peer}/index.d.ts`]: 'export declare function read():string;',
    [`node_modules/${peer}/index.js`]: "export const read = () => 'ok';",
    [`node_modules/${peer}/browser.js`]: browser,
  });
  const base = clientPackageOptions(project);
  return {
    ...base,
    entries: { ...base.entries, './reader': join(project, 'src/reader.ts') },
    peerDependencies: { ...base.peerDependencies, [peer]: '^1.0.0' },
  };
}

test('only selected browser graphs enforce path and RegExp rules inside installed peers', async () => {
  const options = await readerProject(
    "import { value } from './private/only.js'; export const read = () => value;",
  );
  await writeFiles(project, {
    'node_modules/fixture-reader/private/only.js': "export const value = 'browser';",
  });
  const rule = 'fixture-reader/private';
  const proof = { browserEntries: ['.', './monitoring', './reader'] } as const;
  const clean = await buildClientPackage({ ...options, proof });
  expect(clean.proof.browser?.entries).toEqual(proof.browserEntries);
  const adjacent = await buildClientPackage({
    ...options,
    proof,
    forbiddenModules: [
      'fixture-reader/priv',
      'fixture-reader/private-extra',
      /browser-\d+\.mjs$/,
    ],
  });
  expect(adjacent.proof.browser?.entries).toEqual(proof.browserEntries);
  const selected = await buildClientPackage({
    ...options,
    forbiddenModules: [rule],
    proof: { browserEntries: ['.', './monitoring'] },
  });
  expect(selected.proof.browser?.entries).toEqual(['.', './monitoring']);
  const pattern = /fixture-reader\/private\/only\.js$/g;
  pattern.lastIndex = 42;
  for (const [forbidden, browserEntries] of [
    [rule, ['./reader']],
    [pattern, proof.browserEntries],
  ] as const) {
    const error = await buildClientPackage({
      ...options,
      proof: { browserEntries },
      forbiddenModules: [forbidden],
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ForbiddenModuleError);
    expect(error).toMatchObject({
      module: expect.stringContaining('/node_modules/fixture-reader/private/only.js'),
      importedBy: expect.stringContaining('/node_modules/fixture-reader/browser.js'),
      subpath: './reader',
      rule: forbidden,
    });
    expect(existsSync(clean.tarball)).toBe(false);
  }
  expect(pattern.lastIndex).toBe(42);
}, 120_000);

test('a scoped peer subpath refuses a single file before browser initialization', async () => {
  const peer = '@fixture/reader';
  const options = await readerProject(
    "import { value } from './private.js'; export const read = () => value;",
    peer,
  );
  await writeFiles(project, {
    [`node_modules/${peer}/private.js`]: 'export const value = process.pid;',
  });
  const proof = { browserEntries: ['./reader'] } as const;
  const control = await buildClientPackage({
    ...options,
    proof,
    forbiddenModules: [`${peer}/priv`],
  }).catch((cause: unknown) => cause);
  expect(control).toBeInstanceOf(ClientPackageError);
  expect(control).toMatchObject({
    details: {
      stage: 'browser-execution',
      subpath: './reader',
      output: expect.stringContaining('process is not defined'),
    },
  });
  const rule = `${peer}/private`;
  const error = await buildClientPackage({
    ...options,
    proof,
    forbiddenModules: [rule],
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ForbiddenModuleError);
  expect(error).toMatchObject({
    rule,
    subpath: './reader',
    module: expect.stringContaining(`/node_modules/${peer}/private.js`),
    importedBy: expect.stringContaining(`/node_modules/${peer}/browser.js`),
  });
  expect(existsSync(join(options.outDir, 'example-control-client-1.4.0.tgz'))).toBe(
    false,
  );
}, 60_000);

test('the browser build refuses a server import in the installed peer selected by browser conditions', async () => {
  const base = await readerProject(
    "import { readFile } from 'node:fs/promises'; export const read = () => readFile('a');",
  );
  const error = await buildClientPackage({
    ...base,
    proof: { browserEntries: ['.', './reader'] },
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ClientPackageError);
  expect(error).toMatchObject({
    reason: 'build',
    details: {
      stage: 'browser-bundle',
      subpath: './reader',
      output: expect.stringContaining('node:fs/promises'),
    },
  });
  expect(existsSync(join(base.outDir, 'example-control-client-1.4.0.tgz'))).toBe(false);
}, 60_000);
