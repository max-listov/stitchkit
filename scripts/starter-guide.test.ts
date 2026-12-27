import { describe, expect, test } from 'bun:test';
import { applyDiff, guideBlocks } from './starter-guide';

describe('the first-feature guide as something to carry out', () => {
  test('takes the blocks that name a file and leaves the commands', () => {
    const guide =
      '```bash\nbun run dev\n```\n\n```ts src/a.ts\nexport {};\n```\n\n```diff src/b.ts\n@@ -1 +1 @@\n-a\n+b\n```\n';
    expect(guideBlocks(guide)).toEqual([
      { language: 'ts', path: 'src/a.ts', text: 'export {};\n' },
      { language: 'diff', path: 'src/b.ts', text: '@@ -1 +1 @@\n-a\n+b\n' },
    ]);
  });

  test('applies every hunk at its context', () => {
    expect(
      applyDiff(
        'one\ntwo\n\nthree\n',
        '@@ -1,2 +1,2 @@\n one\n-two\n+2\n@@ -4 +4,2 @@ x\n three\n+four\n',
        'f',
      ),
    ).toBe('one\n2\n\nthree\nfour\n');
  });

  test('refuses a change to a place that is gone or stands twice', () => {
    const change = '@@ -1 +1 @@\n-two\n+2\n';
    expect(() => applyDiff('one\n', change, 'f.ts')).toThrow('changes f.ts at a place');
    expect(() => applyDiff('two\ntwo\n', change, 'f.ts')).toThrow('at a place');
  });
});
