import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Database, type Part, PartSchema } from '../src/options';
import { addParts } from '../src/parts';
import { scaffoldProject, stitchkitRange } from '../src/scaffold';

const root = resolve(import.meta.dir, '..');
const parent = await mkdtemp(join(tmpdir(), 'create-stitchkit-parts-'));
afterAll(() => rm(parent, { recursive: true, force: true }));

let made = 0;
async function newProject(database: Database): Promise<string> {
  made += 1;
  const project = join(parent, `corner-shop-${made}`);
  await scaffoldProject(join(root, 'template'), project, {
    overlays: database === 'none' ? [] : [join(root, 'databases', database)],
  });
  return project;
}

async function filesOf(project: string): Promise<Map<string, string>> {
  const entries = await readdir(project, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  return new Map(
    await Promise.all(
      files.map(async (entry): Promise<[string, string]> => {
        const path = join(entry.parentPath, entry.name);
        return [path.slice(project.length + 1), await readFile(path, 'utf8')];
      }),
    ),
  );
}

const now = new Date('2026-01-02T03:04:05Z');

describe('a ready part', () => {
  test('brings what it is built on, under the names of the project', async () => {
    const project = await newProject('sqlite');
    expect(await addParts(project, ['inquiries'], { now })).toEqual([
      'owner',
      'inquiries',
    ]);
    const files = await filesOf(project);
    for (const [path, content] of files) {
      if (/\.(ts|tsx|json)$/.test(path)) expect(content).not.toContain('@app/');
      expect(path).not.toMatch(/\.(diff|merge|append|sections)$/);
    }
    expect(files.get('packages/backend/src/lib/part-migrations.ts')).toContain(
      'inquiries: inquiryMigrations',
    );
    const variables = JSON.parse(files.get('project.json') ?? '').env.variables.map(
      ({ name }: { name: string }) => name,
    );
    expect(variables).toEqual(variables.toSorted());
    expect(variables).toContain('NOTIFY_URL');
    expect(files.has('docs/OWNER.md')).toBe(true);
  });

  test('comes to a project that has the one it is built on', async () => {
    const project = await newProject('postgres');
    await addParts(project, ['owner']);
    expect(await addParts(project, ['inquiries'], { now })).toEqual(['inquiries']);
    const files = await filesOf(project);
    expect(
      files.has('packages/db/migrations/20260102030405_inquiries/migration.sql'),
    ).toBe(true);
    expect(files.get('packages/db/schema.prisma')).toContain('\n\n/// Whether the owner');
    expect(files.has('packages/backend/src/lib/part-migrations.ts')).toBe(false);
  });

  test('keeps what the author changed around it', async () => {
    const project = await newProject('none');
    const features = join(project, 'packages/backend/src/features.ts');
    const own = (await readFile(features, 'utf8')).replace(
      '  return features;',
      '  // A feature of the author.\n  return features;',
    );
    await writeFile(features, own);
    await addParts(project, ['owner']);
    const changed = await readFile(features, 'utf8');
    expect(changed).toContain('// A feature of the author.');
    expect(changed).toContain('openOwner(');
  });

  test('writes nothing when one change has no place, and names it', async () => {
    const project = await newProject('none');
    const access = join(project, 'packages/backend/src/lib/access.ts');
    await writeFile(access, 'export const authorize = undefined;\n');
    const before = await filesOf(project);
    await expect(addParts(project, ['owner'])).rejects.toThrow(
      /Nothing was written[\s\S]*packages\/backend\/src\/lib\/access\.ts\nMake this change by hand/,
    );
    expect(await filesOf(project)).toEqual(before);
  });

  test('does not write over a file of the author', async () => {
    const project = await newProject('none');
    await writeFile(join(project, 'docs/OWNER.md'), 'Mine.\n');
    await expect(addParts(project, ['owner'])).rejects.toThrow(
      'docs/OWNER.md\nThe project has a file of its own here.',
    );
  });

  test('is added once', async () => {
    const project = await newProject('none');
    await addParts(project, ['owner']);
    await expect(addParts(project, ['owner'])).rejects.toThrow(
      'already has the owner part',
    );
  });

  test('that keeps data says what a project without a database needs', async () => {
    const project = await newProject('none');
    await expect(addParts(project, ['inquiries'])).rejects.toThrow('docs/DATABASE.md');
  });

  test('brings a form to a site, with the code the application has for it', async () => {
    const project = join(parent, 'corner-shop-site');
    await scaffoldProject(join(root, 'templates/site'), project, {
      identityModule: false,
    });
    await expect(addParts(project, ['owner'])).rejects.toThrow('has no owner part');
    expect(await addParts(project, ['inquiries'])).toEqual(['inquiries']);
    const files = await filesOf(project);
    for (const [path, content] of files) {
      if (/\.tsx?$/.test(path)) expect(content).not.toMatch(/@app\/|@corner-shop-site\//);
      expect(path).not.toMatch(/\.(diff|merge|append|sections)$/);
    }
    expect(files.get('server/receivers.ts')).toContain("from '../src/inquiries/schema'");
    const { dependencies } = JSON.parse(files.get('package.json') ?? '');
    expect(dependencies.stitchkit).toBe(await stitchkitRange());
    await expect(addParts(project, ['inquiries'])).rejects.toThrow('already has');
  });

  test('has no place outside the templates that can hold one', async () => {
    await expect(addParts(parent, ['owner'])).rejects.toThrow(
      'not a project of the application or the site template',
    );
  });
});

test('a project without parts carries nothing of them', async () => {
  const words: Record<Part, string> = { owner: 'openOwner', inquiries: 'inquir' };
  // A document may name the command that adds a part; the code knows nothing of it.
  const text = [...(await filesOf(await newProject('sqlite')))]
    .filter(([path]) => !path.endsWith('.md'))
    .map(([, content]) => content)
    .join('\n');
  for (const part of PartSchema.options)
    expect(text.toLowerCase()).not.toContain(words[part].toLowerCase());
});
