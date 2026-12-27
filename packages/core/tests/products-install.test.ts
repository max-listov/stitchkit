/**
 * The product installer against real installers, in a home folder of its own: what it refuses
 * before anything is written, what it runs and in which order, and what it says when an
 * installation ends in a way nobody saw.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { runNativeCommand } from '../src/entrypoints/process';
import {
  type ProductInstallEvent,
  ProductInstallEventSchema,
  type ProductSource,
  ProductStateSchema,
} from '../src/entrypoints/products';
import {
  createLocalProductMachine,
  createProductInstaller,
  type InstallableProduct,
  type ProductInstallerOptions,
  type ProductMachine,
} from '../src/entrypoints/products/install';
import { readScript } from '../src/products/machine-script';
import {
  applyOne,
  installerEnv,
  planOne,
  productDescription,
  ReleaseShelf,
  signingKey,
  statusOne,
} from './support/product-release';

// Each installation runs the real installer and several shells, about two seconds on a free machine.
setDefaultTimeout(30_000);

const GITHUB: ProductSource = { kind: 'github-release' };
const key = signingKey();
const nextKey = signingKey();
const stranger = signingKey();
const keys = [key];

let shelf: ReleaseShelf;
beforeEach(() => {
  shelf = new ReleaseShelf();
});
afterEach(() => shelf.remove());

function machine(env: Record<string, string> = {}): ProductMachine {
  return createLocalProductMachine({
    env: { ...installerEnv(shelf), ...env },
  });
}
function entry(tool: string, source = GITHUB, publicKeys = { 'demo-1': key.publicKey }) {
  return {
    product: productDescription(tool, publicKeys),
    source,
  } satisfies InstallableProduct;
}
function installer(options: Partial<ProductInstallerOptions> = {}) {
  return createProductInstaller({
    machine: machine(),
    products: [entry('demo')],
    fetch: shelf.fetch,
    gh: false,
    ...options,
  });
}
/** Plan and apply, as a person who read the plan would. */
async function install(
  products: ReturnType<typeof installer>,
  request: { product: string; version?: string } = { product: 'demo' },
) {
  const plan = await planOne(products, request);
  return applyOne(products, { ...request, digest: plan.digest ?? 'none' });
}
const written = () => readdirSync(shelf.home);

describe('a clean home folder', () => {
  test('plan, install, and the same again is a noop', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys });
    const products = installer();
    expect(await statusOne(products, 'demo')).toMatchObject({
      presence: 'absent',
      latestVersion: '1.0.0',
      update: null,
    });
    const plan = await planOne(products, { product: 'demo' });
    expect(plan).toMatchObject({
      action: 'install',
      fromVersion: null,
      toVersion: '1.0.0',
      steps: [{ product: 'demo', keyId: 'demo-1', source: 'github-release' }],
    });
    expect(written()).toEqual([]);

    const events: ProductInstallEvent[] = [];
    const outcome = await applyOne(products, {
      product: 'demo',
      digest: plan.digest ?? '',
      onEvent: (event) => events.push(ProductInstallEventSchema.parse(event)),
    });
    expect(outcome).toMatchObject({
      outcome: 'done',
      steps: [{ outcome: 'done', observedVersion: '1.0.0', reason: null }],
    });
    expect(events[0]).toMatchObject({ type: 'step-started', index: 1, total: 1 });
    expect(events.at(-1)).toMatchObject({
      type: 'step-finished',
      result: { outcome: 'done' },
    });
    expect(
      events.some(
        (event) => event.type === 'output' && event.text.includes('installing demo'),
      ),
    ).toBe(true);

    expect(await planOne(products, { product: 'demo' })).toMatchObject({
      action: 'noop',
      steps: [],
      digest: null,
    });
    expect(ProductStateSchema.parse(await statusOne(products, 'demo'))).toMatchObject({
      presence: 'installed',
      version: '1.0.0',
      update: 'current',
      status: { daemonState: 'running' },
    });
  });

  test('a folder and a release with the same files plan and install the same', async () => {
    const folder = shelf.publish({ tool: 'demo', version: '1.0.0', keys });
    const fromRelease = await planOne(installer(), { product: 'demo' });
    const offline = installer({
      products: [entry('demo', { kind: 'folder', path: folder })],
      fetch: () => Promise.reject(new Error('no network')),
    });
    const fromFolder = await planOne(offline, { product: 'demo' });
    expect<unknown>(fromFolder.steps).toEqual(
      fromRelease.steps.map((step) => ({ ...step, source: 'folder' })),
    );
    expect(fromFolder.steps).toHaveLength(1);
    // The place is part of what was confirmed.
    expect(fromFolder.digest).not.toBe(fromRelease.digest);
    expect((await install(offline)).outcome).toBe('done');
    const installed = readFileSync(join(shelf.home, '.local/bin/demo'), 'utf8');
    expect(installed).toBe(readFileSync(join(folder, 'demo'), 'utf8'));
  });
});

describe('refused before anything is written', () => {
  const folderOf = (name: string) => {
    const copy = join(shelf.root, name);
    cpSync(shelf.folder('demo', '1.0.0'), copy, { recursive: true });
    return copy;
  };

  test('a signature of somebody else', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys: [stranger] });
    const plan = await planOne(installer(), { product: 'demo' });
    expect(plan).toMatchObject({
      action: 'refused',
      refusal: { code: 'release-unverified' },
      digest: null,
    });
    expect(written()).toEqual([]);
  });

  test.each(['demo', 'install.sh', 'manifest.json'])(
    'a changed %s in a folder',
    async (name) => {
      shelf.publish({ tool: 'demo', version: '1.0.0', keys });
      const folder = folderOf('changed');
      appendFileSync(join(folder, name), '\n');
      const products = installer({
        products: [entry('demo', { kind: 'folder', path: folder })],
      });
      expect(await planOne(products, { product: 'demo' })).toMatchObject({
        refusal: { code: 'release-unverified' },
      });
      expect(written()).toEqual([]);
    },
  );

  test('a folder with a file missing', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys, manifest: {} });
    const folder = join(shelf.root, 'short');
    mkdirSync(folder);
    for (const name of ['install.sh', 'manifest.json', 'SHA256SUMS', 'SHA256SUMS.sig'])
      copyFileSync(join(shelf.folder('demo', '1.0.0'), name), join(folder, name));
    const products = installer({
      products: [entry('demo', { kind: 'folder', path: folder })],
    });
    expect((await planOne(products, { product: 'demo' })).refusal).toEqual({
      code: 'release-unavailable',
      reason: expect.stringContaining('demo'),
    });
  });

  describe('a folder with builds for several machines', () => {
    const builds = [
      { platform: 'darwin', arch: 'arm64' },
      { platform: 'darwin', arch: 'x64' },
      { platform: 'linux', arch: 'arm64' },
      { platform: 'linux', arch: 'any' },
    ];
    const darwin = ['build-darwin-arm64', 'build-darwin-x64'];
    const linux = ['build-linux-arm64', 'build-linux-any'];
    /** An installer on a machine whose `uname` answers this, over a folder without `missing`. */
    const on = (
      os: string,
      arch: string,
      missing: readonly string[],
      changed?: string,
    ) => {
      shelf.publish({ tool: 'demo', version: '1.0.0', keys, builds });
      const folder = folderOf('partial');
      for (const name of missing) rmSync(join(folder, name));
      if (changed) appendFileSync(join(folder, changed), '\n');
      const bin = join(shelf.home, '.local/bin');
      mkdirSync(bin, { recursive: true });
      const answer = `#!/bin/sh\nif [ "$1" = -m ]; then echo ${arch}; else echo ${os}; fi\n`;
      writeFileSync(join(bin, 'uname'), answer, { mode: 0o755 });
      return installer({ products: [entry('demo', { kind: 'folder', path: folder })] });
    };

    test.each([
      ['Darwin', 'arm64', ['build-darwin-x64', ...linux]],
      ['Darwin', 'x86_64', ['build-darwin-arm64', ...linux]],
      ['Linux', 'aarch64', darwin],
      ['Linux', 'x86_64', ['build-linux-arm64', ...darwin]],
    ])('%s %s installs without the builds for the others', async (os, arch, missing) => {
      expect((await install(on(os, arch, missing))).outcome).toBe('done');
    });

    test.each([
      ['Darwin', 'arm64', 'build-darwin-arm64'],
      ['Darwin', 'x86_64', 'build-darwin-x64'],
      ['Linux', 'aarch64', 'build-linux-arm64'],
      ['Linux', 'x86_64', 'build-linux-any'],
    ])('%s %s is refused without %s', async (os, arch, name) => {
      expect((await planOne(on(os, arch, [name]), { product: 'demo' })).refusal).toEqual({
        code: 'release-unavailable',
        reason: expect.stringContaining(`cannot read ${name} in `),
      });
    });

    test.each(['build-darwin-arm64', 'build-linux-any'])(
      'a changed %s is refused, for this machine or another',
      async (name) => {
        const missing = ['build-darwin-x64'];
        const products = on('Darwin', 'arm64', missing, name);
        expect((await planOne(products, { product: 'demo' })).refusal).toEqual({
          code: 'release-unverified',
          reason: expect.stringContaining(`${name} in `),
        });
      },
    );

    test('a build for another machine that is there and cannot be read is refused', async () => {
      const products = on('Darwin', 'arm64', ['build-linux-any']);
      mkdirSync(join(shelf.root, 'partial', 'build-linux-any'));
      expect((await planOne(products, { product: 'demo' })).refusal).toMatchObject({
        code: 'release-unavailable',
      });
    });
  });

  test('an older signed release published under a new tag', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys });
    cpSync(shelf.folder('demo', '1.0.0'), shelf.folder('demo', '2.0.0'), {
      recursive: true,
    });
    const plan = await planOne(installer(), { product: 'demo', version: '2.0.0' });
    expect(plan.refusal).toEqual({
      code: 'release-unverified',
      reason: 'the signed release is demo 1.0.0, not demo 2.0.0',
    });
  });

  test('another product signed with the same key', async () => {
    shelf.publish({ tool: 'other', version: '1.0.0', keys });
    cpSync(join(shelf.root, 'other'), join(shelf.root, 'demo'), { recursive: true });
    const plan = await planOne(installer(), { product: 'demo', version: '1.0.0' });
    expect(plan.refusal?.reason).toBe(
      'the signed release is other 1.0.0, not demo 1.0.0',
    );
  });

  test('a downgrade', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys });
    shelf.publish({ tool: 'demo', version: '1.1.0', keys });
    const products = installer();
    await install(products);
    expect(await planOne(products, { product: 'demo', version: '1.0.0' })).toMatchObject({
      action: 'refused',
      fromVersion: '1.1.0',
      toVersion: '1.0.0',
      refusal: { code: 'downgrade' },
    });
    const outcome = await applyOne(products, {
      product: 'demo',
      version: '1.0.0',
      digest: 'any',
    });
    expect(outcome).toMatchObject({ outcome: 'plan-changed', steps: [] });
  });

  test('a digest of another plan', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys });
    const products = installer();
    const shown = await planOne(products, { product: 'demo' });
    shelf.publish({ tool: 'demo', version: '1.1.0', keys });
    const outcome = await applyOne(products, {
      product: 'demo',
      digest: shown.digest ?? '',
    });
    expect(outcome).toMatchObject({
      outcome: 'plan-changed',
      plan: { products: [{ toVersion: '1.1.0' }] },
    });
    expect(written()).toEqual([]);
  });

  test('a release that cannot be read is not one that is absent', async () => {
    const plan = await planOne(installer(), { product: 'demo' });
    expect(plan.refusal?.code).toBe('release-unavailable');
    expect(plan.refusal?.reason).toContain('404');
  });
});

describe('two signatures while a key changes', () => {
  test('an application with the old key and one with the new key both install it', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys: [key, nextKey] });
    const old = installer();
    const fresh = installer({
      products: [entry('demo', GITHUB, { 'demo-1': nextKey.publicKey })],
    });
    expect((await planOne(old, { product: 'demo' })).action).toBe('install');
    expect((await planOne(fresh, { product: 'demo' })).action).toBe('install');
    // The installer verifies with the same single key, whichever place its signature has.
    expect((await install(fresh)).outcome).toBe('done');
  });

  test('neither of two unknown signatures is enough', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys: [stranger, nextKey] });
    expect((await planOne(installer(), { product: 'demo' })).refusal?.code).toBe(
      'release-unverified',
    );
  });
});

describe('requirements', () => {
  const both = () => [entry('demo'), entry('base')];

  test('go first, and are left alone when they are already there', async () => {
    shelf.publish({ tool: 'base', version: '2.0.0', keys });
    shelf.publish({
      tool: 'demo',
      version: '1.0.0',
      keys,
      requires: [{ tool: 'base', version: '1.5.0' }],
    });
    const products = installer({ products: both() });
    const plan = await planOne(products, { product: 'demo' });
    expect(plan.steps.map((step) => [step.product, step.toVersion])).toEqual([
      ['base', '2.0.0'],
      ['demo', '1.0.0'],
    ]);
    expect((await install(products)).outcome).toBe('done');
    expect(readFileSync(join(shelf.home, 'order'), 'utf8')).toBe('base\ndemo\n');

    shelf.publish({ tool: 'base', version: '3.0.0', keys });
    shelf.publish({
      tool: 'demo',
      version: '1.1.0',
      keys,
      requires: [{ tool: 'base', version: '2.0.0' }],
    });
    const update = await planOne(products, { product: 'demo' });
    expect(update.steps.map((step) => step.product)).toEqual(['demo']);
  });

  test.each([
    [
      'one the application does not install',
      [entry('demo')],
      '1.0.0',
      'does not install base',
    ],
    ['one that has no such version yet', both, '9.0.0', '2.0.0 is the newest'],
  ])('refuses %s, by name', async (_, products, version, reason) => {
    shelf.publish({ tool: 'base', version: '2.0.0', keys });
    shelf.publish({
      tool: 'demo',
      version: '1.0.0',
      keys,
      requires: [{ tool: 'base', version }],
    });
    const plan = await planOne(
      installer({
        products: typeof products === 'function' ? products() : products,
      }),
      { product: 'demo' },
    );
    expect(plan.refusal?.code).toBe('requirement');
    expect(plan.refusal?.reason).toContain(reason);
    expect(plan.steps).toEqual([]);
  });

  test('refuses a circle', async () => {
    shelf.publish({
      tool: 'base',
      version: '1.0.0',
      keys,
      requires: [{ tool: 'demo', version: '1.0.0' }],
    });
    shelf.publish({
      tool: 'demo',
      version: '1.0.0',
      keys,
      requires: [{ tool: 'base', version: '1.0.0' }],
    });
    const plan = await planOne(installer({ products: both() }), { product: 'demo' });
    expect(plan.refusal?.reason).toContain('demo → base → demo');
  });

  test('a failed requirement stops the plan before the product', async () => {
    shelf.publish({ tool: 'base', version: '1.0.0', keys });
    shelf.publish({
      tool: 'demo',
      version: '1.0.0',
      keys,
      requires: [{ tool: 'base', version: '1.0.0' }],
    });
    const outcome = await install(
      installer({
        products: both(),
        machine: machine({ DEMO_REFUSE: 'not on this machine' }),
      }),
    );
    expect(outcome).toMatchObject({
      outcome: 'refused',
      reason: 'not on this machine',
    });
    expect(outcome.steps.map((step) => [step.product, step.outcome])).toEqual([
      ['base', 'refused'],
      ['demo', 'skipped'],
    ]);
  });
});

describe('limits', () => {
  const limit = { maxVersion: '1.1.0', reason: 'the server runs 1.1.0' };
  const publishAll = (status?: object) => {
    for (const version of ['1.0.0', '1.1.0', '1.2.0'])
      shelf.publish({ tool: 'demo', version, keys, ...(status && { status }) });
  };

  test("the product's own limit is where the update stops", async () => {
    publishAll({ update: limit });
    const products = installer();
    await install(products, { product: 'demo', version: '1.0.0' });
    expect((await statusOne(products, 'demo')).update).toBe('available');
    expect(await planOne(products, { product: 'demo' })).toMatchObject({
      toVersion: '1.1.0',
      limit,
    });
    expect(
      (await planOne(products, { product: 'demo', version: '1.2.0' })).refusal?.code,
    ).toBe('held');
    await install(products);
    expect((await statusOne(products, 'demo')).update).toBe('held');
    expect(await planOne(products, { product: 'demo' })).toMatchObject({
      action: 'noop',
      limit,
    });
  });

  test('an application limits a machine that cannot know yet, requirements included', async () => {
    publishAll();
    const limits = { demo: limit };
    expect(await planOne(installer(), { product: 'demo', limits })).toMatchObject({
      action: 'install',
      toVersion: '1.1.0',
      limit,
    });
    shelf.publish({
      tool: 'suite',
      version: '1.0.0',
      keys,
      requires: [{ tool: 'demo', version: '1.0.0' }],
    });
    const products = installer({ products: [entry('demo'), entry('suite')] });
    const plan = await planOne(products, { product: 'suite', limits });
    expect(plan.steps.map((step) => step.toVersion)).toEqual(['1.1.0', '1.0.0']);
    await install(products, { product: 'demo', version: '1.1.0' });
    expect((await statusOne(products, 'demo', { limits })).update).toBe('held');
    expect((await statusOne(products, 'demo')).update).toBe('available');
  });

  test('of two limits the lower one counts', async () => {
    publishAll({ update: limit });
    const products = installer();
    await install(products, { product: 'demo', version: '1.0.0' });
    const plan = async (maxVersion: string) => {
      const limits = { demo: { maxVersion, reason: 'the application says so' } };
      const { toVersion, action } = await planOne(products, { product: 'demo', limits });
      return [action, toVersion];
    };
    expect(await plan('1.2.0')).toEqual(['update', '1.1.0']);
    expect(await plan('1.0.0')).toEqual(['noop', '1.0.0']);
  });

  test('an application is held to the versions it applies with', async () => {
    publishAll();
    const products = installer();
    const versions = { demo: '1.1.0' };
    const plan = await products.plan({ products: ['demo'], versions });
    const digest = plan.digest ?? '';
    const newest = await products.apply({ products: ['demo'], digest });
    expect(newest.outcome).toBe('plan-changed');
    const outcome = await products.apply({ products: ['demo'], versions, digest });
    expect(outcome.steps[0]?.observedVersion).toBe('1.1.0');
  });

  test('an application is held to the limits it applies with', async () => {
    publishAll();
    const products = installer();
    const limits = { demo: limit };
    const { digest } = await planOne(products, { product: 'demo', limits });
    const confirmed = { product: 'demo', digest: digest ?? '' };
    expect((await applyOne(products, confirmed)).outcome).toBe('plan-changed');
    const outcome = await applyOne(products, { ...confirmed, limits });
    expect(outcome.steps[0]?.observedVersion).toBe('1.1.0');
  });

  test('a folder above the limit is refused: it holds no other version', async () => {
    publishAll();
    const products = installer({
      products: [entry('demo', { kind: 'folder', path: shelf.folder('demo', '1.2.0') })],
    });
    const plan = await planOne(products, { product: 'demo', limits: { demo: limit } });
    expect(plan.refusal).toEqual({
      code: 'held',
      reason: expect.stringContaining('the server runs 1.1.0'),
    });
  });
});

/** Stopping waits up to five seconds where nobody collects orphans, as under the leak gate. */
const STOPPED_INSTALLER_MS = 20_000;

describe('an installation that ends badly', () => {
  const withOld = async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys });
    await install(installer());
    shelf.publish({ tool: 'demo', version: '1.1.0', keys });
  };
  const stopAfterOutput = async (env: Record<string, string>, text: string) => {
    const products = installer({ machine: machine(env) });
    const { digest } = await planOne(products, { product: 'demo' });
    const stop = new AbortController();
    return applyOne(products, {
      product: 'demo',
      digest: digest ?? '',
      signal: stop.signal,
      onEvent: (event) => {
        if (event.type === 'output' && event.text.includes(text))
          setTimeout(() => stop.abort(), 200);
      },
    });
  };

  test(
    'cancelled before the change: the previous version works, and it says so',
    async () => {
      await withOld();
      const outcome = await stopAfterOutput({ DEMO_HANG_BEFORE: '1' }, 'installing');
      expect(outcome).toMatchObject({
        outcome: 'cancelled',
        steps: [{ fromVersion: '1.0.0', observedVersion: '1.0.0' }],
      });
      // The lock went with the installer, so the next one runs.
      expect((await install(installer())).outcome).toBe('done');
    },
    STOPPED_INSTALLER_MS,
  );

  test(
    'cancelled after the change is unknown, never a success',
    async () => {
      await withOld();
      const outcome = await stopAfterOutput({ DEMO_HANG_AFTER: '1' }, 'installing');
      expect(outcome).toMatchObject({
        outcome: 'unknown',
        steps: [{ observedVersion: '1.1.0' }],
      });
    },
    STOPPED_INSTALLER_MS,
  );

  test('a machine that answers a cancellation with a code is still cancelled', async () => {
    await withOld();
    const local = machine();
    const stop = new AbortController();
    const products = installer({
      machine: {
        ...local,
        run: async (command) => {
          if (!command.script.includes('install.sh')) return local.run(command);
          stop.abort();
          return { exitCode: 255 };
        },
      },
    });
    const { digest } = await planOne(products, { product: 'demo' });
    const request = { product: 'demo', digest: digest ?? '', signal: stop.signal };
    expect((await applyOne(products, request)).outcome).toBe('cancelled');
  });

  test(
    'a step past its time fails and is stopped',
    async () => {
      await withOld();
      const outcome = await install(
        installer({ machine: machine({ DEMO_HANG_BEFORE: '1' }), installTimeoutMs: 500 }),
      );
      expect(outcome).toMatchObject({
        outcome: 'failed',
        steps: [{ observedVersion: '1.0.0' }],
      });
      expect(outcome.reason).toContain('500 ms');
    },
    STOPPED_INSTALLER_MS,
  );

  test('a success the machine does not confirm is a failure', async () => {
    await withOld();
    const outcome = await install(installer({ machine: machine({ DEMO_LIE: '1' }) }));
    expect(outcome).toMatchObject({
      outcome: 'failed',
      steps: [{ observedVersion: '1.0.0' }],
    });
  });

  test('two at once: the second is refused with the reason of the installer', async () => {
    await withOld();
    mkdirSync(join(shelf.home, '.demo.lock'));
    expect(await install(installer())).toMatchObject({
      outcome: 'refused',
      reason: 'another installation is running',
    });
  });

  test('a machine that goes away during the installation leaves an unknown end', async () => {
    await withOld();
    const local = machine();
    let gone = false;
    const products = installer({
      machine: {
        ...local,
        run: (command) => {
          if (command.script.includes('install.sh')) gone = true;
          return gone ? Promise.reject(new Error('connection lost')) : local.run(command);
        },
      },
    });
    const outcome = await install(products);
    expect(outcome).toMatchObject({
      outcome: 'unknown',
      steps: [{ observedVersion: null }],
    });
    expect(outcome.reason).toContain('connection lost');
  });

  test('an observer that throws does not stop it', async () => {
    await withOld();
    const products = installer();
    const { digest } = await planOne(products, { product: 'demo' });
    const outcome = await applyOne(products, {
      product: 'demo',
      digest: digest ?? '',
      onEvent: () => {
        throw new Error('the screen is gone');
      },
    });
    expect(outcome.outcome).toBe('done');
  });

  test('the environment of the application stays with it', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys });
    process.env.DEMO_SECRET = 'x';
    try {
      const products = installer();
      const { digest } = await planOne(products, { product: 'demo' });
      let output = '';
      await applyOne(products, {
        product: 'demo',
        digest: digest ?? '',
        onEvent: (event) => {
          if (event.type === 'output') output += event.text;
        },
      });
      expect(output).toContain('installing demo');
      expect(output).not.toContain('secret seen');
    } finally {
      delete process.env.DEMO_SECRET;
    }
  });
});

describe('status', () => {
  const command = (body: string, name = 'demo') => {
    mkdirSync(join(shelf.home, '.local/bin'), { recursive: true });
    const path = join(shelf.home, '.local/bin', name);
    writeFileSync(path, `#!/bin/bash\n${body}\n`);
    chmodSync(path, 0o755);
  };

  test('a product older than the contract still has its version, and can be updated', async () => {
    shelf.publish({ tool: 'demo', version: '2.0.0', keys });
    command(
      '[ "$1" = --version ] && echo "demo v1.4.0" && exit 0; echo "unknown option" >&2; exit 2',
    );
    const state = await statusOne(installer(), 'demo');
    expect(state).toMatchObject({
      presence: 'installed',
      version: '1.4.0',
      status: null,
      update: 'available',
    });
    expect(state.reason).toContain('exited 2');
    expect((await planOne(installer(), { product: 'demo' })).action).toBe('update');
  });

  test('a command that answers nothing readable is unknown, and nothing is installed over it', async () => {
    shelf.publish({ tool: 'demo', version: '2.0.0', keys });
    command('echo broken; exit 1');
    expect(await statusOne(installer(), 'demo')).toMatchObject({
      presence: 'unknown',
      update: 'unknown',
    });
    expect((await planOne(installer(), { product: 'demo' })).refusal?.code).toBe(
      'state-unknown',
    );
  });

  test('a status that hangs costs its own time only', async () => {
    command('[ "$1" = --version ] && echo "demo 1.4.0" && exit 0; sleep 60');
    const state = await statusOne(installer(), 'demo', { checkLatest: false });
    expect(state).toMatchObject({
      presence: 'installed',
      version: '1.4.0',
      latestVersion: null,
    });
    expect(state.reason).toContain('did not answer in time');
  }, 15_000);

  test('every reason is one line, with the first violation and a count of the rest', async () => {
    shelf.publish({
      tool: 'demo',
      version: '2.0.0',
      keys,
      manifest: { builtAt: 1, requires: 1 },
    });
    command('[ "$1" = --version ] && echo "demo 1.4.0" && exit 0; echo "{}"');
    const state = await statusOne(installer(), 'demo');
    expect(state.reason).toMatch(
      /^demo status --brief --json does not follow .*: tool: .* \(and 4 more\)$/,
    );
    expect(state.latestReason).toMatch(
      /^manifest\.json does not follow .* \(and 1 more\)$/,
    );
    const broken: ProductMachine = {
      id: 'far',
      run: () => Promise.reject(new Error('ssh failed:\n  no route\n')),
    };
    const far = await statusOne(installer({ machine: broken }), 'demo', {
      checkLatest: false,
    });
    expect(far.reason).toBe('far could not be read: ssh failed: no route');
  });

  test('a read leaves no process behind', async () => {
    command('echo "demo 1.4.0"');
    const result = await runNativeCommand({
      executable: '/bin/bash',
      args: ['-s'],
      env: installerEnv(shelf),
      stdin: new TextEncoder().encode(
        readScript('@test', [{ id: 'demo', command: 'demo', brief: true }]),
      ),
      timeoutMs: 4_000,
    });
    expect(result).toMatchObject({ exitCode: 0, descendantsStopped: false });
  });

  test('a machine that does not answer is not a machine without the product', async () => {
    const products = installer({
      machine: { id: 'far', run: () => Promise.reject(new Error('no route')) },
    });
    const state = await statusOne(products, 'demo', { checkLatest: false });
    expect(state).toMatchObject({
      presence: 'unknown',
      reason: 'far could not be read: no route',
    });
    expect(shelf.requested).toEqual([]);
  });

  test('a machine that takes too long is given up on', async () => {
    const products = installer({
      readTimeoutMs: 100,
      machine: {
        id: 'slow',
        run: ({ signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      },
    });
    const state = await statusOne(products, 'demo', { checkLatest: false });
    expect(state.reason).toContain('100 ms');
  });

  test('a cancelled read is a cancellation, not an unknown machine', async () => {
    const signal = AbortSignal.abort(new Error('the page was closed'));
    await expect(statusOne(installer(), 'demo', { signal })).rejects.toThrow(
      'the page was closed',
    );
    await expect(planOne(installer(), { product: 'demo', signal })).rejects.toThrow(
      'the page was closed',
    );
  });

  test('the local machine takes the name it is given', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys });
    const { run } = machine();
    const named = createLocalProductMachine({ id: 'this-mac' });
    const plan = await planOne(installer({ machine: { ...named, run } }), {
      product: 'demo',
    });
    expect(plan.machine).toBe('this-mac');
    expect(createLocalProductMachine().id).toBe('local');
  });

  test('a command that has another name on each system is asked by the name of the machine', async () => {
    command('echo "demo 1.4.0"', 'demo mac');
    command('echo "demo 2.0.0"', 'demo-agent');
    const product = {
      ...productDescription('demo', { a: key.publicKey }),
      command: { darwin: '~/.local/bin/demo mac', linux: 'demo-agent' },
    };
    const versionOn = async (system: string) => {
      const { id, run } = machine();
      const uname = `uname() { if [ "$1" = -s ]; then echo ${system}; else command uname "$@"; fi; }`;
      const products = installer({
        products: [{ product, source: GITHUB }],
        machine: {
          id,
          run: (asked) => run({ ...asked, script: `${uname}\n${asked.script}` }),
        },
      });
      return (await statusOne(products, 'demo', { checkLatest: false })).version;
    };
    expect(await versionOn('Darwin')).toBe('1.4.0');
    expect(await versionOn('Linux')).toBe('2.0.0');
  });

  test('a command given by its path is found there', async () => {
    command('echo "demo 1.4.0"');
    const product = {
      ...productDescription('demo', { a: key.publicKey }),
      command: '~/.local/bin/demo',
    };
    const products = installer({ products: [{ product, source: GITHUB }] });
    expect((await statusOne(products, 'demo', { checkLatest: false })).version).toBe(
      '1.4.0',
    );
  });
});

describe('a machine the application reaches itself', () => {
  test('gets one script, and a folder only when it can read one', async () => {
    const folder = shelf.publish({ tool: 'demo', version: '1.0.0', keys });
    const products = [entry('demo', { kind: 'folder', path: folder })];
    const { run } = machine();
    const blind = installer({ products, machine: { id: 'far', run } });
    expect((await planOne(blind, { product: 'demo' })).refusal?.reason).toContain(
      'far cannot read a folder',
    );

    const far = join(shelf.root, 'far');
    const sharing = installer({
      products,
      machine: {
        id: 'far',
        run,
        shareFolder: async (path) => {
          cpSync(path, far, { recursive: true });
          return far;
        },
      },
    });
    expect((await install(sharing)).outcome).toBe('done');
    expect(existsSync(join(far, 'SHA256SUMS'))).toBe(true);
  });

  test('a plan for one machine does not confirm another', async () => {
    shelf.publish({ tool: 'demo', version: '1.0.0', keys });
    const plan = (id: string) =>
      planOne(installer({ machine: { ...machine(), id } }), { product: 'demo' });
    expect((await plan('one')).digest).not.toBe((await plan('two')).digest);
    expect((await plan('one')).machine).toBe('one');
  });
});

describe('a wrong setup is refused where it is written', () => {
  test.each([
    [
      'a product described twice',
      { products: [entry('demo'), entry('demo')] },
      'described twice',
    ],
    [
      'a key that is no key',
      { products: [entry('demo', GITHUB, { 'demo-1': 'PEM' })] },
      'demo-1',
    ],
    [
      'a relative folder',
      { products: [entry('demo', { kind: 'folder', path: 'dist' })] },
      'absolute',
    ],
    ['a deadline that is no time', { readTimeoutMs: 0 }, 'readTimeoutMs'],
    ['an installation without time', { installTimeoutMs: 2 ** 31 }, 'installTimeoutMs'],
  ])('%s', (_, options, message) => {
    expect(() => installer(options)).toThrow(message);
  });

  test('a product nobody passed', async () => {
    await expect(statusOne(installer(), 'other')).rejects.toThrow('other');
    await expect(planOne(installer(), { product: 'other' })).rejects.toThrow('other');
  });
});
