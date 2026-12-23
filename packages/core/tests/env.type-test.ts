import { z } from 'zod';
import {
  defineEnv,
  EnvError,
  type EnvIssue,
  type EnvLoadFile,
  type EnvValues,
  secret,
} from '../src/entrypoints/env';
import { loadEnvForBundler, readEnvFile } from '../src/entrypoints/env/file';

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right
    ? 1
    : 2
    ? true
    : false;

const variables = defineEnv({
  DATABASE_URL: z.url(),
  PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.string().optional(),
  MEDIA_STORE: z.enum(['fs', 's3']).default('fs'),
  MEDIA_S3_BUCKET: z.string().optional(),
  SEARCH_MONITOR_ENABLED: z.stringbool().default(false),
  SEARCH_CREDENTIAL_FILE: z.string().optional(),
  PUSH_PUBLIC_KEY: z.string().optional(),
  PUSH_PRIVATE_KEY: secret(z.string()).optional(),
})
  .requireWhen({ MEDIA_STORE: 's3' }, ['MEDIA_S3_BUCKET'])
  .requireWhen({ SEARCH_MONITOR_ENABLED: true }, ['SEARCH_CREDENTIAL_FILE'])
  .requireWhen('LOG_LEVEL', ['MEDIA_S3_BUCKET'])
  .requireTogether(['PUSH_PUBLIC_KEY', 'PUSH_PRIVATE_KEY']);

const env = variables.load({ environment: {} });

// The loaded environment is read-only.
// @ts-expect-error readonly
env.PORT = 1;

// A projection carries only the picked variables.
const web = variables.pick(['PORT', 'LOG_LEVEL']).load({ environment: {} });
// @ts-expect-error not picked
void web.DATABASE_URL;

// extend replaces a declared schema's type.
const tightened = variables
  .extend({ LOG_LEVEL: z.enum(['info', 'debug']) })
  .load({ environment: {} });

// @ts-expect-error a condition compares with a value of the variable's type
variables.requireWhen({ MEDIA_STORE: 'gcs' }, ['MEDIA_S3_BUCKET']);
// @ts-expect-error a condition names exactly one variable
variables.requireWhen({ MEDIA_STORE: 's3', LOG_LEVEL: 'x' }, ['MEDIA_S3_BUCKET']);
// @ts-expect-error a condition names a variable
variables.requireWhen({}, ['MEDIA_S3_BUCKET']);
// @ts-expect-error requireWhen requires at least one variable
variables.requireWhen('LOG_LEVEL', []);
// @ts-expect-error requireTogether ties two or more
variables.requireTogether(['PUSH_PUBLIC_KEY']);
// @ts-expect-error only declared variables can be required
variables.requireTogether(['PUSH_PUBLIC_KEY', 'NOT_DECLARED']);
// @ts-expect-error only declared variables can be picked
variables.pick(['NOT_DECLARED']);
// @ts-expect-error precedence is a decision load makes explicit when it reads a file
variables.load({ file: { values: {} } });
// @ts-expect-error load takes the values of a file the server read, not its path
variables.load({ file: { path: '/srv/app/.env', required: false, precedence: 'file' } });
// A definition with browser variables loads with nothing more: the bundler writes them in.
const site = defineEnv(
  { NODE_ENV: z.string(), API_URL: z.url(), NEXT_PUBLIC_API_URL: z.url() },
  { clientPrefix: 'NEXT_PUBLIC_', shared: ['NODE_ENV'] },
);
site.load();
site.pick(['API_URL']).load({ environment: {} });
// @ts-expect-error a shared variable is a declared one
defineEnv({ A: z.string() }, { clientPrefix: 'P_', shared: ['B'] });

// readEnvFile gives what load({ file }) takes; its precedence is one of the two sides.
const fileValues: EnvLoadFile = readEnvFile('/srv/app/.env', { precedence: 'file' });
site.load({ file: fileValues });
// @ts-expect-error precedence names a side
readEnvFile('/srv/app/.env', { precedence: 'process' });
// @ts-expect-error the path is the first argument, not an option
readEnvFile({ path: '/srv/app/.env' });

// loadEnvForBundler reads the server's sources and returns the definition's values and a define.
const bundler = loadEnvForBundler(site, { file: fileValues, environment: {} });
// @ts-expect-error a bundler's config runs on a server: the side is not an option
loadEnvForBundler(site, { isServer: false });
// The values a config computes are named by the declaration.
loadEnvForBundler(site, { values: { NEXT_PUBLIC_API_URL: 'https://build.example' } });
// @ts-expect-error a computed value names a declared variable
loadEnvForBundler(site, { values: { NEXT_PUBLIC_BUILD: 'abc' } });
// check reads the parsed values of the variables it names.
variables.check(
  ['PORT', 'LOG_LEVEL'],
  (values) => values.PORT > 0 && values.LOG_LEVEL !== '',
  'x',
);
// @ts-expect-error check reads only the variables it names
variables.check(['PORT'], (values) => values.LOG_LEVEL === undefined, 'x');

// A handle reads what load reads and is typed as its result.
const handled = variables.handle({ environment: {}, allowOverride: true });
const restoreHandled: () => void = handled.override({ PORT: '1', LOG_LEVEL: undefined });
void restoreHandled;
// @ts-expect-error an override value is a raw string, as the environment holds it
handled.override({ PORT: 1 });
// @ts-expect-error an override names declared variables only, so a misspelt name does not compile
handled.override({ PROT: '1' });
site.handle({ allowOverride: true });

// EnvError.is and instanceof narrow unknown to EnvError.
declare const unknownError: unknown;
// @ts-expect-error unknown has no issues before narrowing
void unknownError.issues;
if (EnvError.is(unknownError)) {
  const narrowedIs: Equal<typeof unknownError, EnvError> = true;
  const issues: readonly EnvIssue[] = unknownError.issues;
  void narrowedIs;
  void issues;
}
if (unknownError instanceof EnvError) {
  const narrowedInstance: Equal<typeof unknownError, EnvError> = true;
  const issues: readonly EnvIssue[] = unknownError.issues;
  void narrowedInstance;
  void issues;
}

// A required variable and one with a default are their type; an optional one may be absent; a
// projection and an extension carry their own keys and types.
const exact: [
  Equal<typeof env.DATABASE_URL, string>,
  Equal<typeof env.PORT, number>,
  Equal<typeof env.LOG_LEVEL, string | undefined>,
  Equal<typeof env.MEDIA_STORE, 'fs' | 's3'>,
  Equal<typeof env.SEARCH_MONITOR_ENABLED, boolean>,
  Equal<keyof typeof web, 'PORT' | 'LOG_LEVEL'>,
  Equal<typeof tightened.LOG_LEVEL, 'info' | 'debug'>,
  Equal<EnvValues<{ A: z.ZodDefault<z.ZodString> }>, { readonly A: string }>,
  Equal<typeof handled.env, typeof env>,
  Equal<typeof bundler.env, EnvValues<typeof site.shape>>,
  Equal<typeof bundler.define, Readonly<Record<string, string>>>,
] = [true, true, true, true, true, true, true, true, true, true, true];
void exact;

// A fromPage variable is a declared one: a misspelt name does not compile, and the page script is a string.
defineEnv(
  { SITE_KEY: z.string() },
  { fromPage: ['SITE_KEY'] },
).pageScript() satisfies string;
// @ts-expect-error fromPage names declared variables only
defineEnv({ SITE_KEY: z.string() }, { fromPage: ['SITE_KYE'] });
