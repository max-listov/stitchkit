import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Absolute paths of the Swift files, for `program.sources` of `buildMacosApp`. They compile into
 * the app's own module, and what the app does not use is not in the finished program.
 */
export function macosAppSources(): string[] {
  const directory = fileURLToPath(new URL('../Sources/', import.meta.url));
  return readdirSync(directory)
    .filter((name) => name.endsWith('.swift'))
    .sort()
    .map((name) => `${directory}${name}`);
}
