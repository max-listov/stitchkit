import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearStaleStore, lockedStoreNames, staleStoreEntries } from './starter-store';

const LOCK = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "starter" },
    "packages/backend": { "name": "@app/backend" },
  },
  "packages": {
    "@app/backend": ["@app/backend@workspace:packages/backend"],
    "@types/react": ["@types/react@19.3.3", "", {}, "sha512-a"],
    "next": ["next@16.5.1", "", { "dependencies": {} }, "sha512-b"],
    "stitchdevkit": ["stitchdevkit@../../../.devkit/dev-tarballs/stitchdevkit-dev-d637d84c4d37.tgz", {}],
    "stitchkit": ["stitchkit@0.147.0", "", {}, "sha512-c"],
  },
}
`;

describe('the starter store against its bun.lock', () => {
  test('a store entry is the resolution with every slash as a plus', () => {
    expect(lockedStoreNames(LOCK)).toEqual(
      new Set([
        '@app+backend@workspace:packages+backend',
        '@types+react@19.3.3',
        'next@16.5.1',
        'stitchdevkit@..+..+..+.devkit+dev-tarballs+stitchdevkit-dev-d637d84c4d37.tgz',
        'stitchkit@0.147.0',
      ]),
    );
  });

  test('older versions, earlier peer sets and former previews are stale; the locked ones are not', () => {
    const store = [
      '@types+react@19.3.3',
      'next@16.5.0+2dd3b6066f61492e',
      'next@16.5.1+ff181aadbfa45275',
      'node_modules',
      'stitchdevkit@..+..+..+.devkit+dev-tarballs+stitchdevkit-dev-7d7d95679b97.tgz+120bf711153f513e',
      'stitchdevkit@..+..+..+.devkit+dev-tarballs+stitchdevkit-dev-d637d84c4d37.tgz+ba350630255c17d9',
      'stitchkit@0.146.0+d4694ad03da6f0f0',
      'stitchkit@0.147.0+d4694ad03da6f0f0',
    ];
    expect(staleStoreEntries(store, LOCK)).toEqual([
      'next@16.5.0+2dd3b6066f61492e',
      'stitchdevkit@..+..+..+.devkit+dev-tarballs+stitchdevkit-dev-7d7d95679b97.tgz+120bf711153f513e',
      'stitchkit@0.146.0+d4694ad03da6f0f0',
    ]);
  });
});

describe('clearStaleStore', () => {
  let root = '';
  afterEach(async () => {
    if (root) await rm(root, { force: true, recursive: true });
  });

  async function install(storeEntries: readonly string[]): Promise<void> {
    root = await mkdtemp(join(tmpdir(), 'starter-store-'));
    await writeFile(join(root, 'bun.lock'), LOCK);
    for (const entry of storeEntries) {
      await mkdir(join(root, 'node_modules/.bun', entry, 'node_modules'), {
        recursive: true,
      });
    }
    await mkdir(join(root, 'packages/backend/node_modules'), { recursive: true });
  }

  test('a store holding only locked packages is kept', async () => {
    await install(['next@16.5.1+ff181aadbfa45275', 'stitchkit@0.147.0+d4694ad03da6f0f0']);
    expect(await clearStaleStore(root)).toEqual([]);
    expect(existsSync(join(root, 'node_modules/.bun'))).toBe(true);
    expect(existsSync(join(root, 'packages/backend/node_modules'))).toBe(true);
  });

  test('a store with a version the lockfile left behind is removed with every workspace install', async () => {
    await install([
      'stitchkit@0.146.0+d4694ad03da6f0f0',
      'stitchkit@0.147.0+d4694ad03da6f0f0',
    ]);
    expect(await clearStaleStore(root)).toEqual(['stitchkit@0.146.0+d4694ad03da6f0f0']);
    expect(existsSync(join(root, 'node_modules'))).toBe(false);
    expect(existsSync(join(root, 'packages/backend/node_modules'))).toBe(false);
    expect(existsSync(join(root, 'bun.lock'))).toBe(true);
  });

  test('an install without an isolated store (the hoisted linker) is left alone', async () => {
    root = await mkdtemp(join(tmpdir(), 'starter-store-'));
    await writeFile(join(root, 'bun.lock'), LOCK);
    await mkdir(join(root, 'node_modules/stitchkit'), { recursive: true });
    expect(await clearStaleStore(root)).toEqual([]);
    expect(existsSync(join(root, 'node_modules/stitchkit'))).toBe(true);
  });
});
