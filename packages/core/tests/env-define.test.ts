import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineEnv, EnvError, type EnvIssue, secret } from '../src/entrypoints/env';

function refusal(run: () => unknown): EnvError {
  try {
    run();
  } catch (error) {
    if (error instanceof EnvError) return error;
    throw error;
  }
  throw new Error('expected an EnvError');
}

function reasons(error: EnvError): Array<[string, EnvIssue['reason']]> {
  return error.issues.map((issue) => [
    'name' in issue ? issue.name : issue.file,
    issue.reason,
  ]);
}

const variables = defineEnv({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.url(),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.string().optional(),
});

describe('defineEnv parse', () => {
  test('parses, coerces and applies defaults', () => {
    const env = variables.parse({ DATABASE_URL: 'postgres://db/app', PORT: '4100' });
    expect(env).toEqual({
      NODE_ENV: 'development',
      DATABASE_URL: 'postgres://db/app',
      PORT: 4100,
    });
    expect(Object.isFrozen(env)).toBe(true);
  });

  test('reports every problem at once, by name and reason', () => {
    const error = refusal(() => variables.parse({ PORT: 'abc', NODE_ENV: 'staging' }));
    expect(reasons(error)).toEqual([
      ['NODE_ENV', 'invalid'],
      ['DATABASE_URL', 'missing'],
      ['PORT', 'invalid'],
    ]);
    expect(error.message).toContain('DATABASE_URL: is not set');
    expect(error.message).toContain('3 problems');
  });

  test('an empty string is unset: the default applies and a required variable is missing', () => {
    const env = variables.parse({
      DATABASE_URL: 'postgres://db/app',
      PORT: '',
      LOG_LEVEL: '',
    });
    expect(env.PORT).toBe(3000);
    expect('LOG_LEVEL' in env).toBe(false);
    expect(reasons(refusal(() => variables.parse({ DATABASE_URL: '' })))).toEqual([
      ['DATABASE_URL', 'missing'],
    ]);
  });

  test('variables the definition does not declare are not read', () => {
    const env = variables.parse({ DATABASE_URL: 'postgres://db/app', OTHER: 'x' });
    expect('OTHER' in env).toBe(false);
  });

  test("a value a layer's prototype supplies is not set", () => {
    const inherited = Object.create({ DATABASE_URL: 'postgres://inherited/app' });
    expect(() => variables.parse(inherited)).toThrow(EnvError);
  });

  test('the report carries no value from the environment, an author message quoting the input included', () => {
    const password = 'hunter2-very-secret';
    const quoting = defineEnv({
      DATABASE_URL: z.url(),
      API_KEY: z.string().min(40),
      MODE: z
        .string()
        .refine(() => false, { error: (issue) => `bad mode ${String(issue.input)}` }),
    });
    const error = refusal(() =>
      quoting.parse({
        DATABASE_URL: `not a url ${password}`,
        API_KEY: password,
        MODE: 'mode-value-xyz',
      }),
    );
    expect(error.message).not.toContain(password);
    expect(error.message).not.toContain('mode-value-xyz');
    expect(error.message).toContain('bad mode <value>');
    expect(JSON.stringify(error.issues)).not.toContain(password);
    expect(error.cause).toBeUndefined();
  });

  test('a variable name and a schema are checked when declared', () => {
    expect(() => defineEnv({ 'NOT-A-NAME': z.string() })).toThrow(TypeError);
    expect(() => defineEnv({ toJSON: z.string() })).toThrow(TypeError);
    expect(() => defineEnv({ hasOwnProperty: z.string().default('x') })).toThrow(
      TypeError,
    );
    expect(() => defineEnv({ constructor: z.string() })).toThrow(TypeError);
    // @ts-expect-error a schema is required
    expect(() => defineEnv({ NAME: 'text' })).toThrow(TypeError);
  });
});

describe('defineEnv rules', () => {
  const storage = defineEnv({
    MEDIA_STORE: z.enum(['fs', 's3']).default('fs'),
    MEDIA_S3_BUCKET: z.string().optional(),
    MEDIA_S3_REGION: z.string().optional(),
    SEARCH_MONITOR_ENABLED: z.stringbool().default(false),
    SEARCH_CREDENTIAL_FILE: z.string().optional(),
    BOT_TOKEN: z.string().optional(),
    MINI_APP_URL: z.url().optional(),
    PUSH_PUBLIC_KEY: z.string().optional(),
    PUSH_PRIVATE_KEY: z.string().optional(),
    PUSH_SUBJECT: z.string().optional(),
  })
    .requireWhen({ MEDIA_STORE: 's3' }, ['MEDIA_S3_BUCKET', 'MEDIA_S3_REGION'])
    .requireWhen({ SEARCH_MONITOR_ENABLED: true }, ['SEARCH_CREDENTIAL_FILE'])
    .requireWhen('BOT_TOKEN', ['MINI_APP_URL'])
    .requireTogether(['PUSH_PUBLIC_KEY', 'PUSH_PRIVATE_KEY', 'PUSH_SUBJECT']);

  test('requireWhen by value compares the parsed value, a boolean included', () => {
    expect(() => storage.parse({})).not.toThrow();
    expect(
      reasons(refusal(() => storage.parse({ MEDIA_STORE: 's3', MEDIA_S3_REGION: 'eu' }))),
    ).toEqual([['MEDIA_S3_BUCKET', 'required-when']]);
    const enabled = refusal(() => storage.parse({ SEARCH_MONITOR_ENABLED: 'true' }));
    expect(reasons(enabled)).toEqual([['SEARCH_CREDENTIAL_FILE', 'required-when']]);
    expect(enabled.message).toContain('is required when SEARCH_MONITOR_ENABLED is true');
  });

  test('requireWhen by name holds when the variable is set, and a default never sets it', () => {
    expect(reasons(refusal(() => storage.parse({ BOT_TOKEN: '123:abc' })))).toEqual([
      ['MINI_APP_URL', 'required-when'],
    ]);
    const byDefault = defineEnv({
      TRANSPORT: z.string().default('smtp'),
      SMTP_HOST: z.string().optional(),
    }).requireWhen('TRANSPORT', ['SMTP_HOST']);
    expect(() => byDefault.parse({})).not.toThrow();
    expect(() => byDefault.parse({ TRANSPORT: '' })).not.toThrow();
  });

  test('requireTogether reports the missing ones once any is set', () => {
    expect(() => storage.parse({})).not.toThrow();
    const error = refusal(() => storage.parse({ PUSH_PUBLIC_KEY: 'public' }));
    expect(reasons(error)).toEqual([
      ['PUSH_PRIVATE_KEY', 'required-together'],
      ['PUSH_SUBJECT', 'required-together'],
    ]);
    expect(error.message).toContain('is required together with PUSH_PUBLIC_KEY');
  });

  test('rule problems join the field problems in one report, and an invalid condition adds none', () => {
    const error = refusal(() =>
      storage.parse({
        MEDIA_STORE: 'gcs',
        BOT_TOKEN: 'x',
        MINI_APP_URL: 'nope',
        PUSH_SUBJECT: 's',
      }),
    );
    expect(reasons(error)).toEqual([
      ['MEDIA_STORE', 'invalid'],
      ['MINI_APP_URL', 'invalid'],
      ['PUSH_PUBLIC_KEY', 'required-together'],
      ['PUSH_PRIVATE_KEY', 'required-together'],
    ]);
  });

  test('rules are checked when declared', () => {
    const base = defineEnv({ A: z.string().optional(), B: z.string().optional() });
    // @ts-expect-error C is not declared
    expect(() => base.requireTogether(['A', 'C'])).toThrow(TypeError);
    // @ts-expect-error the types refuse it too; this is the runtime refusal for untyped callers
    expect(() => base.requireTogether(['A'])).toThrow(TypeError);
    expect(() => base.requireTogether(['A', 'A'])).toThrow(TypeError);
    // @ts-expect-error the types refuse it too; this is the runtime refusal for untyped callers
    expect(() => base.requireWhen('A', [])).toThrow(TypeError);
    expect(() => base.requireWhen('A', ['A'])).toThrow(TypeError);
    // @ts-expect-error the types refuse it too; this is the runtime refusal for untyped callers
    expect(() => base.requireWhen({ A: 'x', B: 'y' }, ['A'])).toThrow(TypeError);
    // @ts-expect-error the types refuse it too; this is the runtime refusal for untyped callers
    expect(() => base.requireWhen({}, ['A'])).toThrow(TypeError);
  });
});

describe('defineEnv pick and extend', () => {
  const full = defineEnv({
    DATABASE_URL: z.url(),
    WEB_PORT: z.coerce.number().int().optional(),
    BOT_TOKEN: z.string().optional(),
    MINI_APP_URL: z.url().optional(),
  }).requireWhen('BOT_TOKEN', ['MINI_APP_URL']);

  test("pick validates only the role's variables and keeps only rules it fully contains", () => {
    const web = full.pick(['WEB_PORT', 'BOT_TOKEN']);
    expect(web.parse({ WEB_PORT: '3000', BOT_TOKEN: 'x' })).toEqual({
      WEB_PORT: 3000,
      BOT_TOKEN: 'x',
    });
    const bot = full.pick(['BOT_TOKEN', 'MINI_APP_URL']);
    expect(reasons(refusal(() => bot.parse({ BOT_TOKEN: 'x' })))).toEqual([
      ['MINI_APP_URL', 'required-when'],
    ]);
    // @ts-expect-error not declared
    expect(() => full.pick(['NOPE'])).toThrow(TypeError);
  });

  test('extend adds variables and replaces a declared schema, keeping the rules', () => {
    const required = full.extend({
      WEB_PORT: z.coerce.number().int(),
      EXTRA: z.string().default('e'),
    });
    expect(
      reasons(
        refusal(() =>
          required.parse({ DATABASE_URL: 'postgres://db/a', BOT_TOKEN: 'x' }),
        ),
      ),
    ).toEqual([
      ['WEB_PORT', 'missing'],
      ['MINI_APP_URL', 'required-when'],
    ]);
    expect(full.parse({ DATABASE_URL: 'postgres://db/a' })).toEqual({
      DATABASE_URL: 'postgres://db/a',
    });
  });

  test('extend refuses to drop a secret() mark', () => {
    const marked = defineEnv({ SIGNING: secret(z.string()) });
    expect(() => marked.extend({ SIGNING: z.string().min(10) })).toThrow(TypeError);
    expect(() => marked.extend({ SIGNING: secret(z.string().min(10)) })).not.toThrow();
  });
});
