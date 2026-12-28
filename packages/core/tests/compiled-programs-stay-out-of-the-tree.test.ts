/**
 * Bun writes the unfinished program, about 100 MB, into the directory it runs in. A test that compiles
 * from the root of the package leaves it in the repository, for good when the run is killed.
 */
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The source from `start` until `depth` more brackets are closed than opened. */
function until(source: string, start: number, depth: number): string {
  let open = 0;
  for (let index = start; index < source.length; index += 1) {
    const sign = source[index] ?? '';
    if ('([{'.includes(sign)) open += 1;
    if (')]}'.includes(sign)) open -= 1;
    if (open === -depth) return source.slice(start, index);
  }
  return source.slice(start);
}

/** The compilations of a source that do not say where Bun runs. */
function careless(source: string): string[] {
  // Out of the list of arguments, and out of the call or its options.
  const commands = [...source.matchAll(/'--compile',/g)]
    .map(({ index }) => until(source, index, 2))
    .filter((rest) => !/\bcwd\b/.test(rest));
  const calls = [...source.matchAll(/(IsolatedBuildCwd\([^;]{0,80}?)?Bun\.build\(/g)]
    .filter(([, isolated]) => isolated === undefined)
    .map(({ index, 0: name }) => until(source, index + name.length, 1))
    .filter((options) => /\bcompile\b/.test(options));
  return [...commands, ...calls];
}

test('every test that compiles a program names the directory Bun runs in', () => {
  const found = readdirSync(import.meta.dir, { recursive: true, encoding: 'utf8' })
    .filter(
      (name) => name.endsWith('.ts') && join(import.meta.dir, name) !== import.meta.path,
    )
    .flatMap((name) =>
      careless(readFileSync(join(import.meta.dir, name), 'utf8')).map(() => name),
    );
  expect(found.sort()).toEqual([]);
});

test('a compilation without a directory is found in every form', () => {
  const inOptions =
    "spawn({ cmd: ['bun', 'build', '--compile', entry], env });\nconst cwd = 1;";
  const beside =
    "spawn(['bun', 'build', '--compile', entry].concat(['--outfile', out]), {});";
  const value = 'await Bun.build({ entrypoints: [entry], compile: { outfile } });';
  const short = 'await Bun.build({ entrypoints: [entry], compile });';
  for (const source of [inOptions, beside, value, short])
    expect(careless(source)).toHaveLength(1);

  for (const source of [
    inOptions.replace('env }', 'env, cwd: root }'),
    beside.replace('{}', '{ cwd: root }'),
    `withIsolatedBuildCwd(entry, () => ${value})`,
    'await Bun.build({ entrypoints: [entry] });\nconst compile = 1;',
  ])
    expect(careless(source)).toEqual([]);
});
