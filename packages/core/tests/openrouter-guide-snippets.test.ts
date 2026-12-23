/**
 * The OpenRouter non-chat examples in `docs/guide/agent-runtime.md` are compiled against the current
 * exports: every `ts` block of the "OpenRouter non-chat endpoints and shared transport" section is
 * type-checked as its own module, with `stitchkit/agent-runtime/openrouter` resolved to the source
 * entrypoint. A guide example that stops compiling fails here, not in a reader's editor.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOpenRouterClient } from '../src/entrypoints/agent-runtime/openrouter';
import {
  compileSnippets,
  guideSection,
  REPOSITORY,
  TYPECHECK_TIMEOUT_MS,
} from './support/guide-snippets';

const SECTION = '### OpenRouter non-chat endpoints and shared transport';

const sectionSnippets = (): string[] =>
  guideSection('docs/guide/agent-runtime.md', SECTION).map((snippet) => snippet.text);
const compile = (snippets: readonly string[]): string[][] =>
  compileSnippets(snippets, 'openrouter_guide_snippet');

describe('OpenRouter non-chat guide examples', () => {
  test(
    'every ts example of the section compiles against the current exports',
    () => {
      const snippets = sectionSnippets();
      expect(snippets.length).toBeGreaterThanOrEqual(4);
      expect(compile(snippets)).toEqual(snippets.map(() => []));
    },
    TYPECHECK_TIMEOUT_MS,
  );

  test(
    'a broken example is reported (negative control)',
    () => {
      const [diagnostics] = compile([
        [
          "import { createOpenRouterClient } from 'stitchkit/agent-runtime/openrouter';",
          'const openRouter = createOpenRouterClient({});',
          "await openRouter.audioSpeech({ model: 'm', input: 'hi', responseFormat: 'flac' });",
        ].join('\n'),
      ]);
      expect(diagnostics?.join('\n')).toContain('"flac"');
    },
    TYPECHECK_TIMEOUT_MS,
  );
});

describe('the spend guide coverage guard', () => {
  /** The `symbols` the guide's `assertSpendCoverage` example lists for the OpenRouter entrypoint. */
  const guardedSymbols = (): string[] => {
    const guide = readFileSync(join(REPOSITORY, 'docs/guide/spend.md'), 'utf8');
    const block =
      /module: 'stitchkit\/agent-runtime\/openrouter',\s*symbols: \[([^\]]*)\]/u.exec(
        guide,
      );
    return [...(block?.[1] ?? '').matchAll(/'([^']+)'/gu)].map((match) => match[1] ?? '');
  };

  test('lists every paid OpenRouter entry point: the chat provider, the client and each of its methods', () => {
    const methods = Object.keys(createOpenRouterClient({})).map(
      (method) => `openRouter${method.charAt(0).toUpperCase()}${method.slice(1)}`,
    );
    const paid = ['openRouterProvider', 'createOpenRouterClient', ...methods];
    const guarded = guardedSymbols();
    expect(guarded.length).toBeGreaterThan(0);
    expect(paid.filter((symbol) => !guarded.includes(symbol))).toEqual([]);
  });
});
