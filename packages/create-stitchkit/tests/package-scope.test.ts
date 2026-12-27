import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../src/cli';
import { DatabaseSchema, ExampleSchema } from '../src/options';

const created: string[] = [];

afterEach(async () => {
  await Promise.all(
    created.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function placeholderFiles(directory: string): Promise<string[]> {
  const matches: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) matches.push(...(await placeholderFiles(path)));
    else if ((await readFile(path)).includes('@app/')) matches.push(path);
  }
  return matches;
}

const variants = [
  ...DatabaseSchema.options.map((database) => ['--database', database]),
  ...ExampleSchema.options.map((example) => ['--example', example]),
];

for (const flags of variants) {
  test(`the CLI materialises the project scope with ${flags.join(' ')}`, async () => {
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-package-scope-'));
    created.push(parent);
    const destination = join(parent, 'demo-shop');
    expect(await run([destination, '--no-install', ...flags])).toBe(0);
    const has = (name: string) => flags.includes(name);
    const server = has('postgres') || has('repository');
    expect(await placeholderFiles(destination)).toEqual([]);
    for (const name of [
      'backend',
      'frontend',
      'shared',
      'config',
      ...(server ? ['db'] : []),
    ]) {
      expect(
        JSON.parse(
          await readFile(join(destination, 'packages', name, 'package.json'), 'utf8'),
        ).name,
      ).toBe(`@demo-shop/${name}`);
    }
    const lockfile = await readFile(join(destination, 'bun.lock'), 'utf8');
    expect(lockfile).toContain('"@demo-shop/shared"');
    expect(lockfile).toContain('"@demo-shop/config"');
    const rootManifest = JSON.parse(
      await readFile(join(destination, 'package.json'), 'utf8'),
    );
    if (server)
      expect(rootManifest.scripts['db:generate']).toContain('--filter @demo-shop/db');
    expect(rootManifest.scripts.build).toContain('--filter @demo-shop/backend');
    for (const dependency of [
      'packages/backend/src/surface.ts',
      ...(has('showcase') ? ['packages/backend/src/lib/board.ts'] : []),
      ...(has('repository')
        ? ['packages/backend/src/transport/repository-service.ts']
        : []),
    ])
      expect(await readFile(join(destination, dependency), 'utf8')).toContain(
        '@demo-shop/',
      );
  });
}
