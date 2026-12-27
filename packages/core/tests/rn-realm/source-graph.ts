/**
 * What a phone bundler sees of an entrypoint: the source modules it loads and the
 * computed `import()` the Hermes compiler refuses. Shared by the subpath tests that
 * prove a browser/Hermes-safe entry never reaches the root default peer loader.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from '@typescript/typescript6';
import { CORE_SRC } from './rn-realm';

/** The root entry and the module holding its default Socket.IO peer loader. */
export const ROOT_ENTRY = join(CORE_SRC, 'entrypoints/index.ts');
export const DEFAULT_PEER = 'browser/socket-io-default-peer.ts';

/** Every dynamic `import()` whose specifier is not a string literal, as written. */
export function computedImports(code: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      !(node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]))
    )
      // Without the comments, which a bundler keeps or drops as it likes.
      found.push(
        `import(${node.arguments.map((one) => one.getText(source)).join(', ')})`,
      );
    ts.forEachChild(node, visit);
  };
  const source = ts.createSourceFile('bundle.js', code, ts.ScriptTarget.Latest, true);
  visit(source);
  return found;
}

const transpiler = new Bun.Transpiler({ loader: 'ts' });

function resolveSource(from: string, specifier: string): string {
  const base = resolve(dirname(from), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    if (candidate.endsWith('.ts') || candidate.endsWith('.tsx'))
      if (existsSync(candidate)) return candidate;
  }
  throw new Error(`cannot resolve ${specifier} from ${from}`);
}

/** Every source module a bundler loads from `entry`; type-only imports carry no code. */
export function sourceGraph(entry: string): Set<string> {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const { path } of transpiler.scanImports(readFileSync(file, 'utf8'))) {
      if (path.startsWith('.')) visit(resolveSource(file, path));
    }
  };
  visit(entry);
  return new Set([...seen].map((file) => relative(CORE_SRC, file)));
}
