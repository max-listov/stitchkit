/**
 * Mechanical check for public Markdown documentation:
 * 1. Every relative inline (`[text](target)`) and reference-style (`[id]: target`)
 *    link resolves to an existing file/directory and, when pointing to a Markdown
 *    document with a `#fragment`, matches a real GitHub-style heading anchor.
 * 2. Every named `import` from `stitchkit` or `stitchkit/*` inside live guide,
 *    API reference, and README code blocks resolves to a real entrypoint and
 *    exported symbol in `packages/core/tests/fixtures/public-surface.json`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface DocLinkFinding {
  readonly file: string;
  readonly line: number;
  readonly kind: 'missing-target' | 'broken-anchor';
  readonly target: string;
}

export interface DocImportFinding {
  readonly file: string;
  readonly line: number;
  readonly kind: 'unknown-entrypoint' | 'unknown-export';
  readonly entrypoint: string;
  readonly symbol?: string;
}

export interface DocsAuditResult {
  readonly linkFindings: readonly DocLinkFinding[];
  readonly importFindings: readonly DocImportFinding[];
}

export type PublicSurfaceMap = Readonly<Record<string, readonly string[]>>;

const CODE_FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^#{1,6}\s+(.+?)\s*#*\s*$/;
const UNRELEASED_MIGRATION_RE = /^Unreleased migration:\s*(.+)$/i;
const EXTERNAL_URL_RE = /^(?:https?:|mailto:|tel:|data:)/i;
const INLINE_LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const REF_LINK_RE = /^\s*\[[^\]]+\]:\s*<?([^>\s]+)>?/;
const IMPORT_FENCE_LANG_RE = /^(?:ts|tsx|js|jsx|mts|mjs|typescript)?$/i;
const NAMED_IMPORT_RE =
  /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"](stitchkit(?:\/[^'"]+)?)['"]/g;

/** Compute a GitHub Flavored Markdown heading anchor slug (preserving internal `_`). */
export function githubHeadingSlug(heading: string): string {
  return heading
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/ /g, '-');
}

/** Collect every heading anchor from a Markdown document outside fenced code blocks. */
export function collectMarkdownAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (CODE_FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = HEADING_RE.exec(line);
    const headingText = match?.[1];
    if (!headingText) continue;
    const base = githubHeadingSlug(headingText);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);

    // `## Unreleased migration: <slug>` promotes to `### <slug>` at release time.
    const unreleased = UNRELEASED_MIGRATION_RE.exec(headingText);
    if (unreleased?.[1]) {
      anchors.add(githubHeadingSlug(unreleased[1]));
    }
  }
  return anchors;
}

/** Load `public-surface.json` without type casts. */
export function loadPublicSurface(rootDir: string): PublicSurfaceMap {
  const raw: unknown = JSON.parse(
    readFileSync(
      join(rootDir, 'packages/core/tests/fixtures/public-surface.json'),
      'utf8',
    ),
  );
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('public-surface.json must be a JSON object');
  }
  const map: Record<string, readonly string[]> = {};
  for (const [entry, value] of Object.entries(raw)) {
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
      throw new Error(`public-surface.json entry "${entry}" must be a string array`);
    }
    map[entry] = value;
  }
  return map;
}

/** Enumerate the canonical public Markdown documents in a StitchKit checkout. */
export function listRepositoryDocFiles(rootDir: string): string[] {
  const topLevel = [
    'README.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'AGENTS.md',
    'docs/README.md',
    'docs/PRINCIPLES.md',
    'docs/VISION.md',
    'packages/create-stitchkit/CHANGELOG.md',
    'packages/create-stitchkit/UPGRADING.md',
    'packages/create-stitchkit/README.md',
    'packages/tui/CHANGELOG.md',
    'packages/tui/UPGRADING.md',
    'packages/tui/README.md',
    'packages/macos/CHANGELOG.md',
    'packages/macos/UPGRADING.md',
    'packages/macos/README.md',
  ];
  const files: string[] = [];
  for (const rel of topLevel) {
    if (existsSync(join(rootDir, rel))) files.push(rel);
  }
  for (const dir of ['docs/guide', 'docs/api', 'docs/decisions', 'docs/architecture']) {
    const absDir = join(rootDir, dir);
    if (!existsSync(absDir)) continue;
    for (const name of readdirSync(absDir).sort()) {
      if (name.endsWith('.md')) files.push(`${dir}/${name}`);
    }
  }
  return files;
}

function isLiveImportDoc(relPath: string): boolean {
  if (relPath === 'docs/guide/upgrading.md') return false;
  return (
    relPath.startsWith('docs/guide/') ||
    relPath.startsWith('docs/api/') ||
    relPath === 'README.md' ||
    relPath === 'packages/create-stitchkit/README.md'
  );
}

function inspectCodeBlockImports(
  relPath: string,
  fenceStartLine: number,
  code: string,
  surface: PublicSurfaceMap,
  findings: DocImportFinding[],
): void {
  for (const match of code.matchAll(NAMED_IMPORT_RE)) {
    const rawClause = match[1] ?? '';
    const entrypoint = match[2] ?? '';
    const offset = match.index ?? 0;
    const lineOffset = code.slice(0, offset).split('\n').length - 1;
    const line = fenceStartLine + lineOffset;
    const exportsList = surface[entrypoint];
    if (!exportsList) {
      findings.push({
        file: relPath,
        line,
        kind: 'unknown-entrypoint',
        entrypoint,
      });
      continue;
    }
    const exportSet = new Set(exportsList);
    for (const rawItem of rawClause.split(',')) {
      const cleaned = rawItem
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
        .trim();
      if (!cleaned) continue;
      const withoutType = cleaned.replace(/^type\s+/, '').trim();
      const original = withoutType.split(/\s+as\s+/)[0]?.trim();
      if (!original || original === '...') continue;
      if (!exportSet.has(original)) {
        findings.push({
          file: relPath,
          line,
          kind: 'unknown-export',
          entrypoint,
          symbol: original,
        });
      }
    }
  }
}

function verifyLinkTarget(
  relPath: string,
  absFile: string,
  line: number,
  target: string,
  getAnchors: (abs: string) => Set<string>,
  findings: DocLinkFinding[],
): void {
  if (!target || EXTERNAL_URL_RE.test(target)) return;
  if (target.startsWith('#')) {
    const anchor = target.slice(1);
    if (!getAnchors(absFile).has(anchor)) {
      findings.push({ file: relPath, line, kind: 'broken-anchor', target });
    }
    return;
  }
  const hashIndex = target.indexOf('#');
  const rawPath = hashIndex >= 0 ? target.slice(0, hashIndex) : target;
  const anchor = hashIndex >= 0 ? target.slice(hashIndex + 1) : '';
  const resolved = resolve(dirname(absFile), rawPath);
  if (!existsSync(resolved)) {
    findings.push({ file: relPath, line, kind: 'missing-target', target });
    return;
  }
  if (anchor.length > 0 && statSync(resolved).isFile() && resolved.endsWith('.md')) {
    if (!getAnchors(resolved).has(anchor)) {
      findings.push({ file: relPath, line, kind: 'broken-anchor', target });
    }
  }
}

/** Audit relative Markdown links, `#anchors`, and `stitchkit*` imports across `files`. */
export function auditDocsLinksAndImports(options: {
  readonly rootDir: string;
  readonly files: readonly string[];
  readonly surface: PublicSurfaceMap;
}): DocsAuditResult {
  const anchorCache = new Map<string, Set<string>>();
  const getAnchors = (abs: string): Set<string> => {
    const cached = anchorCache.get(abs);
    if (cached) return cached;
    const parsed = collectMarkdownAnchors(readFileSync(abs, 'utf8'));
    anchorCache.set(abs, parsed);
    return parsed;
  };

  const linkFindings: DocLinkFinding[] = [];
  const importFindings: DocImportFinding[] = [];

  for (const relPath of options.files) {
    const absFile = resolve(options.rootDir, relPath);
    if (!existsSync(absFile)) continue;
    const lines = readFileSync(absFile, 'utf8').split(/\r?\n/);
    let inFence = false;
    let fenceLang = '';
    let fenceStartLine = 0;
    let fenceLines: string[] = [];

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      const fenceMatch = CODE_FENCE_RE.exec(line);
      if (fenceMatch) {
        if (!inFence) {
          inFence = true;
          fenceLang = (fenceMatch[2] ?? '').trim().split(/\s+/)[0] ?? '';
          fenceStartLine = index + 2;
          fenceLines = [];
        } else {
          if (isLiveImportDoc(relPath) && IMPORT_FENCE_LANG_RE.test(fenceLang)) {
            inspectCodeBlockImports(
              relPath,
              fenceStartLine,
              fenceLines.join('\n'),
              options.surface,
              importFindings,
            );
          }
          inFence = false;
          fenceLang = '';
          fenceLines = [];
        }
        continue;
      }
      if (inFence) {
        fenceLines.push(line);
        continue;
      }

      const stripped = line.replace(/`[^`]*`/g, '');
      for (const linkMatch of stripped.matchAll(INLINE_LINK_RE)) {
        verifyLinkTarget(
          relPath,
          absFile,
          index + 1,
          linkMatch[1] ?? '',
          getAnchors,
          linkFindings,
        );
      }
      const refMatch = REF_LINK_RE.exec(stripped);
      if (refMatch?.[1]) {
        verifyLinkTarget(
          relPath,
          absFile,
          index + 1,
          refMatch[1],
          getAnchors,
          linkFindings,
        );
      }
    }
  }

  return { linkFindings, importFindings };
}
