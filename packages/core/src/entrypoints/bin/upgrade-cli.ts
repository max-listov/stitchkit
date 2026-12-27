#!/usr/bin/env node
import { type Dirent, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
/**
 * `stitchkit upgrade` — the migration plan, from the package itself.
 *
 * A consumer used to recover its plan by cloning this repository and running a
 * script that lives only here, or by being handed the version range in a letter.
 * Both make upgrading depend on us. The changelog ships inside the package and
 * this binary reads it, so `bunx stitchkit@latest upgrade` answers "what do I
 * have to change" in one command, in the consumer's own project, with nobody
 * told anything.
 *
 * Node built-ins only, and a `node` shebang: `npx` must work as well as `bunx`.
 */
import { errnoOf } from '../../internal/errno';
import { planFixes, planUpgrade, renderUpgradePlan } from '../../internal/upgrade-plan';
import {
  type ProjectSource,
  renderUpgradeFixes,
  renderUpgradeVerdicts,
  scanStitchkitImports,
  upgradeFixesJson,
  upgradeVerdicts,
  upgradeVerdictsJson,
} from '../../internal/upgrade-usage';

const USAGE = `stitchkit upgrade — print every breaking change between the installed version and this one

  bunx stitchkit@latest upgrade            in a project that depends on stitchkit
  npx stitchkit@latest upgrade

Options
  --from <version>     installed version (default: the stitchkit in ./node_modules)
  --to <version>       target version (default: the version of this package)
  --cwd <dir>          project to read the installed version and imports from (default: .)
  --changelog <path>   changelog to plan from (default: the one in this package)
  --json               print the breaking items, the fixes and their verdicts as JSON

Each breaking item is matched against what the project imports from stitchkit:
"affects this project" (with file:line), "not used here", "behavioural — check
by hand" or, for an item written before machine lines, "not declared — check by hand".
The fixes of the range that name what they touch get the same verdicts in a
second section; a fix that carries no such line is only counted.
`;

/** Directories that hold dependencies or tooling state, never project source, at any depth. */
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.next',
  '.turbo',
  '.cache',
  '.release',
]);
/**
 * Build output sits beside a package's `package.json`; a `build/` or `out/` folder deeper in
 * `src/` is source, and skipping it would call a project that imports there "not used here".
 */
const OUTPUT_DIRECTORIES = new Set(['dist', 'build', 'out', 'coverage']);
/** What Cargo builds, beside its `Cargo.toml`: gigabytes, with the scripts of an app among them. */
const CARGO_OUTPUT = 'target';
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;

/** How the scan reads the project; a test substitutes a refusal no file mode produces for root. */
export interface ProjectSourceIo {
  readdir(path: string): readonly Dirent[];
  readFile(path: string): string;
}

/** A directory or file the scan could not read, by path relative to the project root. */
export interface Unscanned {
  readonly path: string;
  readonly code: string;
}

const DENIED = new Set(['EACCES', 'EPERM']);

/** The code of a permission refusal, or undefined for any other error. */
function deniedCode(error: unknown): string | undefined {
  const code = errnoOf(error);
  return code !== undefined && DENIED.has(code) ? code : undefined;
}

/**
 * Every source file of the project, by path relative to its root; links are not followed. A
 * directory or file the process may not read is listed as unscanned rather than ending the plan.
 */
export function projectSources(
  root: string,
  io: ProjectSourceIo = {
    readdir: (path) => readdirSync(path, { withFileTypes: true }),
    readFile: (path) => readFileSync(path, 'utf8'),
  },
): { sources: ProjectSource[]; unscanned: Unscanned[] } {
  const sources: ProjectSource[] = [];
  const unscanned: Unscanned[] = [];
  const attempt = <T>(path: string, read: () => T): T | undefined => {
    try {
      return read();
    } catch (error) {
      const code = deniedCode(error);
      if (code === undefined) throw error;
      unscanned.push({ path: relative(root, path) || '.', code });
      return undefined;
    }
  };
  const walk = (directory: string) => {
    const entries = attempt(directory, () => io.readdir(directory));
    const packageRoot =
      directory === root ||
      (entries ?? []).some((entry) => entry.name === 'package.json');
    const cargoRoot = (entries ?? []).some((entry) => entry.name === 'Cargo.toml');
    for (const entry of entries ?? []) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        const skipped =
          SKIPPED_DIRECTORIES.has(entry.name) ||
          (packageRoot && OUTPUT_DIRECTORIES.has(entry.name)) ||
          (cargoRoot && entry.name === CARGO_OUTPUT);
        if (!skipped) walk(path);
      } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
        const text = attempt(path, () => io.readFile(path));
        if (text !== undefined) sources.push({ path: relative(root, path), text });
      }
    }
  };
  walk(root);
  unscanned.sort((left, right) => (left.path < right.path ? -1 : 1));
  return { sources, unscanned };
}

/** `--name value`, or undefined. A flag with no value is an error, not an absence. */
function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`--${name} needs a value`);
  }
  return value;
}

/**
 * Root of the package this file was installed as: `dist/entrypoints/bin/upgrade-cli.js`
 * → the package, and `src/entrypoints/bin/upgrade-cli.ts` → the package when run
 * from source. The two trees are laid out alike, so one depth serves both.
 */
function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
}

function versionOf(packageJsonPath: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(packageJsonPath, 'utf8');
  } catch {
    return undefined;
  }
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || !('version' in parsed))
    return undefined;
  const { version } = parsed;
  return typeof version === 'string' ? version : undefined;
}

export interface UpgradeCliResult {
  /** What to write to stdout. */
  readonly output: string;
  /** Process exit code — 0 when the plan (or "nothing to do") was produced. */
  readonly code: number;
}

/**
 * The whole command as a function of its arguments and the filesystem, so the
 * gate can exercise the paths that matter — a project with no stitchkit
 * installed, a range that runs backwards, a changelog the package did not ship.
 */
export function runUpgradeCli(argv: readonly string[]): UpgradeCliResult {
  if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) {
    return { output: USAGE, code: 0 };
  }
  const [command] = argv;
  if (command !== 'upgrade') {
    return { output: `Unknown command "${command}".\n\n${USAGE}`, code: 1 };
  }

  const root = packageRoot();
  const to = option(argv, 'to') ?? versionOf(join(root, 'package.json'));
  if (to === undefined) {
    throw new Error(`Cannot read the version of the stitchkit at ${root}`);
  }

  const cwd = resolve(option(argv, 'cwd') ?? process.cwd());
  const from =
    option(argv, 'from') ??
    versionOf(join(cwd, 'node_modules', 'stitchkit', 'package.json'));
  if (from === undefined) {
    throw new Error(
      `No stitchkit found in ${join(cwd, 'node_modules')} — run this in the project that depends on it, or pass --from <installed version>`,
    );
  }

  const json = argv.includes('--json');
  if (from === to) {
    return json
      ? {
          output: `${JSON.stringify({ from, to, items: [], fixes: [], fixesWithoutAffects: 0, unscanned: [] }, null, 2)}\n`,
          code: 0,
        }
      : { output: `Already on ${to}. Nothing to upgrade.\n`, code: 0 };
  }

  const changelogPath = option(argv, 'changelog') ?? join(root, 'CHANGELOG.md');
  let changelog: string;
  try {
    changelog = readFileSync(changelogPath, 'utf8');
  } catch {
    throw new Error(`Cannot read the changelog at ${changelogPath}`);
  }

  const plan = planUpgrade(changelog, from, to);
  const fixes = planFixes(changelog, from, to);
  const { sources, unscanned } = projectSources(cwd);
  const imports = scanStitchkitImports(sources);
  const verdicts = upgradeVerdicts(
    plan.flatMap((change) => change.items),
    imports,
  );
  const fixVerdicts = upgradeVerdicts(fixes.declared, imports);
  if (json) {
    const document = {
      from,
      to,
      items: upgradeVerdictsJson(verdicts),
      fixes: upgradeFixesJson(fixVerdicts),
      fixesWithoutAffects: fixes.withoutAffects,
      unscanned,
    };
    return { output: `${JSON.stringify(document, null, 2)}\n`, code: 0 };
  }
  const usage = [
    renderUpgradeVerdicts(verdicts),
    renderUpgradeFixes(fixVerdicts, fixes.withoutAffects),
  ]
    .filter(Boolean)
    .join('\n');
  const skipped =
    unscanned.length === 0
      ? ''
      : `\n## Not scanned\n\nThe verdicts above do not include these paths (no permission to read them):\n\n${unscanned
          .map((entry) => `- ${entry.path} (${entry.code})`)
          .join('\n')}\n`;
  return {
    output: `${renderUpgradePlan(plan, from, to)}${usage ? `\n${usage}` : ''}${skipped}`,
    code: 0,
  };
}

/**
 * Was this file executed as a program, rather than imported?
 *
 * Through the real install path that is a **symlink** question, not a string
 * one: npm and bun link `node_modules/.bin/stitchkit` at the built file, Node
 * keeps the link in `argv[1]` and resolves `import.meta.url` to its target. A
 * direct comparison of the two is therefore false for every consumer, and the
 * binary becomes a silent no-op — exit 0, no output, nothing to notice — while
 * running the same file in place works perfectly. Both arguments are passed in
 * so this is decidable without launching a process: under Bun `argv[1]` is
 * already resolved, so a spawned symlink proves nothing about Node.
 */
export function isDirectInvocation(invoked: string | undefined, self: string): boolean {
  if (invoked === undefined) return false;
  if (invoked === self || pathToFileURL(invoked).href === pathToFileURL(self).href)
    return true;
  try {
    return realpathSync(invoked) === realpathSync(self);
  } catch {
    return false;
  }
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  try {
    const { output, code } = runUpgradeCli(process.argv.slice(2));
    process.stdout.write(output);
    process.exit(code);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
