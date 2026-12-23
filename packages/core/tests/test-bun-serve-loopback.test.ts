/**
 * On macOS, `Bun.serve({ port: 0 })` without an explicit `hostname` binds `IPv6 *:port`,
 * which the BSD stack allows to collide with an existing local `IPv4 127.0.0.1:port`
 * listener owned by another process (causing loopback `127.0.0.1` fetches to hit that
 * unrelated listener). Every non-Unix test `Bun.serve` call must pin an explicit `hostname`.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from '@typescript/typescript6';

const REPOSITORY = resolve(import.meta.dir, '../../..');
const TEST_ROOTS = [
  join(REPOSITORY, 'packages/core/tests'),
  join(REPOSITORY, 'packages/tui/tests'),
  join(REPOSITORY, 'packages/create-stitchkit/tests'),
  join(REPOSITORY, 'packages/create-stitchkit/template/scripts'),
  join(REPOSITORY, 'packages/create-stitchkit/templates'),
  join(REPOSITORY, 'scripts'),
];

interface UnpinnedBunServe {
  file: string;
  line: number;
  reason: string;
}

function propertyNameOf(prop: ts.ObjectLiteralElementLike): string | undefined {
  if (
    ts.isPropertyAssignment(prop) ||
    ts.isShorthandPropertyAssignment(prop) ||
    ts.isMethodDeclaration(prop)
  ) {
    const name = prop.name;
    if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  }
  return undefined;
}

function findUnpinnedBunServeInSource(
  fileLabel: string,
  source: string,
): UnpinnedBunServe[] {
  if (!source.includes('Bun.serve')) return [];
  const sf = ts.createSourceFile(fileLabel, source, ts.ScriptTarget.Latest, true);
  const findings: UnpinnedBunServe[] = [];

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Bun' &&
      node.expression.name.text === 'serve'
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const arg = node.arguments[0];
      if (!arg || !ts.isObjectLiteralExpression(arg)) {
        findings.push({
          file: fileLabel,
          line,
          reason: 'Bun.serve must take an options literal with explicit hostname or unix',
        });
      } else {
        const names = new Set(
          arg.properties.map(propertyNameOf).filter((n): n is string => n !== undefined),
        );
        if (!names.has('unix') && !names.has('hostname')) {
          findings.push({
            file: fileLabel,
            line,
            reason: "missing explicit hostname (e.g. hostname: '127.0.0.1')",
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return findings;
}

function collectTestFiles(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries.sort()) {
    if (name === 'node_modules' || name === 'dist' || name === '.next') continue;
    const full = join(dir, name);
    const stats = statSync(full);
    if (stats.isDirectory()) collectTestFiles(full, out);
    else if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full);
  }
  return out;
}

describe('test Bun.serve loopback binding hygiene', () => {
  test('every non-unix Bun.serve call in tests and scripts declares an explicit hostname', () => {
    const files = TEST_ROOTS.flatMap((root) => collectTestFiles(root));
    // Assert non-trivial denominator before trusting an empty findings list.
    expect(files.length).toBeGreaterThan(500);
    let filesWithBunServe = 0;
    const findings: UnpinnedBunServe[] = [];
    for (const file of files) {
      const label = relative(REPOSITORY, file);
      if (label === 'packages/core/tests/test-bun-serve-loopback.test.ts') continue;
      const src = readFileSync(file, 'utf8');
      if (src.includes('Bun.serve(')) filesWithBunServe += 1;
      findings.push(...findUnpinnedBunServeInSource(label, src));
    }
    expect(filesWithBunServe).toBeGreaterThan(30);
    expect(findings).toEqual([]);
  });

  test('negative control: detects unpinned port: 0 and rebind calls while accepting hostname and unix', () => {
    const sample = [
      'const a = Bun.serve({ port: 0, fetch: () => new Response() });',
      'const b = Bun.serve({ port, fetch: () => new Response() });',
      "const c = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });",
      "const d = Bun.serve({ unix: '/tmp/example.sock', fetch: () => new Response() });",
    ].join('\n');
    const findings = findUnpinnedBunServeInSource('synthetic.test.ts', sample);
    expect(findings.map((f) => f.line)).toEqual([1, 2]);
  });
});
