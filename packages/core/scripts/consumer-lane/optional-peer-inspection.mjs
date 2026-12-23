import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function packageNameFromPath(input) {
  const normalized = input.replaceAll('\\', '/');
  const marker = 'node_modules/';
  const at = normalized.lastIndexOf(marker);
  if (at < 0) return undefined;
  const parts = normalized.slice(at + marker.length).split('/');
  if (!parts[0]) return undefined;
  return parts[0].startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0];
}

/**
 * Walk `metafile.inputs` from bundle entry points and collect every optional peer
 * reached outside the internal dependency graph of already-allowed runtime peers.
 *
 * Stopping traversal at allowed peer boundaries keeps the gate strict on stitchkit
 * and all non-peer dependencies without blaming stitchkit when an allowed upstream
 * peer (such as `@modelcontextprotocol/server@2.5.0`) depends internally on another
 * optional peer (such as `@opentelemetry/api`).
 */
export function observedRuntimeOptionalPeers({ metafile, optionalPeers, allowed }) {
  const inputs = metafile?.inputs ?? {};
  const allowedSet = new Set(allowed);
  const entryPoints = Object.values(metafile?.outputs ?? {})
    .map((output) => output?.entryPoint)
    .filter((entryPoint) => typeof entryPoint === 'string' && entryPoint in inputs);
  if (entryPoints.length === 0) {
    return Object.keys(inputs)
      .map(packageNameFromPath)
      .filter((name) => name && optionalPeers.has(name));
  }
  const visited = new Set();
  const observed = new Set();
  const queue = [...entryPoints];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || visited.has(file)) continue;
    visited.add(file);
    const pkg = packageNameFromPath(file);
    if (pkg && optionalPeers.has(pkg)) {
      observed.add(pkg);
      if (allowedSet.has(pkg)) continue;
    }
    const info = inputs[file];
    for (const imp of info?.imports ?? []) {
      if (typeof imp?.path === 'string' && imp.path in inputs) {
        if (!visited.has(imp.path)) queue.push(imp.path);
      } else if (
        imp?.external === true &&
        typeof imp.path === 'string' &&
        !imp.path.startsWith('.') &&
        !imp.path.startsWith('node:')
      ) {
        const parts = imp.path.split('/');
        const extPkg =
          imp.path.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0];
        if (extPkg && optionalPeers.has(extPkg)) observed.add(extPkg);
      }
    }
  }
  return [...observed];
}

function resolveDeclaration(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.d.ts`,
    base.endsWith('.js') ? `${base.slice(0, -3)}.d.ts` : undefined,
    join(base, 'index.d.ts'),
  ];
  return candidates.find(
    (candidate) => candidate && existsSync(candidate) && statSync(candidate).isFile(),
  );
}

/**
 * Strip comments before looking for imports.
 *
 * The scanner reads raw `.d.ts` text, so a JSDoc example showing
 * `import('@socket.io/bun-engine')` was counted as a real dependency of a
 * declaration that must stay Bun-free — a false positive that pressures the
 * author to document the API worse. Only unambiguous comment forms are
 * removed: block comments, which is what JSDoc always is, and line comments
 * that begin a line. Neither can swallow an import statement.
 */
function withoutComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

export function declarationPackages(entryFile) {
  const packages = new Set();
  const visited = new Set();
  const visit = (file) => {
    if (visited.has(file)) return;
    visited.add(file);
    const source = withoutComments(readFileSync(file, 'utf8'));
    const imports = source.matchAll(/(?:\bfrom\s*|\bimport\s*\()\s*['"]([^'"]+)['"]/g);
    for (const match of imports) {
      const specifier = match[1];
      if (!specifier) continue;
      if (specifier.startsWith('.')) {
        const next = resolveDeclaration(file, specifier);
        if (next) visit(next);
        continue;
      }
      if (specifier.startsWith('node:')) continue;
      const parts = specifier.split('/');
      const packageName = specifier.startsWith('@')
        ? `${parts[0]}/${parts[1]}`
        : parts[0];
      if (packageName) packages.add(packageName);
    }
  };
  visit(entryFile);
  return [...packages];
}
