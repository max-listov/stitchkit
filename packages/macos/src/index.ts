import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export { type MacosMarksOptions, macosMarksSource } from './marks';

/** One list whatever directory a file is in, so what both systems share has no place of its own in it. */
function together(...directories: string[]): string[] {
  const name = (path: string) => path.slice(path.lastIndexOf('/') + 1);
  return directories.flatMap(swiftFiles).sort((a, b) => (name(a) < name(b) ? -1 : 1));
}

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
  return together('Sources', 'Shared');
}

/**
 * Absolute paths of the Swift files that an app for the iPhone can use: those of `macosAppSources` that
 * need nothing of the Mac. iOS 17 or later. They compile into the app's own module, so give them to its
 * target as sources.
 */
export function iosAppSources(): string[] {
  return swiftFiles('Shared');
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
