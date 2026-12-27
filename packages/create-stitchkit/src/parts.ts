import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { defaultProjectFormatter, formatProject, type ProjectFormatter } from './format';
import type { Database, Part } from './options';
import { applyOverlay, ChangeHasNoPlace } from './overlay';
import {
  type MaterialisedTemplateFile,
  materialiseTemplateFiles,
  stitchkitRange,
  withProjectNames,
} from './scaffold';

/**
 * Ready parts of an application, added when it is created or whenever it needs one.
 *
 * A part is a layer like a database or an example. The difference is that it may meet a
 * project somebody has worked on, so it creates files, changes lines it can find, and
 * writes nothing at all when one of its changes has no place.
 */
interface Recipe {
  /** What it consists of, in `parts/`. */
  layers: readonly string[];
  /** Parts this one is built on. */
  needs: readonly Part[];
  /** Layers for one database; a part with them does not work without one. */
  databases?: Partial<Record<Database, string>>;
  /** Files of the application template and its parts that do the same job here. */
  borrows?: readonly Borrowed[];
  /** A file only this part brings: the project has the part when it has the file. */
  landmark: string;
}

interface Borrowed {
  /** Inside this package. */
  from: string;
  to: string;
  /** Where the shared package of the application is, seen from the file here. */
  shared?: string;
}

/** The templates a part has a place in. */
type Kind = 'application' | 'site';

const SCHEMA = 'parts/inquiries/packages/shared/src/schemas/inquiries.ts';
const BACKEND = 'parts/inquiries/packages/backend/src/lib';
const VISITORS = 'parts/owner/packages/backend/src/lib';
const TABLES = 'parts/inquiries-sqlite/packages/backend/src/lib';
const FORM = 'template/packages/frontend/src/components/ui/form.ts';
const shared = '../src/inquiries/schema';

const RECIPES: Record<Kind, Partial<Record<Part, Recipe>>> = {
  application: {
    owner: {
      layers: ['owner'],
      needs: [],
      landmark: 'packages/backend/src/lib/owner.ts',
    },
    inquiries: {
      layers: ['inquiries'],
      needs: ['owner'],
      databases: { sqlite: 'inquiries-sqlite', postgres: 'inquiries-postgres' },
      landmark: 'packages/backend/src/lib/inquiries.ts',
    },
  },
  site: {
    inquiries: {
      layers: ['site-inquiries'],
      needs: [],
      borrows: [
        { from: SCHEMA, to: 'src/inquiries/schema.ts' },
        { from: FORM, to: 'src/inquiries/form.ts' },
        {
          from: 'parts/inquiries/packages/config/src/inquiries.ts',
          to: 'server/notify-url.ts',
        },
        { from: `${TABLES}/inquiries-store.ts`, to: 'server/inquiries-store.ts', shared },
        { from: `${TABLES}/inquiries-tables.ts`, to: 'server/inquiries-tables.ts' },
        { from: `${BACKEND}/notices.ts`, to: 'server/notices.ts', shared },
        { from: `${BACKEND}/notices.test.ts`, to: 'server/notices.test.ts', shared },
        { from: `${BACKEND}/receivers.ts`, to: 'server/receivers.ts', shared },
        { from: `${BACKEND}/receivers.test.ts`, to: 'server/receivers.test.ts', shared },
        { from: `${VISITORS}/visitor-limit.ts`, to: 'server/visitor-limit.ts' },
        { from: `${VISITORS}/visitor-limit.test.ts`, to: 'server/visitor-limit.test.ts' },
      ],
      landmark: 'server/inquiries.ts',
    },
  },
};

const PACKAGE = resolve(import.meta.dir, '..');
const PARTS = join(PACKAGE, 'parts');
/** Stands in a path for the moment the part is added: a migration is named by it. */
const NOW = '__now__';

const ManifestSchema = z.looseObject({ name: z.string().regex(/^@[^/]+\/config$/) });
const IdentitySchema = z.looseObject({ identity: z.looseObject({ slug: z.string() }) });
/** What makes the ready pages of a site; the application has nothing like it. */
export const SITE_LANDMARK = 'scripts/ready-pages.ts';
const DeclarationSchema = z.looseObject({
  env: z.looseObject({ variables: z.array(z.looseObject({ name: z.string() })) }),
});

async function textOf(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return undefined;
    throw error;
  }
}

interface Described {
  kind: Kind;
  /** The name the project gives its packages. */
  slug: string;
  /** The database it declares. */
  database: Database;
}

async function describeProject(project: string): Promise<Described> {
  const declared = await textOf(join(project, 'project.json'));
  if (declared && (await textOf(join(project, SITE_LANDMARK))) !== undefined) {
    const { identity } = IdentitySchema.parse(JSON.parse(declared));
    return { kind: 'site', slug: identity.slug, database: 'none' };
  }
  const manifest = await textOf(join(project, 'packages/config/package.json'));
  const features = await textOf(join(project, 'packages/backend/src/features.ts'));
  if (!manifest || !declared || !features)
    throw new Error(
      `${project} is not a project of the application or the site template, so a part has no place in it.`,
    );
  const { name } = ManifestSchema.parse(JSON.parse(manifest));
  const variables = DeclarationSchema.parse(JSON.parse(declared)).env.variables;
  const declares = (variable: string) =>
    variables.some((entry) => entry.name === variable);
  return {
    kind: 'application',
    slug: name.slice(1, name.indexOf('/')),
    database: declares('DATABASE_URL')
      ? 'postgres'
      : declares('DATABASE_PATH')
        ? 'sqlite'
        : 'none',
  };
}

function recipeOf(kind: Kind, part: Part): Recipe {
  const recipe = RECIPES[kind][part];
  if (recipe) return recipe;
  throw new Error(`The ${kind} template has no ${part} part.`);
}

/** The asked parts and what they are built on, each after what it needs. */
function inOrder(kind: Kind, asked: readonly Part[]): Part[] {
  const ordered = new Set<Part>();
  const visit = (part: Part): void => {
    recipeOf(kind, part).needs.forEach(visit);
    ordered.add(part);
  };
  asked.forEach(visit);
  return [...ordered];
}

function layersOf(part: Part, { kind, database }: Described): string[] {
  const { layers, databases } = recipeOf(kind, part);
  if (!databases) return [...layers];
  const own = databases[database];
  if (own) return [...layers, own];
  throw new Error(
    `The ${part} part keeps what it receives, and this project has no database. docs/DATABASE.md says how to add one.`,
  );
}

async function borrowedFiles(
  part: Part,
  kind: Kind,
): Promise<MaterialisedTemplateFile[]> {
  return await Promise.all(
    (recipeOf(kind, part).borrows ?? []).map(async ({ from, to, shared: place }) => {
      const content = await readFile(join(PACKAGE, from), 'utf8');
      return {
        sourcePath: from,
        outputPath: to,
        operation: 'replace' as const,
        content: place ? content.replaceAll("'@app/shared'", `'${place}'`) : content,
      };
    }),
  );
}

/** Every file of a part, in the words of this project. */
async function filesOf(
  part: Part,
  project: Described,
): Promise<MaterialisedTemplateFile[]> {
  const layers = await Promise.all(
    layersOf(part, project).map((layer) => materialiseTemplateFiles(join(PARTS, layer))),
  );
  const files = [...layers.flat(), ...(await borrowedFiles(part, project.kind))];
  if (project.kind === 'application') return files;
  // A project of one package has no catalog to look a range up in.
  const range = await stitchkitRange();
  return files.map((file) =>
    file.outputPath === 'package.json' && typeof file.content === 'string'
      ? { ...file, content: file.content.replaceAll('"catalog:"', JSON.stringify(range)) }
      : file,
  );
}

function timestamp(now: Date): string {
  return now.toISOString().replace(/\D/g, '').slice(0, 14);
}

const SnapshotSchema = z.looseObject({
  operations: z.array(z.looseObject({ service: z.string(), action: z.string() })),
});
const byName = (left: string, right: string) => (left < right ? -1 : 1);

/** Files a project derives, whose lists stand in an order of their own. */
const DERIVED: Record<string, (value: unknown) => unknown> = {
  'project.json': (value) => {
    const declaration = DeclarationSchema.parse(value);
    const variables = declaration.env.variables.toSorted((left, right) =>
      left.name.localeCompare(right.name),
    );
    return { ...declaration, env: { ...declaration.env, variables } };
  },
  'packages/backend/src/surface.snapshot.json': (value) => {
    const snapshot = SnapshotSchema.parse(value);
    const operations = snapshot.operations.toSorted((left, right) =>
      byName(`${left.service} ${left.action}`, `${right.service} ${right.action}`),
    );
    return { ...snapshot, operations };
  },
};

function inDerivedOrder(path: string, content: string): string {
  const order = DERIVED[path];
  if (!order) return content;
  return `${JSON.stringify(order(JSON.parse(content)), undefined, 2)}\n`;
}

/** What one file of a part makes of the file that is there. */
function changed(
  file: MaterialisedTemplateFile,
  content: string,
  existing: string | undefined,
): string {
  if (file.operation === 'replace') {
    if (existing !== undefined && existing !== content)
      throw new Error('The project has a file of its own here.');
    return content;
  }
  if (existing === undefined) throw new Error('The file is not there.');
  if (file.operation === 'append' && existing.includes(content.trim())) return existing;
  return applyOverlay(file.operation, existing, content);
}

function refusal(path: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  const lead = error instanceof ChangeHasNoPlace ? 'Make this change by hand. ' : '';
  return `${path}\n${lead}${reason}`;
}

/** Adds the parts and returns those the project did not have. Nothing is written on a refusal. */
export async function addParts(
  project: string,
  asked: readonly Part[],
  options: { formatter?: ProjectFormatter; now?: Date } = {},
): Promise<Part[]> {
  const described = await describeProject(project);
  const { kind, slug } = described;
  const added: Part[] = [];
  for (const part of inOrder(kind, asked)) {
    if ((await textOf(join(project, recipeOf(kind, part).landmark))) === undefined)
      added.push(part);
    else if (asked.includes(part))
      throw new Error(`${project} already has the ${part} part.`);
  }

  const written = new Map<string, string>();
  const refusals: string[] = [];
  for (const part of added) {
    for (const file of await filesOf(part, described)) {
      const path = file.outputPath.replace(NOW, timestamp(options.now ?? new Date()));
      if (typeof file.content !== 'string')
        throw new Error(`A part brings text only: ${file.sourcePath}`);
      const existing = written.get(path) ?? (await textOf(join(project, path)));
      try {
        const content = withProjectNames(file.content, slug);
        written.set(path, inDerivedOrder(path, changed(file, content, existing)));
      } catch (error) {
        refusals.push(refusal(path, error));
      }
    }
  }
  if (refusals.length > 0)
    throw new Error(
      `Nothing was written, because ${refusals.length === 1 ? 'one change has' : `${refusals.length} changes have`} no place. Make them by hand and run the command again.\n\n${refusals.join('\n\n')}`,
    );

  for (const [path, content] of written) {
    const target = join(project, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  formatProject(project, options.formatter ?? defaultProjectFormatter(), [
    ...written.keys(),
  ]);
  return added;
}
