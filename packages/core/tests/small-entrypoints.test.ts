/**
 * The entrypoints that hold one small part of a larger one: the same functions, and no package with them.
 */
import { expect, test } from 'bun:test';
import * as root from '../src/entrypoints';
import * as primitives from '../src/entrypoints/primitives';
import * as errors from '../src/entrypoints/primitives/errors';
import * as program from '../src/entrypoints/program';
import * as folders from '../src/entrypoints/program/folders';
import * as streams from '../src/entrypoints/streams';
import { loadedBy } from './support/loaded-by';

const parts = [
  ['program/folders', folders, 'program', program, ['node:fs', 'node:os', 'node:path']],
  ['streams', streams, 'index', root, []],
  ['primitives/errors', errors, 'primitives', primitives, []],
] as const;

for (const [part, own, whole, all, packages] of parts)
  test(`stitchkit/${part} is a part of ${whole} that loads alone`, () => {
    expect(loadedBy(`entrypoints/${part}.ts`).packages).toEqual([...packages]);
    expect(loadedBy(`entrypoints/${whole}.ts`).packages).toContain('zod');
    expect(Object.keys(own).length).toBeGreaterThan(0);
    for (const [name, value] of Object.entries(own))
      expect(Object.entries(all)).toContainEqual([name, value]);
  });
