/** What an edit asks of a running app, read from what the Swift compiler answered about a file. */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  mendCompilerAnswer,
  readCompilerAnswer,
} from '../src/service-host/macos/live/answer';
import {
  planLiveEdit,
  readLiveSource,
  renderLiveReplacement,
  renderLiveSource,
} from '../src/service-host/macos/live/plan';

const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, 'fixtures', 'live', name), 'utf8');
/** Written by `swiftc -frontend -dump-parse -dump-ast-format json` of Swift 6.4. */
const answer: unknown = JSON.parse(fixture('Screen.json'));
const source = fixture('Screen.swift.txt');
const live = readLiveSource(source, answer);
/** The same file after an edit that moves nothing, so that the answer still fits. */
const edited = (from: string, to: string) => {
  expect(Buffer.byteLength(to)).toBe(Buffer.byteLength(from));
  expect(source).toContain(from);
  const text = source.replace(from, to);
  return { text, plan: planLiveEdit(live, readLiveSource(text, answer)) };
};

test('finds every function whose body can be replaced, and no other', () => {
  expect(live.members.map(({ owner, selector }) => `${owner}.${selector}`)).toEqual([
    'Screen.body',
    'Screen.Row.body',
    'Screen.row(_:_:then:)',
    'Screen.change()',
    'Screen.name()',
    'Frame.body(content:)',
    'Plain.body',
    '.helper()',
  ]);
});

test('reads the answer about types with an attribute, which Swift 6.4 leaves open', () => {
  const text = fixture('Attributed.json.txt');
  expect(() => JSON.parse(text)).toThrow();
  const file = readLiveSource(fixture('Attributed.swift.txt'), readCompilerAnswer(text));
  expect(file.members.map(({ owner, selector }) => `${owner}.${selector}`)).toEqual([
    'Box.make(_:b:)',
    'Box.action',
    'Box.after()',
    '.last(_:y:)',
  ]);
  // An answer that is whole stays as it is, also with brackets and quotes in a text.
  const whole = fixture('Screen.json').trim();
  expect(mendCompilerAnswer(whole)).toBe(whole);
  const quoted = '{"a":["}\\"]",""],"b":"\\\\"}';
  expect(mendCompilerAnswer(quoted)).toBe(quoted);
  expect(readCompilerAnswer('{"items":[')).toBeUndefined();
});

test('a new body is put in, whatever else the file has', () => {
  for (const [from, to, selector] of [
    ['"one"', '"two"', 'body'],
    ['"ü😀"', '"ü😁"', 'body'],
    ['Text("x")', 'Text("y")', 'row(_:_:then:)'],
    ['"help"', '"hELP"', 'helper()'],
  ] as const)
    expect(edited(from, to).plan).toMatchObject({
      kind: 'replace',
      members: [{ selector }],
    });
});

test('everything outside a body needs a new start, a line of comment needs nothing', () => {
  for (const [from, to] of [
    ['on = false', 'on = truly'],
    ['let title', 'var title'],
    ['_ b: [String]', '_ d: [String]'],
    ['get { 1 }', 'get { 2 }'],
    ['title = "init"', 'title = "else"'],
    ['{ 2 }()', '{ 3 }()'],
    ['sum() -> Int { 0 }', 'sum() -> Int { 9 }'],
    ['print("run")', 'print("fun")'],
  ] as const)
    expect(edited(from, to).plan.kind).toBe('restart');
  expect(edited('// How the screen looks.', '// How the screen feels.').plan.kind).toBe(
    'none',
  );
});

test('views read the count of replacements, and no line moves', () => {
  const made = renderLiveSource(source, live);
  const read = 'let _ = StitchLiveReload.shared.generation;';
  expect(made.split('\n').length).toBe(source.split('\n').length);
  expect(made).toContain(`var body: some View { ${read} Text("one") }`);
  expect(made).toContain(`some View { ${read} content }`);
  // Not a view, and nothing says that a builder makes it.
  expect(made).toContain('some Equatable { 1 }');
  expect(made.split(read).length - 1).toBe(3);
});

test('a replacement repeats the declaration without what only the original may say', () => {
  const made = renderLiveReplacement({
    source,
    fileName: 'Screen.swift',
    moduleName: 'Home',
    members: live.members,
    mark: '7_0',
  });
  expect(made).toStartWith(
    'import SwiftUI\n@_private(sourceFile: "Screen.swift") import Home\n',
  );
  expect(made).toContain(
    'extension Screen.Row {\n@_dynamicReplacement(for: body)\nvar live_7_0_1_body: some View {',
  );
  expect(made).toContain(
    '@_dynamicReplacement(for: row(_:_:then:))\n@ViewBuilder  func live_7_0_2_row(_ a: Int, _ b: [String] = [], then c: @escaping (Int) -> Void) -> some View { Text("x") }',
  );
  expect(made).toContain('mutating func live_7_0_3_change() { on = true }');
  expect(made).toContain('static func live_7_0_4_name() -> String { "name" }');
  expect(made).toContain(
    '\n@_dynamicReplacement(for: helper())\nfunc live_7_0_7_helper()',
  );
  expect(made).not.toMatch(/private func|override/);
});
