import { expect, test } from 'bun:test';
import {
  applyDiff,
  applyOverlay,
  ChangeHasNoPlace,
  mergeJson,
  overlayOperation,
  replaceSections,
} from '../src/overlay';

test('the end of a name says what an overlay does to the file', () => {
  expect(overlayOperation('package.json.merge')).toEqual({
    name: 'package.json',
    operation: 'merge',
  });
  expect(overlayOperation('README.md.sections').operation).toBe('sections');
  expect(overlayOperation('_env.example.append').name).toBe('_env.example');
  expect(overlayOperation('merge.ts')).toEqual({
    name: 'merge.ts',
    operation: 'replace',
  });
});

test('fields and lists join, and an entry of the same name takes the place of the earlier', () => {
  const base = { scripts: { a: '1', b: '2' }, list: ['x'], env: [{ name: 'A', v: 1 }] };
  const added = { scripts: { b: '3' }, list: ['x', 'y'], env: [{ name: 'A', v: 2 }] };
  expect(mergeJson(base, added)).toEqual({
    scripts: { a: '1', b: '3' },
    list: ['x', 'y'],
    env: [{ name: 'A', v: 2 }],
  });
});

const GUIDE = `# Guide

## One

first

### Inside one

more

## Two

\`\`\`bash
## One
\`\`\`

last
`;

test('a section is replaced with everything under it, and the rest stays', () => {
  expect(replaceSections(GUIDE, '## One\n\nnew\n')).toBe(
    GUIDE.replace('first\n\n### Inside one\n\nmore', 'new'),
  );
  // A heading inside a block of code is text: the last section goes as a whole.
  expect(replaceSections(GUIDE, '## Two\n\nend\n')).toEndWith('more\n\n## Two\n\nend\n');
});

test('several sections in one file, each at its own place', () => {
  const text = applyOverlay('sections', GUIDE, '## One\n\n1\n\n## Two\n\n2\n');
  expect(text).toBe('# Guide\n\n## One\n\n1\n\n## Two\n\n2\n');
});

test('a section that is not there is refused by its heading', () => {
  expect(() => replaceSections(GUIDE, '## Three\n\nx\n')).toThrow('## Three');
});

const HOOKS = 'const hooks = [\n  first,\n];\n';
const ADD_SECOND = '@@ the hook\n   first,\n+  second,\n';

test('a change finds its place by the lines around it, and a repeat changes nothing', () => {
  const once = applyDiff(HOOKS, ADD_SECOND);
  expect(once).toBe('const hooks = [\n  first,\n  second,\n];\n');
  expect(applyDiff(once, ADD_SECOND)).toBe(once);
});

test('a change whose place is gone or stands twice is named', () => {
  for (const source of ['const hooks = [];\n', HOOKS + HOOKS]) {
    expect(() => applyDiff(source, ADD_SECOND)).toThrow(ChangeHasNoPlace);
  }
  expect(() => applyDiff('nothing\n', ADD_SECOND)).toThrow('+  second,');
});

test('added text keeps the empty line in front of it', () => {
  expect(applyOverlay('append', 'one\n\n', '\ntwo\n')).toBe('one\n\ntwo\n');
  expect(applyOverlay('append', 'one\n', 'two\n')).toBe('one\ntwo\n');
});
