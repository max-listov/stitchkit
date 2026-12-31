import { expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/index';
import { generateSwiftSDK } from '../src/entrypoints/server';
import { MAX_TYPE_LINES, splitSources } from '../src/server/swift/split';

/** Two services that share `count` types, so that all of them are written to the shared files. */
function shared(count: number, more: Record<string, z.ZodType> = {}) {
  const schemas: Record<string, z.ZodType> = { ...more };
  for (let index = 0; index < count; index += 1)
    schemas[`Row${index}Schema`] = z.object({
      [`only${index}`]: z.string(),
      title: z.string().nullable(),
      size: z.number().int().optional(),
      tags: z.array(z.string()),
    });
  const service = (prefix: string) => ({
    contract: defineContract(
      { prefix },
      Object.fromEntries(
        Object.values(schemas).map((output, index) => [
          `read${index}`,
          { method: 'GET', path: `/${index}`, desc: 'Read', output: z.array(output) },
        ]),
      ),
    ),
  });
  return generateSwiftSDK({
    services: { left: service('left'), right: service('right') },
    schemas,
  });
}

const typeFiles = (files: Readonly<Record<string, string>>) =>
  Object.keys(files).filter((name) => name.startsWith('API+SharedTypes'));

const declared = (source = '') =>
  [...source.matchAll(/^nonisolated struct (\w+)/gm)].map((match) => match[1] ?? '');

test('a large group of types is written to several files, each type once', () => {
  const files = shared(500);
  const names = typeFiles(files);
  expect(names.length).toBeGreaterThan(4);
  expect(names).not.toContain('API+SharedTypes.swift');
  for (const name of names) {
    expect(name).toMatch(/^API\+SharedTypes[01]+\.swift$/);
    expect(files[name]).toContain('\nnonisolated extension API {\n');
    expect(files[name]?.split('\n').length).toBeLessThan(MAX_TYPE_LINES + 20);
  }
  const types = names.flatMap((name) => declared(files[name]));
  expect(types.sort()).toEqual(
    Array.from({ length: 500 }, (_, index) => `Row${index}`).sort(),
  );
  expect(typeFiles(shared(20))).toEqual(['API+SharedTypes.swift']);
});

test('a new type changes the one file it belongs to', () => {
  const before = shared(500);
  const after = shared(500, { AddedSchema: z.object({ a: z.string(), b: z.string() }) });
  expect(typeFiles(after)).toEqual(typeFiles(before));
  const changed = typeFiles(after).filter((name) => after[name] !== before[name]);
  expect(changed).toHaveLength(1);
  expect(declared(after[changed[0] ?? ''])).toContain('Added');
});

test('a full file is split alone, whatever the order of the types', () => {
  const group = Array.from({ length: 64 }, (_, index) => ({
    name: `Type${index}`,
    source: `line ${index}`,
  }));
  const suffixes = (count: number) =>
    splitSources(group.slice(0, count), 20).map(({ suffix }) => suffix);
  let splits = 0;
  for (let count = 1; count < group.length; count += 1) {
    const [before, after] = [suffixes(count), suffixes(count + 1)];
    const gone = before.filter((suffix) => !after.includes(suffix));
    expect(gone.length).toBeLessThanOrEqual(1);
    splits += gone.length;
    const added = after.filter((suffix) => !before.includes(suffix));
    expect(added.every((suffix) => suffix.startsWith(gone[0] ?? ''))).toBe(true);
  }
  expect(splits).toBeGreaterThan(3);
  const places = (of: typeof group) =>
    splitSources(of, 20).map(({ suffix, sources }) => [suffix, [...sources].sort()]);
  expect(places([...group].reverse())).toEqual(places(group));
});

test('one declaration that is longer than a file stays whole', () => {
  const long = { name: 'Long', source: 'line\n'.repeat(50) };
  expect(splitSources([long], 20)).toEqual([{ suffix: '', sources: [long.source] }]);
  const both = splitSources([long, { name: 'Short', source: 'line' }], 20);
  expect(both.flatMap(({ sources }) => sources).sort()).toEqual(
    ['line', long.source].sort(),
  );
});
