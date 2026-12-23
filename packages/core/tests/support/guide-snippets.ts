/**
 * Guide examples compiled and run against the current source.
 *
 * A `ts` block in `docs/guide/` or the README is read from its section, type-checked as a module of
 * its own with every `stitchkit/*` import resolved to the source entrypoint the package exports,
 * and — when it is a whole program — written to a scratch directory and run with Bun. A block whose
 * first line is `// <path>.ts` is that file of a small project: blocks of one section that name
 * their files import each other by relative path, exactly as a reader lays them out.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from '@typescript/typescript6';
import { z } from 'zod';

const CORE = join(import.meta.dir, '../..');
export const REPOSITORY = join(CORE, '../..');

const PackageExportsSchema = z.object({
  exports: z.record(z.string(), z.union([z.string(), z.object({ import: z.string() })])),
});

/** Every public `stitchkit` import, mapped to the source entrypoint its `dist` file is built from. */
export function sourceEntrypointPaths(): Record<string, string[]> {
  const { exports } = PackageExportsSchema.parse(
    JSON.parse(readFileSync(join(CORE, 'package.json'), 'utf8')),
  );
  const paths: Record<string, string[]> = {};
  for (const [subpath, target] of Object.entries(exports)) {
    const file = typeof target === 'string' ? target : target.import;
    const match = /^\.\/dist\/entrypoints\/(.+)\.js$/u.exec(file);
    if (!match?.[1]) continue;
    const name = subpath === '.' ? 'stitchkit' : `stitchkit/${subpath.slice(2)}`;
    paths[name] = [join(CORE, 'src/entrypoints', `${match[1]}.ts`)];
  }
  return paths;
}

/** One `ts` block of a guide: its text and, when its first line names one, its project file. */
export interface GuideSnippet {
  readonly text: string;
  readonly file?: string;
}

/** The `ts` blocks between `heading` and the next heading of the same or a higher level. */
export function guideSection(document: string, heading: string): GuideSnippet[] {
  const markdown = readFileSync(join(REPOSITORY, document), 'utf8');
  const start = markdown.indexOf(`\n${heading}\n`);
  if (start < 0) throw new Error(`${document}: section "${heading}" not found`);
  const level = /^#+/u.exec(heading)?.[0].length ?? 2;
  const rest = markdown.slice(start + heading.length + 2);
  const end = rest.search(new RegExp(`\\n#{1,${level}} `, 'u'));
  const section = end < 0 ? rest : rest.slice(0, end);
  return [...section.matchAll(/```ts\n([\s\S]*?)```/gu)].map((match) => {
    const text = match[1] ?? '';
    const file = /^\/\/ (\S+\.ts)\n/u.exec(text)?.[1];
    return file === undefined ? { text } : { text, file };
  });
}

/** The one block of a section that contains `marker`; anything else is a broken selection. */
export function snippetContaining(
  snippets: readonly GuideSnippet[],
  marker: string,
): GuideSnippet {
  const found = snippets.filter((snippet) => snippet.text.includes(marker));
  if (found.length !== 1) {
    throw new Error(`expected one block containing "${marker}", found ${found.length}`);
  }
  const [snippet] = found;
  if (!snippet) throw new Error(`no block contains "${marker}"`);
  return snippet;
}

/**
 * Type-check virtual files (absolute path → text) in one program, strict as an application is.
 * Returns the diagnostics of each file; an empty list is a file that compiles.
 */
export function compileVirtualFiles(
  files: ReadonlyMap<string, string>,
): Map<string, string[]> {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
    strict: true,
    noUncheckedIndexedAccess: true,
    skipLibCheck: true,
    noEmit: true,
    types: ['bun'],
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
    paths: sourceEntrypointPaths(),
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const text = files.get(fileName);
    return text !== undefined
      ? ts.createSourceFile(fileName, text, languageVersion)
      : getSourceFile(fileName, languageVersion, onError, shouldCreate);
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (fileName) => files.has(fileName) || fileExists(fileName);
  // Relative imports between virtual files resolve only through directories that exist.
  const directoryExists = host.directoryExists?.bind(host);
  host.directoryExists = (directory) =>
    [...files.keys()].some((fileName) => fileName.startsWith(`${directory}/`)) ||
    (directoryExists?.(directory) ?? true);
  const readFile = host.readFile.bind(host);
  host.readFile = (fileName) => files.get(fileName) ?? readFile(fileName);
  const program = ts.createProgram([...files.keys()], options, host);
  return new Map(
    [...files.keys()].map((fileName) => {
      const source = program.getSourceFile(fileName);
      const diagnostics = [
        ...program.getSyntacticDiagnostics(source),
        ...program.getSemanticDiagnostics(source),
      ].map((diagnostic) => {
        const at =
          diagnostic.file && diagnostic.start !== undefined
            ? `:${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1}`
            : '';
        return `${fileName.slice(CORE.length + 1)}${at} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`;
      });
      return [fileName, diagnostics];
    }),
  );
}

/**
 * The budget of a test that type-checks snippets: one TypeScript program over the source
 * entrypoints. It takes a second or two alone and well past five — `bun test`'s default — when a
 * full gate shares the machine, which is not what such a test checks.
 */
export const TYPECHECK_TIMEOUT_MS = 60_000;

/** Type-check standalone snippets, each as its own module; returns the diagnostics per snippet. */
export function compileSnippets(
  snippets: readonly string[],
  prefix = 'guide_snippet',
): string[][] {
  const files = new Map(
    snippets.map((text, index) => [join(CORE, `__${prefix}_${index}.ts`), text]),
  );
  return [...compileVirtualFiles(files).values()];
}

/**
 * A scratch project a reader would have: the files written where they name themselves, a
 * `tsconfig.json` resolving `stitchkit/*` to the source, and the core's `node_modules`.
 */
export function writeScratchProject(files: ReadonlyMap<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'stitchkit-guide-'));
  symlinkSync(join(CORE, 'node_modules'), join(root, 'node_modules'), 'dir');
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { paths: sourceEntrypointPaths() } }),
  );
  for (const [file, text] of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}
