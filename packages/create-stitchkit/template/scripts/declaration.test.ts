import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROJECT_DECLARATION_SCHEMA_VERSION } from 'stitchkit/declaration';
import { readEnvFile } from 'stitchkit/env/file';
import { appDeclaration } from '../packages/config/src/declaration';
import { renderAppIdentity, renderEnvVariables } from './declaration';

const root = resolve(import.meta.dir, '..');
const read = (name: string) => readFileSync(resolve(root, name), 'utf8');

describe('the declaration is the source of what is derived from it', () => {
  test('the checked-in identity module is exactly what the generator renders', () => {
    // Byte-for-byte: nothing in this file is authored, so a difference is
    // always a hand edit or a stale file — never a formatting opinion.
    expect(read('packages/config/src/app-identity.generated.ts')).toBe(
      renderAppIdentity(),
    );
  });

  test('env.variables in the declaration matches the one environment schema', () => {
    // Content, not bytes: roles are authored in this file and the formatter
    // owns its shape — only the derived block has to agree, secrecy included.
    expect(appDeclaration.schemaVersion).toBe(PROJECT_DECLARATION_SCHEMA_VERSION);
    expect(appDeclaration.env.variables).toEqual(renderEnvVariables());
  });

  test('every declared variable appears once, with a shape a reader can act on', () => {
    const derived = renderEnvVariables();
    expect(new Set(derived.map((entry) => entry.name)).size).toBe(derived.length);
    // A variable with a default is NOT required — the schema decides, not this list.
    expect(derived).toContainEqual({
      name: 'BIND_HOST',
      shape: 'string',
      required: false,
      secret: false,
    });
    // An enum names its members: "one of an unnamed set" is useless to the
    // reader this list exists for.
    expect(derived).toContainEqual({
      name: 'LOG_FORMAT',
      shape: 'enum',
      required: false,
      secret: false,
      members: ['pretty', 'json'],
    });
  });
});

describe('no repository file carries a value of the place', () => {
  // The real property, checked the same way the frontend build is checked: no
  // value that differs between two deployments may appear in a repository file.
  // Never write `.env` from a test: release gates run with `.env` absent.
  const envFile = existsSync(resolve(root, '.env'))
    ? resolve(root, '.env')
    : existsSync(resolve(root, '.env.example'))
      ? resolve(root, '.env.example')
      : resolve(root, '_env.example');
  const environment = readEnvFile(envFile, { required: true }).values;
  const placementValues = Object.values(environment).filter(
    (value) =>
      /^\d+$/.test(value) || value.includes('://') || /\d+\.\d+\.\d+\.\d+/.test(value),
  );

  test('the fixture actually contains ports and addresses to look for', () => {
    expect(placementValues.length).toBeGreaterThan(2);
  });

  const repositoryFiles = [
    'project.json',
    'packages/config/src/app-identity.generated.ts',
  ];
  for (const name of repositoryFiles) {
    test(`${name} names no port and no address`, () => {
      const rendered = read(name);
      for (const value of placementValues) expect(rendered).not.toInclude(value);
    });
  }
});

describe('the drain floor has one home', () => {
  test('the API role reads its grace period from the declaration', () => {
    const source = read('packages/backend/src/index.ts');
    // A literal here would be a second number able to disagree with the one a
    // supervisor reads, potentially allowing a 15s kill timeout for a 30s floor.
    expect(source).toContain('gracePeriodMs: apiRole.drainFloorMs');
    expect(source).not.toMatch(/gracePeriodMs:\s*\d/);
  });
});

describe('the guidance a next agent reads names the keys that exist', () => {
  // Guidance names current declaration keys so an agent can follow it without
  // looking for fields that the declaration does not contain.
  const guidance = ['AGENTS.md', 'README.md'];

  for (const file of guidance) {
    test(`${file} names no key the declaration does not have`, () => {
      const text = readFileSync(resolve(import.meta.dir, '..', file), 'utf8');
      const referenced = [
        ...text.matchAll(/`(env|build|release|roles|identity)\.(\w+)`/g),
      ];
      const unknown = referenced.filter(([, root, key]) => {
        const branch: unknown = Reflect.get(appDeclaration, root ?? '');
        if (typeof branch !== 'object' || branch === null) return true;
        return !Object.hasOwn(branch, key ?? '');
      });
      expect(unknown.map(([match]) => match)).toEqual([]);
    });
  }
});
