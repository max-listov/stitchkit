/**
 * TypeScript AST index for `option-effects.test.ts`.
 *
 * Indexes every active `test(...)` / `it(...)` / `test.each(...)` / `test.skipIf(...)`
 * call across `packages/core/tests/` together with enclosing suite hooks
 * (`beforeEach`, `beforeAll`, `afterEach`) and local/imported test helpers so
 * `option-effects.test.ts` verifies both that each named test exists AND that
 * its AST (or a helper it transitively invokes) actually references the option
 * property name it claims to exercise.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from '@typescript/typescript6';

interface ImportedSymbolRef {
  readonly fromAbs: string;
  readonly exportedName: string;
}

interface ParsedTestFile {
  readonly abs: string;
  readonly src: string;
  readonly sf: ts.SourceFile;
  readonly decls: Map<string, ts.Node[]>;
  readonly imports: Map<string, ImportedSymbolRef>;
}

interface IndexedTestHit {
  readonly abs: string;
  readonly node: ts.CallExpression;
  readonly hooks: readonly ts.CallExpression[];
}

export interface TestSuiteIndex {
  readonly titles: ReadonlySet<string>;
  readonly hitsByTitle: ReadonlyMap<string, readonly IndexedTestHit[]>;
  readonly files: Map<string, ParsedTestFile>;
  readonly testsDirAbs: string;
}

function addTokensFromText(text: string, out: Set<string>): void {
  for (const match of text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
    if (match[0]) out.add(match[0]);
  }
}

function collectNodeRefs(node: ts.Node, out: Set<string>): void {
  if (ts.isIdentifier(node)) {
    out.add(node.text);
  } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.add(node.text);
    addTokensFromText(node.text, out);
  } else if (
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddle(node) ||
    ts.isTemplateTail(node)
  ) {
    addTokensFromText(node.text, out);
  }
  ts.forEachChild(node, (child) => collectNodeRefs(child, out));
}

function parseSourceText(abs: string, src: string, testsDirAbs: string): ParsedTestFile {
  const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true);
  const decls = new Map<string, ts.Node[]>();
  const addDecl = (name: string, node: ts.Node): void => {
    const existing = decls.get(name);
    if (existing) existing.push(node);
    else decls.set(name, [node]);
  };
  const imports = new Map<string, ImportedSymbolRef>();

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith('.')) {
        const base = resolve(dirname(abs), spec);
        const target = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find(
          (cand) => existsSync(cand),
        );
        if (
          target?.startsWith(`${testsDirAbs}/`) &&
          node.importClause?.namedBindings &&
          ts.isNamedImports(node.importClause.namedBindings)
        ) {
          for (const el of node.importClause.namedBindings.elements) {
            imports.set(el.name.text, {
              fromAbs: target,
              exportedName: (el.propertyName ?? el.name).text,
            });
          }
        }
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      addDecl(node.name.text, node);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      addDecl(node.name.text, node.initializer);
    } else if (ts.isClassDeclaration(node) && node.name) {
      addDecl(node.name.text, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { abs, src, sf, decls, imports };
}

function loadParsedFile(
  abs: string,
  files: Map<string, ParsedTestFile>,
  testsDirAbs: string,
): ParsedTestFile {
  const existing = files.get(abs);
  if (existing) return existing;
  const parsed = parseSourceText(abs, readFileSync(abs, 'utf8'), testsDirAbs);
  files.set(abs, parsed);
  return parsed;
}

function extractTestTitles(
  firstArg: ts.Expression | undefined,
  sf: ts.SourceFile,
  src: string,
): string[] {
  if (!firstArg) return [];
  const raw = src.slice(firstArg.getStart(sf) + 1, firstArg.getEnd() - 1);
  if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
    return raw === firstArg.text ? [firstArg.text] : [firstArg.text, raw];
  }
  if (ts.isTemplateExpression(firstArg)) return [raw];
  return [];
}

function isActiveTestCall(node: ts.CallExpression): boolean {
  const expr = node.expression;
  if (ts.isIdentifier(expr)) return expr.text === 'test' || expr.text === 'it';
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    return (
      (expr.expression.text === 'test' || expr.expression.text === 'it') &&
      expr.name.text !== 'skip' &&
      expr.name.text !== 'todo'
    );
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    const method = expr.expression.name.text;
    if (method !== 'each' && method !== 'skipIf' && method !== 'if') return false;
    const target = expr.expression.expression;
    if (ts.isIdentifier(target)) return target.text === 'test' || target.text === 'it';
    if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression)) {
      return (
        (target.expression.text === 'test' || target.expression.text === 'it') &&
        target.name.text !== 'skip' &&
        target.name.text !== 'todo'
      );
    }
  }
  return false;
}

function indexFileTests(
  info: ParsedTestFile,
  titles: Set<string>,
  hitsByTitle: Map<string, IndexedTestHit[]>,
): void {
  const visit = (node: ts.Node, hooks: readonly ts.CallExpression[]): void => {
    let nextHooks = hooks;
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      const localHooks: ts.CallExpression[] = [];
      for (const stmt of node.statements) {
        if (
          ts.isExpressionStatement(stmt) &&
          ts.isCallExpression(stmt.expression) &&
          ts.isIdentifier(stmt.expression.expression)
        ) {
          const fn = stmt.expression.expression.text;
          if (fn === 'beforeEach' || fn === 'beforeAll' || fn === 'afterEach') {
            localHooks.push(stmt.expression);
          }
        }
      }
      if (localHooks.length > 0) nextHooks = [...hooks, ...localHooks];
    }

    if (ts.isCallExpression(node) && isActiveTestCall(node)) {
      const extracted = extractTestTitles(node.arguments[0], info.sf, info.src);
      for (const title of extracted) {
        if (title.length === 0) continue;
        titles.add(title);
        const list = hitsByTitle.get(title);
        const hit: IndexedTestHit = { abs: info.abs, node, hooks: nextHooks };
        if (list) list.push(hit);
        else hitsByTitle.set(title, [hit]);
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextHooks));
  };
  visit(info.sf, []);
}

/** Walk `testsDir` and build an AST index of every active `*.test.ts` test. */
export function indexSuiteTests(testsDir: string): TestSuiteIndex {
  const testsDirAbs = resolve(testsDir);
  const titles = new Set<string>();
  const hitsByTitle = new Map<string, IndexedTestHit[]>();
  const files = new Map<string, ParsedTestFile>();

  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'fixtures' && entry.name !== 'node_modules') walk(fullPath);
        continue;
      }
      if (!entry.name.endsWith('.test.ts')) continue;
      const info = loadParsedFile(resolve(fullPath), files, testsDirAbs);
      indexFileTests(info, titles, hitsByTitle);
    }
  };
  walk(testsDirAbs);

  return { titles, hitsByTitle, files, testsDirAbs };
}

/** Collect every identifier/token reachable from one test hit via local & imported test helpers. */
function collectReachableRefs(index: TestSuiteIndex, hit: IndexedTestHit): Set<string> {
  const refs = new Set<string>();
  const queue: Array<{ abs: string; id: string }> = [];
  const enqueueNode = (abs: string, node: ts.Node): void => {
    const local = new Set<string>();
    collectNodeRefs(node, local);
    for (const id of local) {
      refs.add(id);
      queue.push({ abs, id });
    }
  };

  // Inspect test body arguments and any `test.each(table)` arguments, excluding
  // `arguments[0]` (the test title string) so naming an option in a title alone
  // can never satisfy the gate without exercising it in code.
  for (let i = 1; i < hit.node.arguments.length; i += 1) {
    const arg = hit.node.arguments[i];
    if (arg) enqueueNode(hit.abs, arg);
  }
  if (ts.isCallExpression(hit.node.expression)) {
    for (const arg of hit.node.expression.arguments) {
      enqueueNode(hit.abs, arg);
    }
  }
  for (const hook of hit.hooks) enqueueNode(hit.abs, hook);

  const visited = new Set<string>();
  while (queue.length > 0) {
    const item = queue.pop();
    if (!item) break;
    const key = `${item.abs}::${item.id}`;
    if (visited.has(key)) continue;
    visited.add(key);

    const info = loadParsedFile(item.abs, index.files, index.testsDirAbs);
    for (const decl of info.decls.get(item.id) ?? []) {
      enqueueNode(item.abs, decl);
    }
    const imp = info.imports.get(item.id);
    if (imp) {
      const targetInfo = loadParsedFile(imp.fromAbs, index.files, index.testsDirAbs);
      for (const decl of targetInfo.decls.get(imp.exportedName) ?? []) {
        enqueueNode(imp.fromAbs, decl);
      }
    }
  }
  return refs;
}

const hitRefsCache = new WeakMap<IndexedTestHit, Set<string>>();

/** True iff at least one indexed `test(title, ...)` references `optionName` in its AST or helpers. */
export function testReferencesOption(
  index: TestSuiteIndex,
  title: string,
  optionName: string,
): boolean {
  const hits = index.hitsByTitle.get(title);
  if (!hits || hits.length === 0) return false;
  return hits.some((hit) => {
    let refs = hitRefsCache.get(hit);
    if (!refs) {
      refs = collectReachableRefs(index, hit);
      hitRefsCache.set(hit, refs);
    }
    return refs.has(optionName);
  });
}

/**
 * In-memory negative-control helper: parse synthetic TypeScript test source and
 * evaluate whether `test(title, ...)` references `optionName`.
 */
export function checkOptionReferencesInSource(
  source: string,
  title: string,
  optionName: string,
): boolean {
  const abs = '/virtual/synthetic.test.ts';
  const info = parseSourceText(abs, source, '/virtual');
  const titles = new Set<string>();
  const hitsByTitle = new Map<string, IndexedTestHit[]>();
  indexFileTests(info, titles, hitsByTitle);
  const files = new Map<string, ParsedTestFile>([[abs, info]]);
  return testReferencesOption(
    { titles, hitsByTitle, files, testsDirAbs: '/virtual' },
    title,
    optionName,
  );
}
