import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export { type MacosMarksOptions, macosMarksSource } from './marks';

function swiftFiles(directory: string): string[] {
  const path = fileURLToPath(new URL(`../${directory}/`, import.meta.url));
  return readdirSync(path)
    .filter((name) => name.endsWith('.swift'))
    .sort()
    .map((name) => `${path}${name}`);
}

/**
 * Absolute paths of the Swift files, for `program.sources` of `buildMacosApp`. They compile into
 * the app's own module, and what the app does not use is not in the finished program.
 */
export function macosAppSources(): string[] {
  return swiftFiles('Sources');
}

/**
 * The Swift files for a program that checks the app: `StitchChecks` counts and says what failed. Never give
 * them to a build that is released.
 */
export function macosCheckSources(): string[] {
  return swiftFiles('AppChecks');
}

/**
 * The Swift files a development build needs besides, for `program.sources` of `runMacosAppLive`.
 * Never give them to a build that is released.
 */
export function macosLiveSources(): string[] {
  return swiftFiles('Live');
}

/**
 * The Swift files with which `keepMacosAppLive` shows edits in the installed app: `host` is a program of
 * its own, `app` compiles with the app. Never give them to a build that is released.
 */
export function macosInstalledLiveSources(): { host: string[]; app: string[] } {
  return { host: swiftFiles('LiveHost'), app: swiftFiles('LiveApp') };
}
