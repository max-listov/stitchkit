/** Where a file that this package ships beside its code lies on disk. Server only. */
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Around this module: `src/internal/` of the checkout, `dist/` or `dist/entrypoints/` of the package. */
function places(relativePath: string): string[] {
  const moduleUrl: string = import.meta.url;
  if (!moduleUrl.startsWith('file:')) return [];
  const found: string[] = [];
  for (const prefix of ['../../', '../']) {
    try {
      found.push(fileURLToPath(new URL(`${prefix}${relativePath}`, moduleUrl)));
    } catch {
      // Ignore unresolvable relative URLs in unusual bundler environments.
    }
  }
  return found;
}

/** Whether this code runs from the package itself, and not from a bundle it was built into. */
export function runsFromPackage(shippedFile: string): boolean {
  return places(shippedFile).some(
    (path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true,
  );
}

/**
 * Where to look for a shipped file, nearest first. Code that was built into a bundle has no package
 * around it, so the package installed in each `node_modules` above the bundle is asked as well.
 */
export function packageFileCandidates(relativePath: string): string[] {
  const candidates = places(relativePath);
  const moduleUrl: string = import.meta.url;
  if (!moduleUrl.startsWith('file:')) return candidates;
  let directory = dirname(fileURLToPath(moduleUrl));
  for (;;) {
    candidates.push(join(directory, 'node_modules/stitchkit', relativePath));
    const parent = dirname(directory);
    if (parent === directory) return candidates;
    directory = parent;
  }
}
