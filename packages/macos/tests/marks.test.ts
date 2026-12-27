import { expect, test } from 'bun:test';
import { macosMarksSource } from '../src/index';

const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 1);
const own = '<svg fill="#f00"/>';
const text = '<svg fill="currentColor"/>';

test('marks become Swift source, drawn at the size that was asked for', () => {
  const drawn: [string, number][] = [];
  const draw = (svg: string, width: number) => {
    drawn.push([svg, width]);
    return png;
  };
  const svgs = { claude: own, codex: text };
  expect(
    macosMarksSource({ name: 'agents', svgs, aliases: { anthropic: 'claude' }, draw }),
  ).toBe(`// Written by the build.
extension StitchMarks {
    nonisolated static let agents = StitchMarks([
        "claude": .init(takesTextColor: false, png: "iVBORwE="),
        "codex": .init(takesTextColor: true, png: "iVBORwE="),
    ], aliases: [
        "anthropic": "claude",
    ])
}
`);
  expect(macosMarksSource({ name: 'none', svgs: {}, draw })).toContain(
    'StitchMarks([:], aliases: [:])',
  );
  macosMarksSource({ name: 'agents', svgs: { codex: text }, draw, pixels: 40 });
  expect(drawn).toEqual([
    [own, 72],
    [text, 72],
    [text, 40],
  ]);
});

test('what Swift or the lookup could not use is refused at build time', () => {
  const draw = () => png;
  const svgs = { claude: own };
  expect(() => macosMarksSource({ name: 'my agents', svgs, draw })).toThrow(
    'name in Swift',
  );
  expect(() => macosMarksSource({ name: 'a', svgs: { 'x"y': own }, draw })).toThrow(
    'lower-case letters',
  );
  expect(() =>
    macosMarksSource({ name: 'a', svgs, aliases: { agy: 'antigravity' }, draw }),
  ).toThrow('antigravity, which has no mark');
  expect(() =>
    macosMarksSource({ name: 'a', svgs, draw: () => new Uint8Array() }),
  ).toThrow('claude is no PNG');
});
