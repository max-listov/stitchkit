import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createContractFactory } from 'stitchkit/contract';
import { readEnvFile } from 'stitchkit/env/file';
import { implement } from 'stitchkit/server';
import {
  assertSurfaceManifestSnapshot,
  assertToolSurface,
  buildSurfaceManifest,
  SurfaceManifestSchema,
  ToolSurfaceRatchetBaselineSchema,
} from 'stitchkit/testing';
import { z } from 'zod';
import { checkToolSurface } from '../../core/src/testing/tool-surface-gates';
import { repositoryContract } from '../examples/repository/packages/shared/src/contracts/repository';
import { boardContract } from '../examples/showcase/packages/shared/src/contracts/board';
import {
  APP_IDENTITY_PATH,
  PROJECT_DECLARATION_SCHEMA_VERSION,
  parseProjectDeclaration,
  productIdentifier,
  renderAppIdentityModule,
} from '../src/identity';
import type { Database, Example } from '../src/options';
import {
  IGNORED_DIRECTORIES,
  IGNORED_FILE_NAMES,
  IGNORED_FILE_SUFFIXES,
  isTemplateSourcePathIncluded,
  scaffoldProject,
} from '../src/scaffold';
import { systemContract } from '../template/packages/shared/src/contracts/system';

const created: string[] = [];

/** The overlays of a database and of an example, as the command line lays them. */
function layers(database: Database, example?: Example): string[] {
  return [
    ...(database === 'none' ? [] : [`databases/${database}`]),
    ...(example ? [`examples/${example}`] : []),
  ].map((layer) => join(import.meta.dir, '..', layer));
}

afterEach(async () => {
  await Promise.all(
    created.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

/**
 * The smallest declaration a template can carry. The scaffolder rewrites its
 * identity and refuses a template that has none — a project with no declaration
 * is not something a deployment can read.
 */
const MINIMAL_DECLARATION = {
  schemaVersion: PROJECT_DECLARATION_SCHEMA_VERSION,
  kind: 'application',
  identity: {
    slug: 'stitchkit-starter',
    name: 'StitchKit Starter',
    description: { en: 'A starter.' },
  },
  roles: [
    {
      name: 'api',
      workingDirectory: 'packages/backend',
      commands: {
        development: { executable: 'bun', args: ['--watch', 'src/index.ts'] },
        production: { executable: 'bun', args: ['dist/index.js'] },
      },
      drainFloorMs: 1000,
    },
  ],
  requires: [],
  release: {},
  env: { variables: [] },
};

describe('scaffoldProject', () => {
  test('ships one neutral domain-free packages-only application', async () => {
    const templateRoot = join(import.meta.dir, '..', 'template');
    const rootManifest = await readFile(join(templateRoot, 'package.json'), 'utf8');
    const backendManifest = await readFile(
      join(templateRoot, 'packages/backend/package.json'),
      'utf8',
    );
    const frontendManifest = await readFile(
      join(templateRoot, 'packages/frontend/package.json'),
      'utf8',
    );

    expect(JSON.parse(rootManifest)).toMatchObject({
      name: 'stitchkit-starter',
      workspaces: ['packages/*'],
      devDependencies: { stitchkit: 'catalog:' },
    });
    expect(backendManifest).toContain('"name": "@app/backend"');
    expect(frontendManifest).toContain('"name": "@app/frontend"');
    expect(`${rootManifest}${backendManifest}${frontendManifest}`).not.toContain(
      '__PROJECT_',
    );
    const sharedIndex = await readFile(
      join(templateRoot, 'packages/shared/src/index.ts'),
      'utf8',
    );
    expect(sharedIndex).not.toContain('repository');
  });

  test('a new project has nothing of an example in it', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    created.push(parent);
    const demo = /\b(?:board|admin|catalogue)\b/i;
    const mentions = async (name: string, overlays: string[] = []) => {
      const destination = join(parent, name);
      await scaffoldProject(join(import.meta.dir, '..', 'template'), destination, {
        overlays,
      });
      const files = await Array.fromAsync(
        new Bun.Glob('**/*').scan({ cwd: destination }),
      );
      const texts = await Promise.all(
        files.map(async (path) => `${path}\n${await readFile(join(destination, path))}`),
      );
      return files.filter((_, index) => demo.test(texts[index] ?? ''));
    };
    expect(await mentions('empty-app')).toEqual([]);
    // The search can find: the same words are all over the example.
    const shown = await mentions('shown-app', layers('sqlite', 'showcase'));
    expect(shown.length).toBeGreaterThan(10);
  });

  test('composes the repository example over the domain-free base', async () => {
    const templateRoot = join(import.meta.dir, '..', 'template');
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'app');
    created.push(parent);

    await scaffoldProject(templateRoot, destination, {
      overlays: layers('postgres', 'repository'),
    });

    expect(
      await readFile(join(destination, 'packages/shared/src/index.ts'), 'utf8'),
    ).toContain('./contracts/repository');
    expect(
      await readFile(join(destination, 'packages/db/schema.prisma'), 'utf8'),
    ).toContain('model RepositorySnapshot');
    // No `.env` ships — the example appends land in `.env.example`, the
    // single source `env:ensure` renders from.
    const environmentExample = await readFile(join(destination, '.env.example'), 'utf8');
    expect(environmentExample).toContain('GITHUB_REPOSITORY=max-listov/stitchkit');
    // The project reads `.env` by StitchKit's strict grammar, and `.env` is
    // rendered from this file: the appended lines must read too, not only the base.
    const exampleValues = readEnvFile(join(destination, '.env.example'), {
      required: true,
    }).values;
    expect(exampleValues.GITHUB_REPOSITORY).toBe('max-listov/stitchkit');
    // …and Bun must not load it first, expanding `$`, from the project root.
    expect(await readFile(join(destination, 'bunfig.toml'), 'utf8')).toMatch(
      /^env = false$/m,
    );
    // The example extends the environment through the one declaration of it,
    // and the declaration a deployment reads picks the extension up on its own.
    const variables = await readFile(
      join(destination, 'packages/config/src/variables.ts'),
      'utf8',
    );
    expect(variables).toContain('featureServerSchema');
    const features = await readFile(
      join(destination, 'packages/config/src/features.ts'),
      'utf8',
    );
    expect(features).toContain('GITHUB_REPOSITORY');
    expect(
      await readFile(join(destination, 'scripts/runtime-smoke.ts'), 'utf8'),
    ).toContain('runSurfaceProbes');
    expect(
      await readFile(join(destination, 'scripts/runtime-smoke.ts'), 'utf8'),
    ).toContain('assertLiveSurface');
  });

  test('materialises one validated application identity from the destination', async () => {
    const templateRoot = join(import.meta.dir, '..', 'template');
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'talk-control');
    created.push(parent);

    await scaffoldProject(templateRoot, destination, {
      displayName: 'Talk Control Console',
      overlays: layers('postgres'),
    });

    const declaration = parseProjectDeclaration(
      JSON.parse(await readFile(join(destination, 'project.json'), 'utf8')),
    );
    // Parsed with the framework schema, not just compared: the scaffolder must
    // write something the reader that never sees this tree will accept. → ADR 0104
    expect(declaration.schemaVersion).toBe(PROJECT_DECLARATION_SCHEMA_VERSION);
    // A deployment reads which values to keep out of its logs from here.
    expect(declaration.env.variables).toContainEqual({
      name: 'DATABASE_URL',
      shape: 'url',
      required: true,
      secret: true,
    });
    expect(declaration.identity).toEqual({
      slug: 'talk-control',
      name: 'Talk Control Console',
      description: {
        en: 'Talk Control Console is a production application built with StitchKit.',
        de: 'Talk Control Console — eine produktionsreife Anwendung auf StitchKit.',
      },
    });
    const scaffolderVersion = z
      .looseObject({ version: z.string().min(1) })
      .parse(
        JSON.parse(await readFile(resolve(import.meta.dir, '../package.json'), 'utf8')),
      ).version;
    expect(declaration.starter).toEqual({ version: scaffolderVersion });
    // Everything that is true of the CODE travels unchanged from the template.
    expect(declaration.roles.map((role) => role.name)).toEqual(['api', 'web']);
    expect(declaration.release.migrations?.engine).toBe('prisma');

    // The client-safe identity module is DERIVED from the declaration, so it is
    // stamped in the same pass — otherwise a generated project ships the neutral
    // template's name and fails its own generator check.
    const identityModule = await readFile(join(destination, APP_IDENTITY_PATH), 'utf8');
    expect(identityModule).toBe(renderAppIdentityModule(declaration.identity));
    expect(identityModule).toContain('talk-control');
    expect(
      JSON.parse(await readFile(join(destination, 'package.json'), 'utf8')).name,
    ).toBe('talk-control');
    expect(await readFile(join(destination, 'AGENTS.md'), 'utf8')).toContain(
      'Application agent guide',
    );
    expect(
      await readFile(join(destination, 'docs/ADDING_A_FEATURE.md'), 'utf8'),
    ).toContain('What is yours, and how to add to it');
  });

  test('ships application-local agent guidance without private or maintainer context', async () => {
    const templateRoot = join(import.meta.dir, '..', 'template');
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    created.push(parent);

    for (const [name, overlays] of [
      ['clean-app', []],
      ['sqlite-app', layers('sqlite')],
      ['example-app', layers('postgres', 'repository')],
    ] satisfies [string, string[]][]) {
      const destination = join(parent, name);
      await scaffoldProject(templateRoot, destination, { overlays });
      const guidance = `${await readFile(join(destination, 'AGENTS.md'), 'utf8')}\n${await readFile(join(destination, 'docs/ADDING_A_FEATURE.md'), 'utf8')}`;

      expect(guidance).toContain('packages/shared/src/schemas/guestbook.ts');
      expect(guidance).toContain('packages/backend/src/features.ts');
      // Absolute machine paths and the maintainer's publishing commands are
      // classes, so they can be named.
      expect(guidance).not.toMatch(/\/home\/|\/Users\/|[A-Za-z]:[\\/]/);
      expect(guidance).not.toContain('npm publish');
      expect(guidance).not.toContain('git tag');

      // Another project's vocabulary is checked STRUCTURALLY, not by listing
      // names. Writing the names of private projects into a public repository —
      // even inside a test that forbids them — is the leak the rule exists to
      // prevent, and a fixed list only ever catches the three somebody thought
      // of. Every word of the generated guidance must come from the template or
      // from this project's own identity; anything else arrived by accident.
      const sources = [
        join(templateRoot, 'AGENTS.md'),
        join(templateRoot, 'docs/ADDING_A_FEATURE.md'),
        ...overlays.flatMap((layer) => [
          join(layer, 'AGENTS.md.sections'),
          join(layer, 'docs/ADDING_A_FEATURE.md.sections'),
        ]),
      ].filter((path) => existsSync(path));
      const templateGuidance = (
        await Promise.all(sources.map((path) => readFile(path, 'utf8')))
      ).join('\n');
      const words = (text: string): string[] => text.match(/[A-Za-z][\w-]*/g) ?? [];
      const fromTemplate = new Set(words(templateGuidance));
      const identity = parseProjectDeclaration(
        JSON.parse(await readFile(join(destination, 'project.json'), 'utf8')),
      ).identity;
      const ownIdentity = new Set([
        ...words(identity.name),
        ...words(identity.slug),
        ...Object.values(identity.description).flatMap(words),
      ]);
      const foreign = [...new Set(words(guidance))].filter(
        (word) => !fromTemplate.has(word) && !ownIdentity.has(word),
      );
      expect(foreign).toEqual([]);
    }
  });

  test('rejects an invalid destination identity before creating files', async () => {
    const templateRoot = join(import.meta.dir, '..', 'template');
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'Talk Control');
    created.push(parent);

    await expect(scaffoldProject(templateRoot, destination)).rejects.toThrow(
      'Use lowercase letters, numbers and single hyphens',
    );
    await expect(readFile(join(destination, 'package.json'), 'utf8')).rejects.toThrow();
  });

  test('ships one server-first theme implementation', async () => {
    const templateRoot = join(import.meta.dir, '..', 'template');
    const webPackage = await readFile(
      join(templateRoot, 'packages/frontend/package.json'),
      'utf8',
    );
    const layout = await readFile(
      join(templateRoot, 'packages/frontend/src/app/[locale]/layout.tsx'),
      'utf8',
    );
    const transition = await readFile(
      join(templateRoot, 'packages/frontend/src/theme/transition.ts'),
      'utf8',
    );
    const globalStyles = await readFile(
      join(templateRoot, 'packages/frontend/src/app/globals.css'),
      'utf8',
    );

    // The dependency, not the release of it: this test is about there being ONE
    // theme implementation, and pinning the exact range here turned every
    // routine dependency refresh into a failing assertion about something the
    // test does not check.
    expect(webPackage).toMatch(/"@wrksz\/themes":\s*"\^\d+\.\d+\.\d+"/);
    expect(webPackage).not.toContain(['next', 'themes'].join('-'));
    expect(layout).toContain("from '@wrksz/themes/next'");
    expect(transition).toContain('document.startViewTransition(updateTheme)');
    expect(transition).toContain('prefers-reduced-motion: reduce');
    expect(globalStyles).toContain('html[data-theme-transition="crossfade"]');
    expect(globalStyles).toContain('html[data-theme-transition="radial"]');
    expect(globalStyles).toStartWith('@import "tailwindcss";');
    expect(globalStyles).not.toContain('source(none)');
    expect(globalStyles).not.toContain('@source');
    await expect(
      readFile(join(templateRoot, 'packages/frontend/src/providers/theme.tsx'), 'utf8'),
    ).rejects.toThrow();
  });

  test('probes SEO transport once before browser-specific metadata checks', async () => {
    const templateRoot = join(import.meta.dir, '..', 'template');
    const overlayRoot = join(import.meta.dir, '..', 'examples/repository');
    const neutralSmoke = await readFile(
      join(templateRoot, 'scripts/runtime-smoke.ts'),
      'utf8',
    );
    const repositorySmoke = await readFile(
      join(overlayRoot, 'scripts/runtime-smoke.ts'),
      'utf8',
    );
    const webProbe = await readFile(
      join(templateRoot, 'scripts/web-surface-smoke.ts'),
      'utf8',
    );
    const browserMetadata = await readFile(
      join(templateRoot, 'e2e/starter.spec.ts'),
      'utf8',
    );

    expect(neutralSmoke).toContain('assertPublicWebSurface');
    expect(repositorySmoke).toContain('assertPublicWebSurface');
    expect(webProbe).toContain('image/png');
    expect(webProbe).toContain("'/sitemap.xml'");
    expect(browserMetadata).toContain("'/api/og/en/home'");
    expect(browserMetadata).not.toContain('request.get(');
  });

  test('starts its declared roles itself, without a supervisor of its own', async () => {
    const templateRoot = join(import.meta.dir, '..', 'template');
    const rootManifest = JSON.parse(
      await readFile(join(templateRoot, 'package.json'), 'utf8'),
    );
    expect(rootManifest.scripts).toMatchObject({
      dev: 'bun scripts/run.ts development',
      start: 'bun scripts/run.ts production',
      lint: 'biome check .',
    });
    expect(JSON.stringify(rootManifest.scripts)).not.toMatch(/pm2|devkit-/i);
    await expect(
      readFile(join(templateRoot, 'ecosystem.config.cjs'), 'utf8'),
    ).rejects.toThrow();
    await expect(
      readFile(join(templateRoot, 'ecosystem.dev.config.cjs'), 'utf8'),
    ).rejects.toThrow();

    const backendIndex = await readFile(
      join(templateRoot, 'packages/backend/src/index.ts'),
      'utf8',
    );
    expect(backendIndex).toContain('hostname: env.BIND_HOST');
    expect(backendIndex).toContain('env.PORT ?? env.API_PORT');
  });

  test('every executable template TypeScript file is covered by its package tsconfig', async () => {
    // The compile gate is only as wide as the tsconfig `include` globs — a
    // config file outside them (the way `next.config.ts` once was) ships type
    // errors green. This walks the REAL template and proves total coverage.
    const templateRoot = join(import.meta.dir, '..', 'template');
    const globToRegex = (glob: string): RegExp => {
      // A bare directory include (`"src"`) covers everything under it.
      if (!glob.includes('*')) {
        return new RegExp(`^${glob.replaceAll('.', '\\.')}(/.*)?$`);
      }
      return new RegExp(
        `^${glob
          .replaceAll('.', '\\.')
          .replaceAll('**/', ' ')
          .replaceAll('*', '[^/]*')
          .replaceAll(' ', '(?:.*/)?')}$`,
      );
    };
    const readIncludes = async (dir: string): Promise<RegExp[]> => {
      const parsed = z
        .object({ include: z.array(z.string()) })
        .parse(JSON.parse(await readFile(join(dir, 'tsconfig.json'), 'utf8')));
      return parsed.include.flatMap((pattern) => {
        const patterns = [globToRegex(pattern)];
        // `src/**/*.ts` in tsconfig also matches `.tsx` only when listed —
        // keep the translation literal, no generosity.
        return patterns;
      });
    };
    const skip = new Set(['node_modules', 'dist', '.next', 'generated', 'migrations']);
    const listFiles = async (dir: string, relative: string): Promise<string[]> => {
      const entries = await readdir(join(dir, relative), { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const entryPath = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (skip.has(entry.name) || entry.name === 'packages') continue;
          files.push(...(await listFiles(dir, entryPath)));
        } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
          files.push(entryPath);
        }
      }
      return files;
    };
    const roots = [
      templateRoot,
      ...(await readdir(join(templateRoot, 'packages'))).map((name) =>
        join(templateRoot, 'packages', name),
      ),
    ];
    const uncovered: string[] = [];
    for (const root of roots) {
      const includes = await readIncludes(root);
      for (const file of await listFiles(root, '')) {
        if (!includes.some((pattern) => pattern.test(file))) {
          uncovered.push(`${root.slice(templateRoot.length + 1) || '.'}/${file}`);
        }
      }
    }
    expect(uncovered).toEqual([]);
  });

  test('uses an external PostgreSQL connection without shipping database containers', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const project = join(parent, 'app');
    created.push(parent);
    await scaffoldProject(join(import.meta.dir, '..', 'template'), project, {
      overlays: layers('postgres'),
    });
    const read = (path: string) => readFile(join(project, path), 'utf8');
    const { scripts } = JSON.parse(await read('package.json'));

    expect(scripts['db:setup']).toBe('bun run db:generate && bun run db:deploy');
    expect(scripts.generate).toBe('bun run db:generate');
    expect(scripts.check).not.toContain('env:ensure');
    expect(scripts.build).not.toContain('env:ensure');
    expect(await read('scripts/release-steps.ts')).toContain(
      "prisma: ['bun', 'run', 'db:deploy']",
    );
    const environment = await read('.env.example');
    expect(environment).toContain('DATABASE_URL=postgresql://');
    expect(`${JSON.stringify(scripts)}${environment}`).not.toContain('docker');
    expect(existsSync(join(project, 'compose.yaml'))).toBe(false);
    expect(await read('packages/db/package.json')).toContain(
      '"db:generate": "bunx prisma generate"',
    );
    expect(await read('.gitignore')).toContain('packages/db/src/generated/');
  });

  test('a project without PostgreSQL has nothing of it, and one with it has nothing of SQLite', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    created.push(parent);
    const find = async (database: Database, words: RegExp) => {
      const project = join(parent, `with-${database}`);
      if (!existsSync(project))
        await scaffoldProject(join(import.meta.dir, '..', 'template'), project, {
          overlays: layers(database),
        });
      const files = await Array.fromAsync(new Bun.Glob('packages/**/*').scan(project));
      const texts = await Promise.all(
        [...files, 'package.json', 'project.json', '.env.example', 'bun.lock'].map(
          async (path) => `${path}\n${await readFile(join(project, path), 'utf8')}`,
        ),
      );
      return texts.filter((text) => words.test(text)).length;
    };
    const server = /prisma|DATABASE_URL|"pg"/i;
    const file = /bun:sqlite|DATABASE_PATH/;
    expect(await find('none', server)).toBe(0);
    expect(await find('none', file)).toBe(0);
    expect(await find('sqlite', server)).toBe(0);
    expect(await find('postgres', file)).toBe(0);
    // The searches can find.
    expect(await find('postgres', server)).toBeGreaterThan(5);
    expect(await find('sqlite', file)).toBeGreaterThan(2);
  });

  test('copies the neutral template and materialises dotfiles', async () => {
    const template = await mkdtemp(join(tmpdir(), 'stitchkit-template-'));
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'app');
    created.push(template, parent);
    await writeFile(join(template, 'package.json'), '{"name":"stitchkit-starter"}\n');
    await writeFile(
      join(template, 'project.json'),
      `${JSON.stringify(MINIMAL_DECLARATION, undefined, 2)}\n`,
    );
    await writeFile(join(template, 'bun.lock'), '{"name":"stitchkit-starter"}\n');
    await writeFile(
      join(template, '_env.example'),
      'DATABASE_URL=postgresql://db/stitchkit_starter\n',
    );
    await writeFile(join(template, '_gitignore'), 'node_modules\n');

    await scaffoldProject(template, destination);

    const manifest = await readFile(join(destination, 'package.json'), 'utf8');
    expect(manifest).toContain('"name": "app"');
    expect(await readFile(join(destination, 'bun.lock'), 'utf8')).toContain(
      '"name":"stitchkit-starter"',
    );
    expect(await readFile(join(destination, '.gitignore'), 'utf8')).toBe(
      'node_modules\n',
    );
  });

  test('refuses a template whose declaration is older than the version the framework writes', async () => {
    const template = await mkdtemp(join(tmpdir(), 'stitchkit-template-'));
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    created.push(template, parent);
    await writeFile(join(template, 'package.json'), '{"name":"stitchkit-starter"}\n');
    await writeFile(
      join(template, 'project.json'),
      `${JSON.stringify({ ...MINIMAL_DECLARATION, schemaVersion: 1 }, undefined, 2)}\n`,
    );
    await writeFile(join(template, 'bun.lock'), '{"name":"stitchkit-starter"}\n');
    await writeFile(join(template, '_gitignore'), 'node_modules\n');

    // Version 1 says nothing about secrecy: a new project must not start there.
    await expect(scaffoldProject(template, join(parent, 'app'))).rejects.toThrow(
      /schema version 1 is not supported/,
    );
  });

  test('creates a project-specific local environment from the neutral example', async () => {
    const templateRoot = join(import.meta.dir, '..', 'template');
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'talk-control');
    created.push(parent);

    await scaffoldProject(templateRoot, destination, { overlays: layers('postgres') });
    // The scaffolder ships NO `.env` at all: `env:ensure` writes it from `.env.example`,
    // where the scaffolder has named the database after the project.
    //
    // Nothing is installed here, and that is the second thing this checks:
    // `--no-install` is a supported way to scaffold, so the script that
    // renders `.env` may not reach for anything a `bun install` would have
    // brought. It stopped being able to the moment it imported the parsed
    // declaration instead of the identity module.
    expect(await Bun.file(join(destination, '.env')).exists()).toBe(false);
    const child = Bun.spawn(['bun', 'run', 'env:ensure'], {
      cwd: destination,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await child.exited).toBe(0);
    expect(await readFile(join(destination, '.env'), 'utf8')).toContain('/talk_control');
  });

  test('excludes local build and dependency artifacts from the generated project', async () => {
    const template = await mkdtemp(join(tmpdir(), 'stitchkit-template-'));
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'app');
    created.push(template, parent);
    await writeFile(join(template, 'package.json'), '{"name":"stitchkit-starter"}\n');
    await writeFile(
      join(template, 'project.json'),
      `${JSON.stringify(MINIMAL_DECLARATION, undefined, 2)}\n`,
    );
    await writeFile(join(template, 'bun.lock'), '{"name":"stitchkit-starter"}\n');
    await writeFile(
      join(template, '_env.example'),
      'DATABASE_URL=postgresql://db/stitchkit_starter\n',
    );
    await mkdir(join(template, 'node_modules/react'), { recursive: true });
    await writeFile(
      join(template, 'node_modules/react/index.js'),
      'globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__',
    );
    await mkdir(join(template, 'packages/frontend/.next'), { recursive: true });
    await writeFile(join(template, 'packages/frontend/.next/build.js'), 'generated');
    await mkdir(join(template, 'packages/db/src/generated'), { recursive: true });
    await writeFile(join(template, 'packages/db/src/generated/client.ts'), 'generated');

    await scaffoldProject(template, destination);

    await expect(
      readFile(join(destination, 'node_modules/react/index.js'), 'utf8'),
    ).rejects.toThrow();
    await expect(
      readFile(join(destination, 'packages/frontend/.next/build.js'), 'utf8'),
    ).rejects.toThrow();
    await expect(
      readFile(join(destination, 'packages/db/src/generated/client.ts'), 'utf8'),
    ).rejects.toThrow();
  });

  test('excludes runtime artifacts from scaffold and package inputs', () => {
    expect(isTemplateSourcePathIncluded('test-results/.last-run.json')).toBeFalse();
    expect(
      isTemplateSourcePathIncluded('packages/frontend/.next/routes.json'),
    ).toBeFalse();
    expect(isTemplateSourcePathIncluded('.stitchkit/agent.sqlite')).toBeFalse();
    // A local database reached the published 0.6.23 package and every
    // project generated from it.
    expect(isTemplateSourcePathIncluded('.data/app.sqlite')).toBeFalse();
    expect(isTemplateSourcePathIncluded('.devkit/gates.json')).toBeFalse();
    // The rules of the lint profile are source: a project without them does not lint.
    expect(
      isTemplateSourcePathIncluded('.devkit/plugins/restricted-imports.json'),
    ).toBeTrue();
    expect(isTemplateSourcePathIncluded('packages/frontend/next-env.d.ts')).toBeFalse();
    expect(isTemplateSourcePathIncluded('packages/backend/dist/index.js')).toBeFalse();
    expect(
      isTemplateSourcePathIncluded('packages/db/src/generated/client.ts'),
    ).toBeFalse();
    // A build stamp reached the template once, from a `bun run build` in its own
    // dev workspace, and nothing stopped it: every generated project would have
    // carried a stamp of source it was never built from.
    expect(isTemplateSourcePathIncluded('.build-stamp.json')).toBeFalse();
  });

  test('what the copy excludes, the published package excludes too', async () => {
    // Two consumers, one rule. `bun pm pack` never calls the filter above — it
    // reads `files` — so excluding a name from the copy and forgetting the
    // manifest publishes it anyway. That is not hypothetical: the build stamp
    // was excluded here, and the packed template carried it on the next run.
    const manifest: unknown = JSON.parse(
      await readFile(resolve(import.meta.dir, '../package.json'), 'utf8'),
    );
    const files =
      typeof manifest === 'object' && manifest !== null
        ? Reflect.get(manifest, 'files')
        : [];
    const negations = new Set(Array.isArray(files) ? files : []);

    const missing: string[] = [];
    for (const tree of ['template', 'templates', 'examples', 'databases']) {
      for (const directory of IGNORED_DIRECTORIES) {
        const pattern = `!${tree}/**/${directory}/**`;
        if (!negations.has(pattern)) missing.push(pattern);
      }
      for (const name of IGNORED_FILE_NAMES) {
        const pattern = `!${tree}/**/${name}`;
        if (!negations.has(pattern)) missing.push(pattern);
      }
      for (const suffix of IGNORED_FILE_SUFFIXES) {
        const pattern = `!${tree}/**/*${suffix}`;
        if (!negations.has(pattern)) missing.push(pattern);
      }
    }
    expect(missing).toEqual([]);
  });

  test('materialises the Agent template with the canonical range and no app identity module', async () => {
    const templateRoot = join(import.meta.dir, '..', 'templates/agent');
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'terminal-agent');
    created.push(parent);

    await scaffoldProject(templateRoot, destination, {
      identityModule: false,
      lockfile: false,
      stitchkitCatalogTarget: '^0.68.6',
    });

    const manifest = JSON.parse(
      await readFile(join(destination, 'package.json'), 'utf8'),
    );
    const template = JSON.parse(
      await readFile(join(templateRoot, 'package.json'), 'utf8'),
    );
    // No workspace, so no catalog: Bun reads one only in a workspace root.
    expect(manifest).toMatchObject({
      name: 'terminal-agent',
      dependencies: {
        stitchkit: '^0.68.6',
        'stitchkit-tui': template.catalog['stitchkit-tui'],
      },
    });
    expect(manifest.catalog).toBeUndefined();
    expect(await Bun.file(join(destination, 'bun.lock')).exists()).toBeFalse();
    expect(await Bun.file(join(destination, APP_IDENTITY_PATH)).exists()).toBeFalse();
    const runtimeSource = await readFile(join(destination, 'src/runtime.ts'), 'utf8');
    expect(runtimeSource).toContain('createHeadlessAgentHarness');
    expect(runtimeSource).toContain('access: { gate: context.toolFenceLifecycle }');
    expect(runtimeSource).not.toContain('lifecycle: context.toolFenceLifecycle');
    const agentDeclaration = parseProjectDeclaration(
      JSON.parse(await readFile(join(destination, 'project.json'), 'utf8')),
    );
    const scaffolderVersion = z
      .looseObject({ version: z.string().min(1) })
      .parse(
        JSON.parse(await readFile(resolve(import.meta.dir, '../package.json'), 'utf8')),
      ).version;
    expect(agentDeclaration.starter).toEqual({ version: scaffolderVersion });
    expect(await readFile(join(destination, 'stitchkit.agent.ts'), 'utf8')).toContain(
      'defineAgentTui',
    );
    expect(await readFile(join(destination, '.env.example'), 'utf8')).not.toContain(
      'OPENROUTER_CONTEXT_WINDOW',
    );
    expect(await readFile(join(destination, '.gitignore'), 'utf8')).toContain(
      '.stitchkit/',
    );
  });

  test('materialises the Telegram bot template with the canonical range and its own ignore rules', async () => {
    const templateRoot = join(import.meta.dir, '..', 'templates/telegram-bot');
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'support-bot');
    created.push(parent);

    await scaffoldProject(templateRoot, destination, {
      identityModule: false,
      lockfile: false,
      stitchkitCatalogTarget: '^0.96.0',
    });

    const manifest = JSON.parse(
      await readFile(join(destination, 'package.json'), 'utf8'),
    );
    expect(manifest).toMatchObject({
      name: 'support-bot',
      dependencies: { stitchkit: '^0.96.0', grammy: expect.any(String) },
    });
    expect(manifest.catalog).toBeUndefined();
    const declaration = parseProjectDeclaration(
      JSON.parse(await readFile(join(destination, 'project.json'), 'utf8')),
    );
    const scaffolderVersion = z
      .looseObject({ version: z.string().min(1) })
      .parse(
        JSON.parse(await readFile(resolve(import.meta.dir, '../package.json'), 'utf8')),
      ).version;
    expect(declaration.identity.slug).toBe('support-bot');
    expect(declaration.starter).toEqual({ version: scaffolderVersion });
    expect(declaration.roles.map((role) => role.name)).toEqual(['bot']);
    expect(await Bun.file(join(destination, 'bun.lock')).exists()).toBeFalse();
    expect(await Bun.file(join(destination, APP_IDENTITY_PATH)).exists()).toBeFalse();
    expect(await readFile(join(destination, 'src/application.ts'), 'utf8')).toContain(
      'grammyBotResources',
    );
    expect(await readFile(join(destination, '.env.example'), 'utf8')).toContain(
      'BOT_TOKEN=',
    );
    expect(await readFile(join(destination, '.gitignore'), 'utf8')).toContain('.data/');
  });

  test('materialises the local-service template: a workspace whose packages take the catalog range', async () => {
    const templateRoot = join(import.meta.dir, '..', 'templates/local-service');
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'home-lights');
    created.push(parent);

    await scaffoldProject(templateRoot, destination, {
      identityModule: false,
      lockfile: false,
      stitchkitCatalogTarget: '^0.150.0',
    });

    const manifest = async (path: string) =>
      JSON.parse(await readFile(join(destination, path, 'package.json'), 'utf8'));
    expect(await manifest('.')).toMatchObject({
      name: 'home-lights',
      catalog: { stitchkit: '^0.150.0' },
      devDependencies: { stitchkit: 'catalog:' },
    });
    expect((await manifest('packages/shared')).dependencies.stitchkit).toBe('catalog:');
    const core = await manifest('packages/core');
    expect(core.name).toBe('@home-lights/core');
    expect(core.dependencies).toMatchObject({
      '@home-lights/shared': 'workspace:*',
      stitchkit: 'catalog:',
    });
    const declaration = parseProjectDeclaration(
      JSON.parse(await readFile(join(destination, 'project.json'), 'utf8')),
    );
    expect(declaration.identity.slug).toBe('home-lights');
    expect(declaration.roles.map((role) => role.name)).toEqual(['service']);
    expect(
      await readFile(join(destination, 'packages/core/src/serve.ts'), 'utf8'),
    ).toContain("from '@home-lights/shared'");
    const client = await readFile(
      join(destination, 'packages/shared/src/client.ts'),
      'utf8',
    );
    expect(client).toContain('export function createHomeLightsClient(');
    expect(client).toContain('export interface HomeLightsClientOptions');
    expect(
      await readFile(join(destination, 'packages/shared/scripts/package-sdk.ts'), 'utf8'),
    ).toContain("name: '@home-lights/sdk'");
    expect(
      await readFile(join(destination, 'packages/shared/README.md'), 'utf8'),
    ).toContain("import { createHomeLightsClient } from '@home-lights/sdk';");
    expect(await readFile(join(destination, 'macos/App/Owner.swift'), 'utf8')).toContain(
      'followWatch',
    );
    // A macro of SwiftUI has no plugin on a Mac with the Command Line Tools alone.
    for (const name of ['Owner', 'OwnerApp', 'OwnerPanel'])
      expect(
        (await readFile(join(destination, `macos/App/${name}.swift`), 'utf8')).replace(
          /^\s*\/\/.*$/gm,
          '',
        ),
      ).not.toMatch(/@(?:State|Entry)\b|#Preview\b/);
    const files = (await readdir(destination, { recursive: true })).join('\n');
    expect(files).not.toMatch(/next|prisma|postgres|react/i);
  });

  test.each([
    ['StitchHome', 'StitchHome'],
    ['my home  lights', 'MyHomeLights'],
    ['3D Home (beta)', 'App3DHomeBeta'],
    ['\u7535\u8bdd', 'HomeLights'],
    ['Caf\u00e9', 'HomeLights'],
    ['42', 'HomeLights'],
  ])('calls the client of %s create%sClient', (name, expected) => {
    expect(productIdentifier({ slug: 'home-lights', name })).toBe(expected);
  });

  test('rejects a non-empty destination', async () => {
    const template = await mkdtemp(join(tmpdir(), 'stitchkit-template-'));
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'occupied');
    await mkdir(destination);
    created.push(template, parent);
    await writeFile(join(destination, 'existing.txt'), 'occupied');

    await expect(scaffoldProject(template, destination)).rejects.toThrow(
      'Destination is not empty',
    );
  });

  test('cleans a newly created destination when materialisation fails', async () => {
    const template = await mkdtemp(join(tmpdir(), 'stitchkit-template-'));
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const destination = join(parent, 'app');
    created.push(template, parent);
    await writeFile(join(template, 'target.txt'), 'target');
    await symlink(join(template, 'target.txt'), join(template, 'broken.txt'));

    await expect(scaffoldProject(template, destination)).rejects.toThrow(
      'Template entries must be files or directories',
    );
    await expect(readFile(join(destination, 'broken.txt'), 'utf8')).rejects.toThrow();
  });

  test('rejects a symbolic-link destination', async () => {
    const template = await mkdtemp(join(tmpdir(), 'stitchkit-template-'));
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-target-'));
    const realDestination = join(parent, 'real');
    const destination = join(parent, 'linked');
    created.push(template, parent);
    await symlink(realDestination, destination);

    await expect(scaffoldProject(template, destination)).rejects.toThrow(
      'Destination cannot be a symbolic link',
    );
  });

  test('ships no copied surface-manifest or surface-conformance files and imports stitchkit/testing', async () => {
    const templateRoot = join(import.meta.dir, '..', 'template');
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-surface-'));
    created.push(parent);
    const scaffolderVersion = z
      .looseObject({ version: z.string().min(1) })
      .parse(
        JSON.parse(await readFile(resolve(import.meta.dir, '../package.json'), 'utf8')),
      ).version;

    for (const [name, overlays] of [
      ['clean-surface', []],
      ['showcase-surface', layers('sqlite', 'showcase')],
      ['repository-surface', layers('postgres', 'repository')],
    ] satisfies [string, string[]][]) {
      const destination = join(parent, name);
      await scaffoldProject(templateRoot, destination, { overlays });

      expect(
        await Bun.file(
          join(destination, 'packages/backend/src/surface-manifest.ts'),
        ).exists(),
      ).toBe(false);
      expect(
        await Bun.file(
          join(destination, 'packages/backend/src/surface-manifest.test.ts'),
        ).exists(),
      ).toBe(false);
      expect(
        await Bun.file(join(destination, 'scripts/surface-conformance.ts')).exists(),
      ).toBe(false);

      const snapshotScript = await readFile(
        join(destination, 'scripts/surface-snapshot.ts'),
        'utf8',
      );
      expect(snapshotScript).toContain("from 'stitchkit/testing'");
      expect(snapshotScript).toContain('buildSurfaceManifest');
      expect(snapshotScript).toContain('assertSurfaceManifestSnapshot');
      expect(snapshotScript).toContain('assertSurfaceDiscovery');

      const snapshot = SurfaceManifestSchema.parse(
        JSON.parse(
          await readFile(
            join(destination, 'packages/backend/src/surface.snapshot.json'),
            'utf8',
          ),
        ),
      );
      expect(snapshot.operations.map(({ service }) => service)).toContain('system');

      // Mutating a declared operation must turn surface snapshot verification red.
      const { defineContract } = createContractFactory<'public'>();
      const changed = implement(
        defineContract(
          { prefix: 'system', scope: 'public' },
          {
            status: {
              method: 'GET',
              path: '/status-mutated',
              desc: 'Changed operation path',
              output: z.object({ status: z.literal('ok') }),
            },
          },
        ),
        { status: () => ({ status: 'ok' as const }) },
      );
      const mutatedManifest = buildSurfaceManifest({
        groups: [{ pathPrefix: '/api', services: [changed] }],
        toolSurfaces: {
          MCP: { services: [changed] },
          AGENT: { services: [changed] },
          CLI: { services: [changed] },
        },
      });
      expect(() => assertSurfaceManifestSnapshot(mutatedManifest, snapshot)).toThrow(
        /diverged from its committed snapshot/,
      );

      const declaration = parseProjectDeclaration(
        JSON.parse(await readFile(join(destination, 'project.json'), 'utf8')),
      );
      expect(declaration.starter).toEqual({ version: scaffolderVersion });

      const backendIndex = await readFile(
        join(destination, 'packages/backend/src/index.ts'),
        'utf8',
      );
      expect(backendIndex).toContain('access:');
      const backendCli = await readFile(
        join(destination, 'packages/backend/src/cli.ts'),
        'utf8',
      );
      expect(backendCli).toContain('access:');
      const backendTools = await readFile(
        join(destination, 'packages/backend/src/tools.ts'),
        'utf8',
      );
      expect(backendTools).toContain('tool.expose');

      const toolSurfaceModule = await readFile(
        join(destination, 'packages/backend/src/tool-surface.ts'),
        'utf8',
      );
      expect(toolSurfaceModule).toContain("from 'stitchkit/testing'");
      expect(toolSurfaceModule).toContain('tool-surface.baseline.json');

      const toolSurfaceTest = await readFile(
        join(destination, 'packages/backend/src/tool-surface.test.ts'),
        'utf8',
      );
      expect(toolSurfaceTest).toContain('assertToolSurface');

      const toolSurfaceScript = await readFile(
        join(destination, 'scripts/tool-surface-baseline.ts'),
        'utf8',
      );
      expect(toolSurfaceScript).toContain('computeToolSurfaceRatchet');
      expect(toolSurfaceScript).toContain('writeToolSurfaceBaseline');

      const baseline = ToolSurfaceRatchetBaselineSchema.parse(
        JSON.parse(
          await readFile(
            join(destination, 'packages/backend/src/tool-surface.baseline.json'),
            'utf8',
          ),
        ),
      );
      // Only the repository example offers operations to agents.
      if (name === 'repository-surface') {
        expect(baseline.agentSchemaBytes).toBeGreaterThan(0);
      } else {
        expect(baseline.agentSchemaBytes).toBe(0);
      }
      // Negative control: drifting the baseline must turn `assertToolSurface` red.
      await expect(
        assertToolSurface({
          services: [changed],
          schemaRatchet: {
            baseline: { ...baseline, agentSchemaBytes: baseline.agentSchemaBytes + 1 },
            updateCommand: 'bun run surface:ratchet',
          },
        }),
      ).rejects.toThrow(/schemaRatchet/);
    }
  });

  test('starter template and repository example contracts declare explicit effect on mutating operations', async () => {
    expect(boardContract.endpoints.post.effect).toBe('write');
    expect(repositoryContract.endpoints.refresh.effect).toBe('write');

    const emptyBoard = { items: [], total: 0 };
    const sampleRepo = {
      fullName: 'example/repo',
      description: null,
      htmlUrl: 'https://github.com/example/repo',
      language: null,
      visibility: 'PUBLIC' as const,
      stars: 0,
      forks: 0,
      openIssues: 0,
      commitCount: 0,
      latestCommit: null,
      cache: {
        state: 'fresh' as const,
        fetchedAt: '2026-12-05T00:00:00Z',
        expiresAt: '2026-12-05T01:00:00Z',
      },
    };
    const boardService = implement(boardContract, {
      list: () => emptyBoard,
      post: () => emptyBoard,
    });
    const systemService = implement(systemContract, {
      status: () => ({ status: 'ok' as const }),
    });
    const repositoryService = implement(repositoryContract, {
      read: () => sampleRepo,
      refresh: () => sampleRepo,
    });

    const report = await checkToolSurface({
      services: [boardService, systemService, repositoryService],
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: true,
    });
    expect(report.ok).toBe(true);
    expect(report.checks.operationEffects.status).toBe('pass');

    const addingFeatureDoc = await readFile(
      join(import.meta.dir, '..', 'template/docs/ADDING_A_FEATURE.md'),
      'utf8',
    );
    expect(addingFeatureDoc).toContain("effect: 'write'");

    // No example replaces the file, so one reading covers them all.
    const toolSurface = await readFile(
      join(import.meta.dir, '..', 'template/packages/backend/src/tool-surface.ts'),
      'utf8',
    );
    expect(toolSurface).toContain('operationEffects: true');

    // Negative control: omitting effect on a POST operation turns operationEffects red.
    const { defineContract } = createContractFactory<'public'>();
    const unlabeledPostService = implement(
      defineContract(
        { prefix: 'board', scope: 'public' },
        {
          post: {
            method: 'POST',
            path: '/',
            desc: 'Unlabeled POST',
            output: z.object({ ok: z.boolean() }),
            expose: ['HTTP'],
          },
        },
      ),
      { post: () => ({ ok: true }) },
    );
    const failed = await checkToolSurface({
      services: [unlabeledPostService],
      noRefs: false,
      outputJsonSchema: false,
      operationEffects: true,
    });
    expect(failed.ok).toBe(false);
    expect(failed.checks.operationEffects.status).toBe('fail');
    expect(failed.checks.operationEffects.findings.map((item) => item.subject)).toEqual([
      'board.post',
    ]);
  });

  test('ships a single version field in the root package.json across every template', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'stitchkit-single-version-'));
    created.push(parent);
    const templateRoot = join(import.meta.dir, '..', 'template');
    const agentRoot = join(import.meta.dir, '..', 'templates/agent');
    const telegramRoot = join(import.meta.dir, '..', 'templates/telegram-bot');
    const localServiceRoot = join(import.meta.dir, '..', 'templates/local-service');

    const cases: Array<{
      name: string;
      source: string;
      options: Parameters<typeof scaffoldProject>[2];
      subpackages: string[];
    }> = [
      {
        name: 'clean-single-version',
        source: templateRoot,
        options: {},
        subpackages: ['backend', 'config', 'frontend', 'shared'],
      },
      {
        name: 'repo-single-version',
        source: templateRoot,
        options: { overlays: layers('postgres', 'repository') },
        subpackages: ['backend', 'config', 'db', 'frontend', 'shared'],
      },
      {
        name: 'agent-single-version',
        source: agentRoot,
        options: {
          identityModule: false,
          lockfile: false,
          stitchkitCatalogTarget: '^0.128.0',
        },
        subpackages: [],
      },
      {
        name: 'telegram-single-version',
        source: telegramRoot,
        options: {
          identityModule: false,
          lockfile: false,
          stitchkitCatalogTarget: '^0.128.0',
        },
        subpackages: [],
      },
      {
        name: 'local-service-single-version',
        source: localServiceRoot,
        options: {
          identityModule: false,
          lockfile: false,
          stitchkitCatalogTarget: '^0.150.0',
        },
        subpackages: ['core', 'shared'],
      },
    ];

    for (const entry of cases) {
      const destination = join(parent, entry.name);
      await scaffoldProject(entry.source, destination, entry.options);

      const rootManifest = JSON.parse(
        await readFile(join(destination, 'package.json'), 'utf8'),
      );
      expect(typeof rootManifest.version).toBe('string');
      expect(rootManifest.version.length).toBeGreaterThan(0);

      const declarationRaw = JSON.parse(
        await readFile(join(destination, 'project.json'), 'utf8'),
      );
      expect('version' in declarationRaw.identity).toBe(false);
      parseProjectDeclaration(declarationRaw);

      for (const pkg of entry.subpackages) {
        const subManifest = JSON.parse(
          await readFile(join(destination, 'packages', pkg, 'package.json'), 'utf8'),
        );
        expect(subManifest.private).toBe(true);
        expect('version' in subManifest).toBe(false);
      }

      if (entry.subpackages.length > 0 && entry.options?.identityModule !== false) {
        const appIdentitySource = await readFile(
          join(destination, APP_IDENTITY_PATH),
          'utf8',
        );
        expect(appIdentitySource).not.toContain('"version"');
        const cliSource = await readFile(
          join(destination, 'packages/backend/src/cli.ts'),
          'utf8',
        );
        const indexSource = await readFile(
          join(destination, 'packages/backend/src/index.ts'),
          'utf8',
        );
        expect(cliSource).toContain('appVersion');
        expect(cliSource).not.toContain('identity.version');
        expect(indexSource).toContain('appVersion');
        expect(indexSource).not.toContain('identity.version');
      }
    }
  });
});
