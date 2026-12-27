/** Guard: what this repository publishes is in English and names no agent, session or model that wrote it. */
import { describe, expect, test } from 'bun:test';
import { AGENT_METADATA_RULE, CYRILLIC_RULE } from './public-docs-hygiene';
import { inspectPublicationText } from './publication-privacy';

describe('public documents are English and carry no agent metadata', () => {
  const rules = (file: string, text: string): string[] =>
    inspectPublicationText(file, text, { scope: 'tracked' }).map(
      (finding) => finding.rule,
    );
  // The Cyrillic paragraph and the key are built from code points and parts so that this
  // file is not itself a document the rule would have to excuse.
  const russianParagraph = String.fromCodePoint(
    0x41f,
    0x440,
    0x438,
    0x432,
    0x435,
    0x442,
    0x20,
    0x43c,
    0x438,
    0x440,
  );
  const harnessKey = ['harness', ': Codex'].join('');

  test('a planted Cyrillic paragraph makes the gate red, and the finding names the rule', () => {
    const text = `# Guide\n\nPlain English.\n\n${russianParagraph}\n`;
    const findings = inspectPublicationText('docs/guide/example.md', text, {
      scope: 'tracked',
    });
    expect(
      findings.map((finding) => `${finding.file}:${finding.line} ${finding.rule}`),
    ).toEqual([`docs/guide/example.md:5 ${CYRILLIC_RULE}`]);
    expect(rules('docs/guide/example.md', '# Guide\n\nPlain English.\n')).toEqual([]);
  });

  test('a planted harness key in front matter makes the gate red, and the finding names the rule', () => {
    const planted = `---\ntitle: Example\nparticipants:\n  - role: authored\n    ${harnessKey}\n    model: GPT-6\n---\n\n# Example\n`;
    const findings = inspectPublicationText('docs/guide/example.md', planted, {
      scope: 'tracked',
    });
    expect(findings.map((finding) => `${finding.line} ${finding.rule}`)).toEqual([
      `3 ${AGENT_METADATA_RULE}`,
      `5 ${AGENT_METADATA_RULE}`,
      `6 ${AGENT_METADATA_RULE}`,
    ]);
    const clean = '---\ntitle: Example\nstatus: active\n---\n\n# Example\n';
    expect(rules('docs/guide/example.md', clean)).toEqual([]);
  });

  test('a code sample that names a model option is not front matter', () => {
    const text = '# Example\n\n```ts\nconst options = {\n  model: "m",\n};\n```\n';
    expect(rules('docs/guide/example.md', text)).toEqual([]);
  });

  test('a top-level participants key outside front matter is refused in generated pages', () => {
    expect(
      rules('packages/core/llms-full.txt', 'participants:\n  - role: authored\n'),
    ).toEqual([AGENT_METADATA_RULE]);
  });

  test('every text file is held to the language rule, and only a document to the metadata one', () => {
    for (const file of [
      'scripts/example.ts',
      'packages/core/tests/example.test.ts',
      'packages/create-stitchkit/template/packages/frontend/src/example.css',
      'packages/create-stitchkit/template/packages/frontend/messages/en.json',
    ])
      expect(rules(file, `// ${russianParagraph}`)).toEqual([CYRILLIC_RULE]);
    // A letter of the supplement, and the two that look Latin: a mix of alphabets is Cyrillic too.
    for (const code of [0x52f, 0x430, 0x441])
      expect(rules('scripts/example.ts', `a${String.fromCodePoint(code)}`)).toHaveLength(
        1,
      );
    // The same letter in a recorded JSON answer, escaped as the encoder wrote it.
    expect(
      rules(
        'trace.jsonl',
        JSON.stringify({ text: `\\u${'0440'}` }).replace('\\\\', '\\'),
      ),
    ).toEqual([CYRILLIC_RULE]);
    expect(rules('scripts/example.ts', 'é ß Ω 日本 🚀 \\u00e9')).toEqual([]);
    expect(rules('scripts/example.ts', `participants:\n    ${harnessKey}\n`)).toEqual([]);
  });
});
