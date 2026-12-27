/**
 * What a program bundles with an entrypoint: Zod only as far as it is used. A value read through the nested
 * namespace `z.core` makes a bundler keep Zod whole, 310 KB with its messages in every language.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import manifest from '../package.json';

const PACKAGE = resolve(import.meta.dir, '..');
const Metafile = z.object({
  outputs: z.record(
    z.string(),
    z.object({ inputs: z.record(z.string(), z.object({ bytesInOutput: z.number() })) }),
  ),
});

/** The locales of Zod, except its default one, that the bundle of this entry carries. */
async function localesIn(entry: string): Promise<string[]> {
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    minify: true,
    metafile: true,
    external: Object.keys(manifest.peerDependencies).filter((name) => name !== 'zod'),
  });
  const { outputs } = Metafile.parse(built.metafile);
  return Object.values(outputs)
    .flatMap(({ inputs }) => Object.entries(inputs))
    .filter(
      ([path, { bytesInOutput }]) =>
        bytesInOutput > 0 && /\/locales\/(?!en\.)/.test(path),
    )
    .map(([path]) => path);
}

test('no entrypoint brings the whole of Zod into a bundle', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stitchkit-bundle-zod-'));
  try {
    const entries = [...new Bun.Glob('src/entrypoints/**/*.ts').scanSync(PACKAGE)].filter(
      (path) => !path.includes('/bin/'),
    );
    expect(entries.length).toBeGreaterThan(50);
    const whole = await Promise.all(
      entries.map(async (path, n) => {
        const entry = join(directory, `${n}.ts`);
        const source = JSON.stringify(join(PACKAGE, path));
        writeFileSync(entry, `import * as all from ${source};\nglobalThis.kept = all;\n`);
        return (await localesIn(entry)).length > 0 ? [path] : [];
      }),
    );
    expect(whole.flat()).toEqual([]);

    // The control: this is what the check has to see.
    const nested = join(directory, 'nested.ts');
    const zod = JSON.stringify(Bun.resolveSync('zod', PACKAGE));
    writeFileSync(
      nested,
      `import { z } from ${zod};\nglobalThis.kept = z.core.$ZodType;\n`,
    );
    expect((await localesIn(nested)).length).toBeGreaterThan(20);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
