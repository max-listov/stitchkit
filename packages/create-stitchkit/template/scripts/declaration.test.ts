import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROJECT_DECLARATION_SCHEMA_VERSION } from 'stitchkit/declaration';
import { readEnvFile } from 'stitchkit/env/file';
import appConfig from '../devkit.config';
import { appDeclaration } from '../packages/config/src/declaration';
import {
  assertSupervisionAllowsShutdown,
  LOCAL_SUPERVISION,
  renderAppIdentity,
  renderEnvVariables,
  terminationBudgetMs,
} from './declaration';
import { ensureLocalEnvironment } from './local-env';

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
    // Secret although the name does not say so: the address carries the password.
    expect(derived).toContainEqual({
      name: 'DATABASE_URL',
      shape: 'url',
      required: true,
      secret: true,
    });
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

  test('devkit.config.ts declares every application role and matches project identity', () => {
    expect(appConfig.id).toBe(appDeclaration.identity.slug);
    expect(Object.keys(appConfig.roles).sort()).toEqual(
      appDeclaration.roles.map((role) => role.name).sort(),
    );
    expect(appConfig.roles.api?.preset).toBe('bunApi');
    expect(appConfig.roles.web?.preset).toBe('nextApp');
    expect(appConfig.migrate?.kind).toBe('prisma');
  });
});

describe('supervision may not be shorter than the code needs', () => {
  test('the budget is the whole shutdown, not just the drain', () => {
    for (const role of appDeclaration.roles) {
      // Drain, then the force that follows it, then cleanup. Comparing against
      // the drain alone is what let 15s + 5s meet a 20s kill timeout exactly.
      expect(terminationBudgetMs(role)).toBeGreaterThan(role.drainFloorMs);
    }
  });

  test('the local policy and devkit.config.ts allow every role its full shutdown', () => {
    expect(() =>
      assertSupervisionAllowsShutdown(appDeclaration, LOCAL_SUPERVISION.killTimeoutMs),
    ).not.toThrow();
    for (const [roleName, role] of Object.entries(appConfig.roles)) {
      const stopMs = role.stopMs;
      expect(
        stopMs,
        `devkit.config.ts role "${roleName}" must declare stopMs`,
      ).toBeDefined();
      if (stopMs !== undefined) {
        expect(() =>
          assertSupervisionAllowsShutdown(appDeclaration, stopMs),
        ).not.toThrow();
      }
    }
  });

  test('a timeout that only covers the drain is refused', () => {
    const floor = Math.max(...appDeclaration.roles.map((role) => role.drainFloorMs));
    expect(() => assertSupervisionAllowsShutdown(appDeclaration, floor)).toThrow(
      /killed mid-shutdown/,
    );
  });

  test('a timeout one millisecond under the budget is refused', () => {
    const budget = Math.max(...appDeclaration.roles.map(terminationBudgetMs));
    expect(() => assertSupervisionAllowsShutdown(appDeclaration, budget - 1)).toThrow();
    expect(() => assertSupervisionAllowsShutdown(appDeclaration, budget)).not.toThrow();
  });
});

describe('no repository file carries a value of the place', () => {
  // The real property, checked the same way the frontend build is checked: no
  // value that differs between two deployments may appear in a repository file.
  ensureLocalEnvironment(root);
  const environment = readEnvFile(resolve(root, '.env'), { required: true }).values;
  const placementValues = Object.values(environment).filter(
    (value) =>
      /^\d+$/.test(value) || value.includes('://') || /\d+\.\d+\.\d+\.\d+/.test(value),
  );

  test('the fixture actually contains ports and addresses to look for', () => {
    expect(placementValues.length).toBeGreaterThan(2);
  });

  const repositoryFiles = [
    'devkit.config.ts',
    '.passport.json',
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
