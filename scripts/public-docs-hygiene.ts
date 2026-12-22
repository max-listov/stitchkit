/**
 * What a public repository may not carry, beside private facts.
 *
 * This repository is public and English: a reader of the package, of `llms-full.txt`, of a new
 * project's sources or of the GitHub tree must not meet another alphabet or the bookkeeping of
 * whoever wrote the page. Both classes are mechanical, so a review never has to remember them:
 *
 * - Cyrillic text, in any text file: prose, comments, messages, test data. There is no list of
 *   allowed places. A test that needs a two-byte letter has `é`, and one that needs another
 *   alphabet has Greek.
 * - Agent metadata in the front matter of a document: `participants`, `harness` and `model` keys
 *   belong to the private task records, never to a published page.
 */

/** The rule names, as findings report them. */
export const CYRILLIC_RULE = 'Cyrillic text in a public repository';
export const AGENT_METADATA_RULE = 'agent metadata in a public document';

/** Documents readers see: the docs tree, the root pages, the core package's pages and generated llms files. */
const PUBLIC_DOCUMENT =
  /^(?:docs\/.+|(?:README|CHANGELOG|CONTRIBUTING|AGENTS)\.md|packages\/core\/(?:[^/]+\.md|llms[^/]*\.txt|llms\/.+))$/;

export function isPublicDocumentPath(file: string): boolean {
  return PUBLIC_DOCUMENT.test(file);
}

/**
 * The Cyrillic block and its supplement, as letters or written as JSON and JavaScript escapes: a
 * recorded answer in Russian reads the same to whoever parses it. The bounds are code points and
 * the escape is spelled in parts, because this file is read by its own rule.
 */
export const CYRILLIC = new RegExp(
  `[\u{400}-\u{52f}]|${String.raw`\\u`}0(?:4[0-9a-f]|5[0-2])[0-9a-f]`,
  'iu',
);
const AGENT_KEY = /^\s*(?:participants|harness|model):/;
const TOP_LEVEL_PARTICIPANTS = /^participants:/;

export interface PublicDocumentFinding {
  line: number;
  rule: string;
}

/** Index of the line that closes a front matter block opened on line 0, or -1 when there is none. */
function frontMatterEnd(lines: readonly string[]): number {
  if (lines[0]?.trimEnd() !== '---') return -1;
  return lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---');
}

/** Findings for one document; a path that is not a public document has none. */
export function inspectPublicDocument(
  file: string,
  contents: string,
): PublicDocumentFinding[] {
  if (!isPublicDocumentPath(file)) return [];
  const lines = contents.split('\n');
  const frontMatter = frontMatterEnd(lines);
  const findings: PublicDocumentFinding[] = [];
  for (const [index, line] of lines.entries()) {
    const inFrontMatter = frontMatter > 0 && index < frontMatter;
    if (inFrontMatter ? AGENT_KEY.test(line) : TOP_LEVEL_PARTICIPANTS.test(line)) {
      findings.push({ line: index + 1, rule: AGENT_METADATA_RULE });
    }
  }
  return findings;
}
