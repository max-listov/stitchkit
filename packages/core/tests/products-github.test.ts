/**
 * Where a release on GitHub is read from: without an account first, with the one of `gh` when the
 * repository is private, and by its tags when a second product shares the repository.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProductDescription } from '../src/entrypoints/products';
import { ProductDescriptionSchema } from '../src/entrypoints/products';
import {
  createLocalProductMachine,
  createProductInstaller,
} from '../src/entrypoints/products/install';
import {
  installerEnv,
  planOne,
  productDescription,
  ReleaseShelf,
  signingKey,
  statusOne,
} from './support/product-release';

const key = signingKey();
let shelf: ReleaseShelf;
beforeEach(() => {
  shelf = new ReleaseShelf();
});
afterEach(() => shelf.remove());

const asked = () => join(shelf.root, 'gh.log');

/** A `gh` that is signed in and answers from the shelf, or one that is not. */
function gh(signedIn: boolean): string {
  const path = join(shelf.root, 'gh');
  writeFileSync(
    path,
    signedIn
      ? `#!/bin/bash
echo "$*" >>"${asked()}"
if [ "$1 $2" = "release download" ]; then cat "${shelf.root}/demo/$3/$7"; exit; fi
if [ "$1 $2" = "release view" ]; then echo v1.2.0; exit; fi
printf 'refs/tags/agent-v0.9.0\\nrefs/tags/agent-v0.10.0\\n'
`
      : '#!/bin/bash\necho "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4\n',
  );
  chmodSync(path, 0o755);
  return path;
}

function installer(
  options: {
    fetch?: typeof shelf.fetch;
    gh?: string | false;
    product?: Partial<ProductDescription>;
  } = {},
) {
  return createProductInstaller({
    machine: createLocalProductMachine({ env: installerEnv(shelf) }),
    products: [
      {
        product: {
          ...productDescription('demo', { 'demo-1': key.publicKey }),
          ...options.product,
        },
        source: { kind: 'github-release' },
      },
    ],
    fetch: options.fetch ?? shelf.fetch,
    gh: options.gh ?? false,
  });
}

const notFound = async () => new Response('Not Found', { status: 404 });

describe('a private repository', () => {
  test('is read with the account of gh, the newest version too', async () => {
    shelf.publish({ tool: 'demo', version: '1.2.0', keys: [key] });
    const planned = await planOne(installer({ fetch: notFound, gh: gh(true) }), {
      product: 'demo',
    });
    expect(planned).toMatchObject({ toVersion: '1.2.0', refusal: null });
    const calls = readFileSync(asked(), 'utf8');
    expect(calls).toContain('release view --repo example/demo');
    expect(calls).toContain(
      'release download v1.2.0 --repo example/demo --pattern SHA256SUMS.sig',
    );
  });

  test('without gh signed in is refused, and the reason says what to do', async () => {
    const state = await statusOne(installer({ fetch: notFound, gh: gh(false) }), 'demo');
    expect(state.latestVersion).toBeNull();
    expect(state.latestReason).toContain('example/demo is private');
    expect(state.latestReason).toContain('gh auth login');
  });

  test('a release made for another installer is there, and signing in is not the advice', async () => {
    // It has a tag and a release, and none of the files that are read here.
    const planned = await planOne(installer({ fetch: notFound, gh: gh(true) }), {
      product: 'demo',
    });
    expect(planned.refusal).toMatchObject({ code: 'release-unavailable' });
    expect(planned.refusal?.reason).toContain('has this release (tags/v1.2.0)');
    expect(planned.refusal?.reason).not.toContain('gh auth login');
    // The same in a public repository, without gh.
    const open: typeof shelf.fetch = async (input) =>
      String(input).startsWith('https://api.github.com/')
        ? new Response('{}')
        : notFound();
    const state = await statusOne(installer({ fetch: open }), 'demo');
    expect(state.latestReason).toContain('has this release (latest)');
  });

  test('what gh answers is checked like any release', async () => {
    shelf.publish({ tool: 'demo', version: '1.2.0', keys: [signingKey()] });
    const planned = await planOne(installer({ fetch: notFound, gh: gh(true) }), {
      product: 'demo',
    });
    expect(planned.refusal).toMatchObject({ code: 'release-unverified' });
  });
});

describe('gh is not asked', () => {
  test('when GitHub answers without an account', async () => {
    shelf.publish({ tool: 'demo', version: '1.2.0', keys: [key] });
    await planOne(installer({ gh: gh(true) }), { product: 'demo' });
    expect(existsSync(asked())).toBe(false);
  });

  test('when there is no network, or the application says so', async () => {
    const offline = () => Promise.reject(new Error('no network'));
    const state = await statusOne(installer({ fetch: offline, gh: gh(true) }), 'demo');
    expect(state.latestReason).toContain('no network');
    gh(true);
    const silent = await statusOne(installer({ fetch: notFound, gh: false }), 'demo');
    expect(silent.latestReason).toContain('answered 404');
    expect(existsSync(asked())).toBe(false);
  });
});

describe('a second product of a repository', () => {
  const product = { tagPrefix: 'agent-v' };
  const refs = (...tags: string[]) =>
    new Response(JSON.stringify(tags.map((tag) => ({ ref: `refs/tags/${tag}` }))));
  /** Open the release of `version` under the tag of the second product. */
  const open = (version: string) => {
    const folder = shelf.publish({ tool: 'demo', version, keys: [key] });
    renameSync(folder, join(shelf.root, 'demo', `agent-v${version}`));
  };
  /** GitHub with these tags, and with the releases that are open. */
  const github =
    (...tags: string[]): typeof shelf.fetch =>
    async (input) =>
      String(input).startsWith('https://api.github.com/')
        ? refs(...tags)
        : shelf.fetch(input);

  test('has its newest release among its own tags, never the latest of the repository', async () => {
    open('0.9.0');
    open('0.10.0');
    open('0.11.0-rc.1');
    const seen: string[] = [];
    const answer = github(
      'agent-v0.9.0',
      'agent-v0.10.0',
      'agent-v0.11.0-rc.1',
      'agent-vnext',
    );
    const state = await statusOne(
      installer({
        product,
        fetch: async (input) => {
          seen.push(String(input));
          return answer(input);
        },
      }),
      'demo',
    );
    expect(state.latestVersion).toBe('0.10.0');
    expect(seen).toEqual([
      'https://api.github.com/repos/example/demo/git/matching-refs/tags/agent-v',
      'https://github.com/example/demo/releases/download/agent-v0.10.0/SHA256SUMS',
    ]);
  });

  test('whose newest tag has no release yet stays at the one before', async () => {
    open('0.9.0');
    const tags = github('agent-v0.9.0', 'agent-v0.10.0');
    // Also where `gh` is there and nobody has signed in with it.
    for (const program of [false, gh(false)] as const) {
      const state = await statusOne(
        installer({ product, fetch: tags, gh: program }),
        'demo',
      );
      expect(state.latestVersion).toBe('0.9.0');
    }
    const state = await statusOne(
      installer({ product, fetch: notFound, gh: gh(true) }),
      'demo',
    );
    expect(state.latestVersion).toBe('0.9.0');
  });

  test('is looked for among its five newest tags, and only past a missing release', async () => {
    open('0.1.0');
    const tags = [1, 2, 3, 4, 5, 6].map((minor) => `agent-v0.${minor}.0`);
    const state = await statusOne(installer({ product, fetch: github(...tags) }), 'demo');
    expect(state.latestVersion).toBeNull();
    expect(state.latestReason).toContain('agent-v0.6.0, agent-v0.5.0');
    expect(state.latestReason).not.toContain('agent-v0.1.0');

    const answer = github('agent-v0.1.0', 'agent-v0.2.0');
    const broken = await statusOne(
      installer({
        product,
        fetch: async (input) =>
          String(input).includes('agent-v0.2.0')
            ? new Response('', { status: 503 })
            : answer(input),
      }),
      'demo',
    );
    expect(broken.latestVersion).toBeNull();
    expect(broken.latestReason).toContain('answered 503');
  });

  test('in a private repository, by gh', async () => {
    open('0.10.0');
    const state = await statusOne(
      installer({ product, fetch: notFound, gh: gh(true) }),
      'demo',
    );
    expect(state.latestVersion).toBe('0.10.0');
  });

  test('reads the files of its own tag', async () => {
    const seen: string[] = [];
    await planOne(
      installer({
        product,
        fetch: async (input) => {
          seen.push(String(input));
          return notFound();
        },
      }),
      { product: 'demo', version: '0.10.0' },
    );
    expect(seen).toContain(
      'https://github.com/example/demo/releases/download/agent-v0.10.0/SHA256SUMS',
    );
  });

  test('without a release yet says so', async () => {
    const state = await statusOne(
      installer({ product, fetch: async () => refs() }),
      'demo',
    );
    expect(state.latestReason).toContain('no release tagged agent-v<version>');
  });

  test('a prefix that is not the start of a tag is refused', () => {
    const description = productDescription('demo', { 'demo-1': key.publicKey });
    for (const tagPrefix of ['', '../v', 'a b', '-v', 'v/'])
      expect(
        ProductDescriptionSchema.safeParse({ ...description, tagPrefix }).success,
      ).toBe(false);
  });
});
