/**
 * Bun as a requirement: the archive of this machine, checked against Bun's own checksums and put
 * in place by a rename. The network is a `curl` in the home folder that serves a made-up Bun.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { runNativeCommand } from '../src/entrypoints/process';
import {
  createLocalProductMachine,
  createProductInstaller,
  type ProductInstallerOptions,
  type ProductMachine,
} from '../src/entrypoints/products/install';
import { installBunScript, readBunRelease } from '../src/products/bun-release';
import { zip } from '../src/xlsx/zip';
import {
  applyOne,
  installerEnv,
  planOne,
  productDescription,
  ReleaseShelf,
  signingKey,
  statusOne,
} from './support/product-release';

const VERSION = '99.0.0';
const key = signingKey();
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

let shelf: ReleaseShelf;
let archive: Uint8Array;
let sums: string;
const asked: string[] = [];

beforeEach(async () => {
  shelf = new ReleaseShelf();
  asked.length = 0;
  archive = await zip([
    { name: 'bun-any/bun', content: `#!/bin/bash\necho ${VERSION}\n` },
  ]);
  sums = [
    'bun-linux-x64',
    'bun-linux-x64-baseline',
    'bun-linux-aarch64',
    'bun-darwin-aarch64',
    'bun-darwin-x64',
  ]
    .map((name) => `${sha256(archive)}  ${name}.zip\n`)
    .join('');
  writeFileSync(join(shelf.root, 'bun.zip'), archive);
  const bin = join(shelf.home, '.local/bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/bash\nwhile [ $# -gt 1 ]; do shift; done\ncp "${join(shelf.root, 'bun.zip')}" "$1"\n`,
  );
  chmodSync(join(bin, 'curl'), 0o755);
});
afterEach(() => shelf.remove());

const env = () => installerEnv(shelf);
const fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  asked.push(url);
  // As GitHub's API does.
  if (!new Headers(init?.headers).has('user-agent'))
    return new Response(null, { status: 403 });
  if (url.startsWith('https://api.github.com/'))
    return Response.json({ tag_name: `bun-v${VERSION}` });
  if (url.endsWith('/SHASUMS256.txt')) return new Response(sums);
  return shelf.fetch(url);
};
const installer = (options: Partial<ProductInstallerOptions> = {}) =>
  createProductInstaller({
    machine: createLocalProductMachine({ env: env() }),
    products: [
      {
        product: productDescription('demo', { a: key.publicKey }),
        source: { kind: 'github-release' },
      },
    ],
    fetch,
    gh: false,
    ...options,
  });

describe('a required Bun', () => {
  test('is installed in the version the release names, before the product', async () => {
    shelf.publish({
      tool: 'demo',
      version: '1.0.0',
      keys: [key],
      requires: [{ tool: 'bun', version: VERSION }],
    });
    const products = installer();
    const plan = await planOne(products, { product: 'demo' });
    expect(plan.steps.map((step) => [step.product, step.toVersion, step.keyId])).toEqual([
      ['bun', VERSION, null],
      ['demo', '1.0.0', 'a'],
    ]);
    // The version comes from the signed manifest, so nobody is asked which Bun is the newest.
    expect(asked.some((url) => url.includes('api.github.com'))).toBe(false);
    const outcome = await applyOne(products, {
      product: 'demo',
      digest: plan.digest ?? '',
    });
    expect(outcome.outcome).toBe('done');
    const bin = join(shelf.home, '.bun/bin');
    expect(readFileSync(join(bin, 'bun'), 'utf8')).toContain(VERSION);
    expect(readlinkSync(join(bin, 'bunx'))).toBe('bun');
    expect((await planOne(products, { product: 'demo' })).action).toBe('noop');
  });

  test('goes once, in the higher of two versions, and a product a limit rules out does not raise it', async () => {
    const publish = (tool: string, version: string) =>
      shelf.publish({
        tool,
        version: '1.0.0',
        keys: [key],
        requires: [{ tool: 'bun', version }],
      });
    publish('low', '98.0.0');
    publish('high', VERSION);
    const products = createProductInstaller({
      machine: createLocalProductMachine({ env: env() }),
      products: ['low', 'high'].map((tool) => ({
        product: productDescription(tool, { a: key.publicKey }),
        source: { kind: 'github-release' as const },
      })),
      fetch,
    });
    const plan = async (list: string[], limits = {}) => {
      const { steps } = await products.plan({ products: list, limits });
      return steps.map((step) => `${step.product} ${step.toVersion}`);
    };
    expect(await plan(['low', 'high'])).toEqual([
      'bun 99.0.0',
      'low 1.0.0',
      'high 1.0.0',
    ]);
    expect(await plan(['high', 'low'])).toEqual([
      'bun 99.0.0',
      'high 1.0.0',
      'low 1.0.0',
    ]);
    const limits = { bun: { maxVersion: '98.5.0', reason: 'an old processor' } };
    expect(await plan(['high', 'low'], limits)).toEqual(['bun 98.0.0', 'low 1.0.0']);
  });

  test('can be asked for on its own, in the newest version', async () => {
    const products = installer();
    expect(await planOne(products, { product: 'bun' })).toMatchObject({
      toVersion: VERSION,
    });
    expect(await statusOne(products, 'bun')).toMatchObject({
      latestVersion: VERSION,
      status: null,
    });
  });

  test('an archive that is not the listed one replaces nothing', async () => {
    writeFileSync(join(shelf.root, 'bun.zip'), 'something else');
    const products = installer();
    const plan = await planOne(products, { product: 'bun' });
    const outcome = await applyOne(products, {
      product: 'bun',
      digest: plan.digest ?? '',
    });
    expect(outcome.outcome).toBe('failed');
    expect(outcome.reason).toContain('does not match its checksum');
    expect(existsSync(join(shelf.home, '.bun'))).toBe(false);
  });

  test.each([
    ['that does not run', '#!/bin/bash\nexit 1\n'],
    ['that is empty', ''],
  ])('a build %s replaces nothing', async (_, content) => {
    archive = await zip([{ name: 'bun-any/bun', content }]);
    writeFileSync(join(shelf.root, 'bun.zip'), archive);
    sums = sums.replace(/^[0-9a-f]{64}/gm, sha256(archive));
    const products = installer();
    const plan = await planOne(products, { product: 'bun' });
    const outcome = await applyOne(products, {
      product: 'bun',
      digest: plan.digest ?? '',
    });
    expect(outcome).toMatchObject({ outcome: 'refused' });
    expect(readdirSync(join(shelf.home, '.bun/bin'))).toEqual([]);
  });
});

test('an answer of GitHub that names no version is said so in one line', async () => {
  const reason = async (answer: string) => {
    const products = installer({ fetch: async () => new Response(answer) });
    return (await statusOne(products, 'bun')).latestReason;
  };
  expect(await reason('<html>')).toContain('not JSON');
  expect(await reason('{"tag_name":"canary"}')).toMatch(
    /^Bun's newest release cannot be read: tag_name: .*$/,
  );
});

test('the archive is the one of the machine', async () => {
  const signal = new AbortController().signal;
  const read = (machine: object) =>
    readBunRelease({
      version: VERSION,
      machine: { os: 'linux', arch: 'x64', musl: false, baseline: false, ...machine },
      fetch,
      signal,
    }).then((release) => release.url.split('/').at(-1));
  expect(await read({})).toBe('bun-linux-x64.zip');
  expect(await read({ baseline: true })).toBe('bun-linux-x64-baseline.zip');
  expect(await read({ os: 'darwin', arch: 'arm64' })).toBe('bun-darwin-aarch64.zip');
  await expect(read({ os: 'freebsd' })).rejects.toThrow('freebsd/x64');
  await expect(read({ arch: 'riscv64' })).rejects.toThrow('linux/riscv64');
  await expect(read({ musl: true })).rejects.toThrow('bun-linux-x64-musl.zip');
});

test('the application says whether Bun is for the user or for the machine', async () => {
  const local = createLocalProductMachine({ env: env() });
  const scripts: string[] = [];
  // The script for the whole machine is read here and never run.
  const machine: ProductMachine = {
    id: 'local',
    run: (command) => {
      if (!command.script.includes('bun.zip')) return local.run(command);
      scripts.push(command.script);
      return Promise.resolve({ exitCode: 1 });
    },
  };
  for (const bunLocation of ['home', 'system'] as const) {
    const products = installer({ machine, bunLocation });
    const { digest } = await planOne(products, { product: 'bun' });
    await applyOne(products, { product: 'bun', digest: digest ?? '' });
  }
  expect(scripts.map((script) => script.includes('/usr/local/lib/bun/bin'))).toEqual([
    false,
    true,
  ]);
});

test('a system-wide Bun is found by services, and takes over the copy at home', async () => {
  const root = join(shelf.root, 'system/lib/bun');
  const bin = join(shelf.root, 'system/bin');
  const home = join(shelf.home, '.bun/bin');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'bun'), 'old');
  const release = {
    version: VERSION,
    url: 'https://example.com/bun.zip',
    sha256: sha256(archive),
  };
  const result = await runNativeCommand({
    executable: '/bin/bash',
    args: ['-s'],
    env: env(),
    stdin: new TextEncoder().encode(installBunScript(release, 'system', { root, bin })),
    timeoutMs: 20_000,
  });
  expect(result.exitCode).toBe(0);
  for (const link of [
    join(bin, 'bun'),
    join(bin, 'bunx'),
    join(home, 'bun'),
    join(home, 'bunx'),
  ]) {
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(link, 'utf8')).toContain(VERSION);
  }
});
