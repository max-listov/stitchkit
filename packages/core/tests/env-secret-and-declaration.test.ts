import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { z } from 'zod';
import { applicationEnv } from '../../create-stitchkit/template/packages/config/src/variables';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

import {
  declareEnvVariables,
  ProjectEnvVariableSchema,
  parseProjectDeclaration,
} from '../src/entrypoints/declaration';
import { defineEnv, EnvError, secret } from '../src/entrypoints/env';
import { secretValuesFromEnv } from '../src/entrypoints/observability';

const SIGNING = 'signing-value-0123456789';
const KEY = 'provider-key-0123456789';

const variables = defineEnv({
  SIGNING: secret(z.string()),
  WRAPPED_OPTIONAL: secret(z.string()).optional(),
  WRAPPED_DEFAULT: secret(z.string()).default('wrapped-default-value'),
  OPTIONAL_INSIDE: secret(z.string().optional()),
  PROVIDER_API_KEY: z.string(),
  REGION: z.string(),
});

const env = variables.load({
  environment: {
    SIGNING,
    WRAPPED_OPTIONAL: 'wrapped-optional-value',
    OPTIONAL_INSIDE: 'optional-inside-value',
    PROVIDER_API_KEY: KEY,
    REGION: 'eu-central',
  },
});

describe('secret values', () => {
  test('a variable the browser holds is never secret, whatever its name; a server one named as a secret is', () => {
    const site = defineEnv(
      {
        NEXT_PUBLIC_VAPID_PUBLIC_KEY: z.string(),
        RECAPTCHA_SITE_KEY: z.string(),
        SESSION_KEY: z.string(),
      },
      { clientPrefix: 'NEXT_PUBLIC_', fromPage: ['RECAPTCHA_SITE_KEY'] },
    );
    expect(site.secretNames()).toEqual(['SESSION_KEY']);
    const env = site.load({
      environment: {
        NEXT_PUBLIC_VAPID_PUBLIC_KEY: 'public-vapid',
        RECAPTCHA_SITE_KEY: 'public-site-key',
        SESSION_KEY: 'private-session',
      },
      isServer: true,
    });
    const shown = JSON.stringify(env);
    expect(shown).toContain('public-vapid');
    expect(shown).toContain('public-site-key');
    expect(shown).not.toContain('private-session');
  });

  test('secretNames lists marked variables through their wrappers and secret-named ones', () => {
    expect(variables.secretNames()).toEqual([
      'SIGNING',
      'WRAPPED_OPTIONAL',
      'WRAPPED_DEFAULT',
      'OPTIONAL_INSIDE',
      'PROVIDER_API_KEY',
    ]);
  });

  test('the mark survives refinements, clones and pipes built on the marked schema', () => {
    const built = defineEnv({
      MIN: secret(z.string()).min(5),
      REFINED: secret(z.string()).refine(() => true),
      TRIMMED: secret(z.string()).trim(),
      DESCRIBED: secret(z.string()).describe('a signing key'),
      META: secret(z.string()).meta({ owner: 'ops' }),
      PREPROCESSED: z.preprocess((value) => value, secret(z.string())),
      PIPED: z.string().pipe(secret(z.string())),
      UNION: secret(z.string()).or(z.number()),
      LAZY: z.lazy(() => secret(z.string())),
      TRANSFORMED: secret(z.string())
        .transform((value) => value)
        .optional(),
      PLAIN: z.string().min(1),
    });
    expect(built.secretNames()).toEqual([
      'MIN',
      'REFINED',
      'TRIMMED',
      'DESCRIBED',
      'META',
      'PREPROCESSED',
      'PIPED',
      'UNION',
      'LAZY',
      'TRANSFORMED',
    ]);
  });

  test("a secret variable's refusal never carries its schema's message", () => {
    const leaking = defineEnv({
      SIGNING: secret(z.string())
        .trim()
        .refine(() => false, { error: (issue) => `bad ${String(issue.input)}` }),
      COUNT: z.coerce
        .number()
        .refine(() => false, { error: (issue) => `bad ${String(issue.input)}` }),
    });
    let refusal: unknown;
    try {
      leaking.parse({ SIGNING: '  trimmed-secret-value  ', COUNT: '000123' });
    } catch (error) {
      refusal = error;
    }
    if (!(refusal instanceof EnvError)) throw new Error('expected an EnvError');
    expect(refusal.message).toContain('SIGNING: is not valid');
    expect(refusal.message).not.toContain('trimmed-secret-value');
    expect(refusal.message).toContain('COUNT: bad 123');
  });

  test('JSON, util.inspect and console.log hide secret values; code reads them as usual', () => {
    const hidden = [
      SIGNING,
      KEY,
      'wrapped-optional-value',
      'wrapped-default-value',
      'optional-inside-value',
    ];
    const json = JSON.stringify(env);
    const inspected = inspect(env);
    const logged: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => logged.push(inspect(args[0]));
    try {
      console.log(env);
    } finally {
      console.log = original;
    }
    for (const text of [json, inspected, logged.join('\n')]) {
      for (const value of hidden) expect(text).not.toContain(value);
      expect(text).toContain('eu-central');
      expect(text).toContain('[redacted]');
    }
    expect(env.SIGNING).toBe(SIGNING);
    expect(env.PROVIDER_API_KEY).toBe(KEY);
    expect(Object.keys(env)).not.toContain('toJSON');
  });

  test('Bun console.log prints the hidden form of a loaded environment', async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `import { z } from 'zod'; import { defineEnv, secret } from '${import.meta.dir}/../src/entrypoints/env';
         console.log(defineEnv({ S: secret(z.string()) }).parse({ S: 'printed-secret-value' }));`,
      ],
      { stdout: 'pipe', stderr: 'pipe', cwd: import.meta.dir },
    );
    trackProcess(child.pid);
    const [stdout, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    expect(code).toBe(0);
    expect(stdout).not.toContain('printed-secret-value');
    expect(stdout).toContain('[redacted]');
  });

  test('secretValuesFromEnv names masks a declared secret whose name does not read as one', () => {
    expect(secretValuesFromEnv(env)).not.toContain(SIGNING);
    const masked = secretValuesFromEnv(env, { names: variables.secretNames() });
    expect(masked).toContain(SIGNING);
    expect(masked).toContain(KEY);
    expect(masked).not.toContain('eu-central');
  });
});

describe('declareEnvVariables', () => {
  test('describes each variable in declaration order with shape, requirement, secrecy and members', () => {
    const declared = declareEnvVariables(
      defineEnv({
        NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
        DATABASE_URL: z.url(),
        PORT: z.coerce.number().int().positive().optional(),
        SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0.1),
        FEATURE_ON: z.stringbool().default(false),
        ENABLED: z.boolean().optional(),
        NAME: z.string().min(1),
        TOKEN: secret(z.string()).optional(),
        SIGNING: secret(z.string()),
      }),
    );
    expect(declared).toEqual([
      {
        name: 'NODE_ENV',
        shape: 'enum',
        required: false,
        secret: false,
        members: ['development', 'test', 'production'],
      },
      { name: 'DATABASE_URL', shape: 'url', required: true, secret: false },
      { name: 'PORT', shape: 'integer', required: false, secret: false },
      { name: 'SAMPLE_RATE', shape: 'number', required: false, secret: false },
      { name: 'FEATURE_ON', shape: 'string', required: false, secret: false },
      { name: 'ENABLED', shape: 'boolean', required: false, secret: false },
      { name: 'NAME', shape: 'string', required: true, secret: false },
      { name: 'TOKEN', shape: 'string', required: false, secret: true },
      { name: 'SIGNING', shape: 'string', required: true, secret: true },
    ]);
    for (const entry of declared)
      expect(ProjectEnvVariableSchema.safeParse(entry).success).toBe(true);
  });

  test('secret is exactly what the definition lists: marked, named as one, never held by the browser', () => {
    const site = defineEnv(
      {
        SESSION_KEY: z.string(),
        NEXT_PUBLIC_VAPID_PUBLIC_KEY: z.string(),
        RECAPTCHA_SITE_KEY: z.string(),
        SIGNING: secret(z.string()),
        REGION: z.string(),
      },
      { clientPrefix: 'NEXT_PUBLIC_', fromPage: ['RECAPTCHA_SITE_KEY'] },
    );
    const declared = declareEnvVariables(site);
    expect(declared.filter((entry) => entry.secret).map((entry) => entry.name)).toEqual([
      ...site.secretNames(),
    ]);
    expect(site.secretNames()).toEqual(['SESSION_KEY', 'SIGNING']);
  });

  test("gives exactly the starter's committed env.variables for the starter's definition", () => {
    const committed = parseProjectDeclaration(
      JSON.parse(
        readFileSync(
          `${import.meta.dir}/../../create-stitchkit/template/project.json`,
          'utf8',
        ),
      ),
    );
    const byName = (left: { name: string }, right: { name: string }) =>
      left.name.localeCompare(right.name);
    const declared = declareEnvVariables(applicationEnv);
    expect(declared.map((entry) => entry.name)).toEqual(Object.keys(applicationEnv.shape));
    expect(declared.filter((entry) => entry.secret).map((entry) => entry.name)).toEqual([
      ...applicationEnv.secretNames(),
    ]);
    // The template moves to version 2 in the starter's own train, after this
    // framework is published. Until then its declaration says everything but
    // secrecy, and that much has to match.
    const comparable =
      committed.schemaVersion === 1
        ? declared.map(({ secret: _secret, ...entry }) => entry)
        : declared;
    expect([...comparable].sort(byName)).toEqual([...committed.env.variables].sort(byName));
  });

  test('refuses, by name, a variable the declaration cannot describe', () => {
    const declare = (shape: Record<string, z.ZodType>) =>
      declareEnvVariables({ shape, secretNames: () => [] });
    expect(() => declare({ HOSTS: z.array(z.string()) })).toThrow(
      /Cannot declare HOSTS: .*JSON Schema type "array"/,
    );
    expect(() => declare({ lower_name: z.string() })).toThrow(/Cannot declare lower_name/);
    expect(() => declare({ LEVEL: z.enum(['1', '2']).or(z.literal(3)) })).toThrow(
      /Cannot declare LEVEL/,
    );
    expect(() => declare({ LEVEL: z.enum(['a']).or(z.literal('b')) })).toThrow(
      /Cannot declare LEVEL: a union/,
    );
  });
});
