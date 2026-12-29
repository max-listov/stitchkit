/**
 * The threads of a program. Bun puts the module of a thread into a program only when it is an entry of
 * the build, and inside the program a module has the place of the file it was bundled into: a thread
 * started from a deeper folder is looked for in the wrong one. The code already names the file, so both
 * are read there.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CODE = /\.[cm]?[jt]sx?$/;
const STARTS = /\bnew\s+Worker\(/;
/** The address of a file with code. In a module that starts a thread it is that of the thread. */
const ADDRESS =
  /(\bnew\s+URL\(\s*)(['"`])(\.{1,2}\/[^'"`$]+\.[cm]?[jt]sx?)\2(?=\s*,\s*import\.meta\.url\b)/g;

const withoutExtension = (path: string) =>
  path.slice(0, path.length - extname(path).length);

/** The files that `code` in `file` starts as threads. */
function startedBy(file: string, code: string): string[] {
  if (!STARTS.test(code)) return [];
  return [...code.matchAll(ADDRESS)]
    .map(([, , , name = '']) => resolve(dirname(file), name))
    .filter((path) => existsSync(path))
    .map((path) => realpathSync(path));
}

/** Every file that one of `files` starts as a thread, sorted. */
export function threadsOf(files: readonly string[]): string[] {
  const started = files
    .filter((file) => CODE.test(file))
    .flatMap((file) => startedBy(file, readFileSync(file, 'utf8')));
  return [...new Set(started)].sort();
}

/** The deepest folder that holds all of `files`. Bun names an entry from there. */
export function folderOf(files: readonly string[]): string {
  let folder = dirname(files[0] ?? '/');
  while (files.some((file) => relative(folder, file).startsWith('..')))
    folder = dirname(folder);
  return folder;
}

/**
 * The files that start a thread, with code that finds it in the program. The address is a full one: the
 * same module can run in the program and in a thread of it, and each has another place.
 */
export function correctedStarts(
  files: readonly string[],
  folder: string,
): ReadonlyMap<string, string> {
  const corrected = new Map<string, string>();
  for (const file of files.filter((path) => CODE.test(path))) {
    const code = readFileSync(file, 'utf8');
    if (!STARTS.test(code)) continue;
    const right = code.replace(
      ADDRESS,
      (all, before: string, quote: string, name: string) => {
        const path = resolve(dirname(file), name);
        if (!existsSync(path)) return all;
        const place = withoutExtension(relative(folder, realpathSync(path)));
        return `${before}${quote}${pathToFileURL(`/$bunfs/root/${place}.js`).href}${quote}`;
      },
    );
    if (right !== code) corrected.set(file, right);
  }
  return corrected;
}
