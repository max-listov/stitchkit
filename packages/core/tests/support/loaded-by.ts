import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const SRC = join(import.meta.dir, '../../src');

/** Every module an entry loads: the files of this package and the packages beside them. Types load nothing. */
export function loadedBy(entry: string): { files: string[]; packages: string[] } {
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    for (const { path } of transpiler.scanImports(readFileSync(file, 'utf8'))) {
      if (!path.startsWith('.')) {
        packages.add(path);
        continue;
      }
      const base = join(dirname(file), path);
      const target = [`${base}.ts`, join(base, 'index.ts')].find((name) =>
        existsSync(name),
      );
      if (!target)
        throw new Error(`${relative(SRC, file)} imports ${path}: no such file`);
      visit(target);
    }
  };
  visit(join(SRC, entry));
  return {
    files: [...files].map((file) => relative(SRC, file)).sort(),
    packages: [...packages].sort(),
  };
}
