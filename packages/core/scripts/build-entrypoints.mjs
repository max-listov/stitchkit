/**
 * Build every published entrypoint, in one pass.
 *
 * There used to be two `bun build` runs — a browser lane and a server lane —
 * with byte-identical flags and different entry lists. The split bought nothing
 * (neither run configured anything differently) and cost two things: the entry
 * lists became a second place to declare what is browser-safe, and two
 * `--splitting` runs into one `--outdir` produce two chunk graphs, so `dist`
 * shipped the contract layer twice.
 *
 * One run, one chunk graph. Which entries a browser may import is metadata now,
 * declared in `entrypoints.mjs` and read by the gates — not implied by which of
 * two command lines a file was listed on.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { SOURCES } from '../entrypoints.mjs';

// Passthrough goes BEFORE the pinned flags, so a later duplicate cannot win.
// Appended after them, `-- --target browser` silently overrode `--target node`
// and the build produced something no gate describes.
const passthrough = process.argv.slice(2);
const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
// Private package imports retain their stable package-root location through
// this split build; a consumer bundler follows them and embeds native assets.
const packageImports = Object.keys(manifest.imports ?? {});
const args = [
  'build',
  ...SOURCES,
  ...passthrough,
  '--outdir',
  'dist',
  '--target',
  'node',
  '--packages',
  'external',
  ...packageImports.flatMap((name) => ['--external', name]),
  '--splitting',
  '--root',
  'src',
];

const built = spawnSync('bun', args, { stdio: 'inherit' });
if (built.status !== 0) process.exit(built.status ?? 1);

/**
 * Entries a storefront loads on every page. A size test on the sources cannot see
 * what the bundler glued together, so the graph is read from the built files.
 */
const ZOD_FREE_ENTRIES = [
  'dist/entrypoints/tracking.js',
  'dist/entrypoints/tracking/performance.js',
];

for (const entry of ZOD_FREE_ENTRIES) {
  const seen = new Set();
  const pending = [resolve(entry)];
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const code = readFileSync(file, 'utf8');
    for (const [, target] of code.matchAll(/(?:from|import)\s*["']([^"']+)["']/g)) {
      if (target === 'zod') {
        throw new Error(`${entry} reaches zod through ${relative('.', file)}`);
      }
      if (target.startsWith('.')) pending.push(resolve(dirname(file), target));
    }
  }
}
