import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  extname,
  join,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';
import { z } from 'zod';
import { defaultProjectFormatter, formatProject, type ProjectFormatter } from './format';
import {
  APP_IDENTITY_PATH,
  type ApplicationIdentity,
  createApplicationIdentity,
  productIdentifier,
  renderAppIdentityModule,
  withIdentity,
} from './identity';
import { applyOverlay, type OverlayOperation, overlayOperation } from './overlay';

const TEXT_EXTENSIONS = new Set([
  '.cjs',
  '.css',
  '.example',
  '.html',
  '.js',
  '.json',
  '.lock',
  '.md',
  '.mjs',
  '.prisma',
  '.sql',
  '.ts',
  '.tsx',
  '.txt',
  '.yaml',
  '.yml',
]);

/** The database a template names; a project gets one with its own name. */
const NEUTRAL_DATABASE = 'stitchkit_starter';

/** The product in the names of a template's client: `createAppClient`, `AppClientOptions`. */
const NEUTRAL_CLIENT = 'AppClient';

const TEMPLATE_RENAMES = new Map([
  // `.env` itself is never shipped: `scripts/local-env.ts` writes it from `.env.example`
  // on first run, so a clone gets one too.
  ['_env.example', '.env.example'],
  ['_gitignore', '.gitignore'],
]);

const RootManifestSchema = z.looseObject({
  name: z.string().min(1),
  catalog: z.record(z.string(), z.string()).optional(),
  workspaces: z.unknown().optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

const MemberManifestSchema = z.looseObject({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

/** The manifests of the workspace members; every template keeps them in `packages/*`. */
async function packageManifests(root: string): Promise<string[]> {
  const members = await readdir(join(root, 'packages'), { withFileTypes: true });
  return members
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, 'packages', entry.name, 'package.json'));
}

const ScaffolderManifestSchema = z.looseObject({
  version: z.string().min(1),
});

const PassportManifestSchema = z.looseObject({
  identity: z
    .looseObject({
      repositoryId: z.string().optional(),
      project: z.string().optional(),
    })
    .optional(),
});

/** The StitchKit range every new project takes, written once in the application template. */
export async function stitchkitRange(): Promise<string> {
  const manifestPath = resolve(import.meta.dir, '../template/package.json');
  return z
    .looseObject({ catalog: z.looseObject({ stitchkit: z.string().min(1) }) })
    .parse(JSON.parse(await readFile(manifestPath, 'utf8'))).catalog.stitchkit;
}

async function readScaffolderVersion(): Promise<string> {
  const manifestPath = resolve(import.meta.dir, '../package.json');
  return ScaffolderManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')))
    .version;
}

/**
 * What never travels — as data, because two consumers read it.
 *
 * Copying is one of them; **packing** is the other, and it does not run this
 * function at all: `bun pm pack` reads the `files` field of
 * `create-stitchkit/package.json`. A name excluded here and forgotten there is
 * still published, which is exactly how `.build-stamp.json` — a build output
 * that is only true where its build ran — reached the packed template after
 * being excluded from the copy. `tests/scaffold.test.ts` holds the two lists
 * together, so an addition here fails until the manifest carries it too.
 */
export const IGNORED_DIRECTORIES = new Set([
  // What `macos/manage.ts` of the local-service template builds.
  '.build.noindex',
  // What a role writes beside its code, such as a feature's SQLite file.
  '.data',
  '.next',
  '.stitchkit',
  'coverage',
  'dist',
  'node_modules',
  'playwright-report',
  'test-results',
]);

/** Whole file names that are output, not source. */
export const IGNORED_FILE_NAMES = new Set([
  '.env',
  '.build-stamp.json',
  'next-env.d.ts',
  // What StitchDevKit writes for one machine; `.devkit/plugins` beside them is source.
  'gates.json',
  'consumer-update.lock',
]);

/** Suffixes with the same meaning. */
export const IGNORED_FILE_SUFFIXES = ['.log', '.tsbuildinfo'];

export function isTemplateSourcePathIncluded(sourcePath: string): boolean {
  const normalized = sourcePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized) return true;

  const segments = normalized.split('/');
  if (segments.some((segment) => IGNORED_DIRECTORIES.has(segment))) return false;
  if (
    normalized === 'packages/db/src/generated' ||
    normalized.startsWith('packages/db/src/generated/')
  )
    return false;

  const name = basename(normalized);
  if (IGNORED_FILE_NAMES.has(name)) return false;
  return !IGNORED_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function shouldIncludeTemplatePath(
  templateDirectory: string,
  sourcePath: string,
): boolean {
  return isTemplateSourcePathIncluded(relative(templateDirectory, sourcePath));
}

function portablePath(path: string): string {
  return path.split(sep).join('/');
}

export interface MaterialisedTemplateFile {
  sourcePath: string;
  outputPath: string;
  content: string | Uint8Array;
  operation: OverlayOperation;
}

function isUnsafeDestination(destination: string): boolean {
  const root = parse(destination).root;
  const home = resolve(homedir());
  return destination === root || destination === home;
}

async function assertDestinationAvailable(destination: string): Promise<boolean> {
  if (isUnsafeDestination(destination)) {
    throw new Error('Refusing to scaffold into a filesystem root or home directory');
  }

  try {
    const info = await lstat(destination);
    if (info.isSymbolicLink()) {
      throw new Error(`Destination cannot be a symbolic link: ${destination}`);
    }
    if (!info.isDirectory()) {
      throw new Error(`Destination exists and is not a directory: ${destination}`);
    }
    const entries = await readdir(destination);
    if (entries.length > 0) {
      throw new Error(`Destination is not empty: ${destination}`);
    }
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return false;
    throw error;
  }
}

async function collectMaterialisedFiles(
  templateDirectory: string,
  directory: string,
  files: MaterialisedTemplateFile[],
): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    const sourcePath = join(directory, entry.name);
    if (!shouldIncludeTemplatePath(templateDirectory, sourcePath)) continue;

    if (entry.isDirectory()) {
      await collectMaterialisedFiles(templateDirectory, sourcePath, files);
      continue;
    }
    if (!entry.isFile()) {
      throw new Error(`Template entries must be files or directories: ${sourcePath}`);
    }

    const { name, operation } = overlayOperation(entry.name);
    const targetName = TEMPLATE_RENAMES.get(name);
    const sourceRelativePath = relative(templateDirectory, sourcePath);
    const outputRelativePath = join(dirname(sourceRelativePath), targetName ?? name);
    const content =
      TEXT_EXTENSIONS.has(extname(name)) || targetName
        ? await readFile(sourcePath, 'utf8')
        : await readFile(sourcePath);

    files.push({
      sourcePath: portablePath(sourceRelativePath),
      outputPath: portablePath(outputRelativePath),
      content,
      operation,
    });
  }
}

export async function materialiseTemplateFiles(
  templateDirectory: string,
): Promise<MaterialisedTemplateFile[]> {
  const files: MaterialisedTemplateFile[] = [];
  await collectMaterialisedFiles(templateDirectory, templateDirectory, files);
  return files;
}

/** The words of a template, with the names of the project in their place. */
export function withProjectNames(content: string, slug: string): string {
  return content
    .replaceAll('@app/', `@${slug}/`)
    .replaceAll(NEUTRAL_DATABASE, slug.replaceAll('-', '_'));
}

async function writeMaterialisedFiles(
  destination: string,
  files: MaterialisedTemplateFile[],
  identity: ApplicationIdentity,
): Promise<void> {
  for (const file of files) {
    const targetPath = join(destination, file.outputPath);
    await mkdir(dirname(targetPath), { recursive: true });
    const content =
      typeof file.content === 'string'
        ? withProjectNames(file.content, identity.slug).replaceAll(
            NEUTRAL_CLIENT,
            `${productIdentifier(identity)}Client`,
          )
        : file.content;
    if (file.operation !== 'replace') {
      if (typeof content !== 'string') {
        throw new Error(`An overlay adds to text only: ${file.sourcePath}`);
      }
      const existing = await readFile(targetPath, 'utf8');
      await writeFile(targetPath, applyOverlay(file.operation, existing, content));
    } else {
      await writeFile(targetPath, content);
    }
  }
}

export async function scaffoldProject(
  templateDirectory: string,
  destination: string,
  options: {
    /** Laid over the template in this order: the database, then the example. */
    overlays?: readonly string[];
    displayName?: string;
    identityModule?: boolean;
    lockfile?: boolean;
    stitchkitCatalogTarget?: string;
    /** The formatter run over the finished tree; the generator's own native Biome by default. */
    formatter?: ProjectFormatter;
    /** Starter version recorded in `project.json`; defaults to `create-stitchkit`'s own package version. */
    starterVersion?: string;
  } = {},
): Promise<void> {
  const resolvedDestination = resolve(destination);
  const identity = createApplicationIdentity(resolvedDestination, options.displayName);
  const destinationExisted = await assertDestinationAvailable(resolvedDestination);
  await mkdir(resolvedDestination, { recursive: true });

  try {
    await writeMaterialisedFiles(
      resolvedDestination,
      await materialiseTemplateFiles(templateDirectory),
      identity,
    );
    for (const overlay of options.overlays ?? []) {
      await writeMaterialisedFiles(
        resolvedDestination,
        await materialiseTemplateFiles(overlay),
        identity,
      );
    }
    if (options.lockfile === false) {
      await rm(join(resolvedDestination, 'bun.lock'), { force: true });
    }
    // The declaration travels with the template; only its identity and starter
    // version belong to this scaffold pass. Rewriting the whole file here would
    // make the scaffolder a second author of roles, build and release steps.
    const declarationPath = join(resolvedDestination, 'project.json');
    const starterVersion = options.starterVersion ?? (await readScaffolderVersion());
    const declaration = withIdentity(
      JSON.parse(await readFile(declarationPath, 'utf8')),
      identity,
      starterVersion,
    );
    await writeFile(declarationPath, `${JSON.stringify(declaration, undefined, 2)}\n`);
    // Derived from the declaration, so it is stamped in the same pass.
    if (options.identityModule !== false) {
      const identityPath = join(resolvedDestination, APP_IDENTITY_PATH);
      await mkdir(dirname(identityPath), { recursive: true });
      await writeFile(identityPath, renderAppIdentityModule(declaration.identity));
    }
    const passportPath = join(resolvedDestination, '.passport.json');
    const passportSource = await readFile(passportPath, 'utf8').catch(
      (error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
          return null;
        throw error;
      },
    );
    if (passportSource !== null) {
      const passport = PassportManifestSchema.parse(JSON.parse(passportSource));
      const updatedPassport = {
        ...passport,
        ...(passport.identity !== undefined && {
          identity: {
            ...passport.identity,
            ...(passport.identity.repositoryId !== undefined && {
              repositoryId: `example/${identity.slug}`,
            }),
            ...(passport.identity.project !== undefined && {
              project: identity.slug,
            }),
          },
        }),
      };
      await writeFile(passportPath, `${JSON.stringify(updatedPassport, undefined, 2)}\n`);
    }
    const manifestPath = join(resolvedDestination, 'package.json');
    const manifest = RootManifestSchema.parse(
      JSON.parse(await readFile(manifestPath, 'utf8')),
    );
    const catalog = options.stitchkitCatalogTarget
      ? { ...(manifest.catalog ?? {}), stitchkit: options.stitchkitCatalogTarget }
      : manifest.catalog;
    // Bun reads a catalog only in a workspace root. A single-package project
    // has no workspace, so `catalog:` there fails `bun install` with "not in
    // the catalog"; its dependency line is the one declaration of the range.
    const isWorkspace = manifest.workspaces !== undefined;
    const localReference = (name: 'stitchkit' | 'stitchkit-tui'): string => {
      if (isWorkspace) return 'catalog:';
      const range = catalog?.[name];
      if (!range) throw new Error(`Template catalog has no range for ${name}`);
      return range;
    };
    const replaceLocalPackages = (dependencies: Record<string, string> | undefined) => {
      if (!dependencies) return dependencies;
      return {
        ...dependencies,
        ...(dependencies.stitchkit?.startsWith('link:') && {
          stitchkit: localReference('stitchkit'),
        }),
        ...(dependencies['stitchkit-tui']?.startsWith('link:') && {
          'stitchkit-tui': localReference('stitchkit-tui'),
        }),
      };
    };
    const { catalog: _templateCatalog, ...withoutCatalog } = manifest;
    await writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          ...(isWorkspace ? manifest : withoutCatalog),
          name: identity.slug,
          ...(isWorkspace && catalog && { catalog }),
          ...(manifest.dependencies && {
            dependencies: replaceLocalPackages(manifest.dependencies),
          }),
          ...(manifest.devDependencies && {
            devDependencies: replaceLocalPackages(manifest.devDependencies),
          }),
        },
        undefined,
        2,
      )}\n`,
    );
    // A workspace template links StitchKit from its packages too.
    for (const file of isWorkspace ? await packageManifests(resolvedDestination) : []) {
      const member = MemberManifestSchema.parse(JSON.parse(await readFile(file, 'utf8')));
      await writeFile(
        file,
        `${JSON.stringify(
          {
            ...member,
            ...(member.dependencies && {
              dependencies: replaceLocalPackages(member.dependencies),
            }),
            ...(member.devDependencies && {
              devDependencies: replaceLocalPackages(member.devDependencies),
            }),
          },
          undefined,
          2,
        )}\n`,
      );
    }
    formatProject(resolvedDestination, options.formatter ?? defaultProjectFormatter());
  } catch (error) {
    if (!destinationExisted) {
      await rm(resolvedDestination, { recursive: true, force: true });
    } else {
      const entries = await readdir(resolvedDestination);
      await Promise.all(
        entries.map((entry) =>
          rm(join(resolvedDestination, entry), { recursive: true, force: true }),
        ),
      );
    }
    throw error;
  }
}
