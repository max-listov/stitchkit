---
title: Environment
description: An application's environment declared once as Zod schemas, one module for the server and the browser bundle, loaded without writing process.env, refused with every problem at once.
type: guide
status: active
created: 2026-12-16
updated: 2026-12-17 18:42 +04:00
---

# Environment

`stitchkit/env` declares an application's environment once, as Zod schemas, and
loads it the same way in every role: from the process environment and, when you
name one, an environment file. `load` never writes `process.env`; only a bundler's
config does, through `loadEnvForBundler`. A bad environment is refused with one report of every problem, by name and reason.

The same module serves the server and the browser bundle: it imports no Node
built-in. Variables the browser may hold are declared by their prefix, the
browser checks only those, and reading a server variable there is refused by
name. Reading a file is the server's part, in `stitchkit/env/file`.

It is evolving. Why it exists, and what it deliberately does not do:
[ADR 0363](../decisions/0363-the-environment-is-declared-once-and-loaded-without-writing-process-env.md).

## Declare and load

```ts
// packages/config/src/env.ts
import { z } from 'zod';
import { defineEnv, secret } from 'stitchkit/env';
import { readEnvFile } from 'stitchkit/env/file';

export const applicationEnv = defineEnv({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.url(),
  PORT: z.coerce.number().int().positive().default(3000),
  SESSION_SIGNING_KEY: secret(z.string().min(32)),
  MEDIA_STORE: z.enum(['fs', 's3']).default('fs'),
  MEDIA_S3_BUCKET: z.string().optional(),
  MEDIA_S3_REGION: z.string().optional(),
}).requireWhen({ MEDIA_STORE: 's3' }, ['MEDIA_S3_BUCKET', 'MEDIA_S3_REGION']);

export const env = applicationEnv.load({
  file: readEnvFile(new URL('../../../.env', import.meta.url)),
});

env.PORT; // number
env.MEDIA_S3_BUCKET; // string | undefined
```

`load()` reads synchronously, so a module can export the loaded value. It returns
a frozen object typed from the schemas: a value with a default is its type, an
optional one may be absent.

## Where the values come from

| Option | What it does |
| --- | --- |
| `readEnvFile(path)` | an absolute path or a `file:` URL; a relative path is refused, because it would name a different file under every launcher. `import.meta.url` names the module that runs: in a bundled server (Next.js puts it under `.next/server/chunks/`) that is the bundle, not the source file, so build the path from a directory the launcher fixes, such as `join(process.cwd(), '.env')` |
| `readEnvFile(path, { required })` | `true` refuses a missing file; absent or `false`, a missing file reads as empty. A file that exists and cannot be read is refused either way |
| `readEnvFile(path, { precedence })` | which side wins when the file and the process both set a name: absent or `'environment'` keeps what a supervisor or test supplied, `'file'` replaces it — for a process manager that keeps stale variables across restarts |
| `environment` | the values to use instead of `process.env` on the server — a test, an isolated run |
| `isServer` | which side this runs on; absent, a server is where there is no `document` |
| `skipValidation` | the raw values, unchecked — see [a build without the environment](#a-build-without-the-environment) |

**An empty value is unset, in every layer.** `PORT=` in the file does not hide a
`PORT` the process has, a required variable set to `''` is missing, and a schema
default applies to it. Neither side has to strip empty lines for the other.

**The file has one strict grammar, the same in Bun and Node.** `dotenv`, Bun's
`parseEnv` and Node's `parseEnv` read plain lines alike and the rest
differently — `A="say \"hi\""` is `say \"hi\"` in Bun 1.4 and `say \` in Node 26. So a line
they disagree on is refused with its number, never guessed:

| Line | Read as |
| --- | --- |
| `NAME=value`, `export NAME=value`, `NAME = value` | `value`; blanks around it are dropped |
| `NAME=value # note` | `value`: a comment starts at a `#` after a blank |
| `NAME='a # b'` | `a # b`, literally: no escapes, no `$` expansion; may span lines |
| `NAME="one\ntwo"` | a newline for `\n`, the only escape; may span lines |
| `NAME=` or `NAME=""` | empty, so unset |
| `# comment`, a blank line | skipped |
| refused | a `#` inside an unquoted value, any other backslash in double quotes, a backslash before a closing single quote, text after a closing quote, a quote never closed, backticks, a line without `=`, a name that is not a variable name or is `__proto__`, a name set twice |
| refused | `NAME= ` (blanks after `=` and nothing else), `export NAME=` with no value, an indented `# comment`, whitespace other than a space or a tab anywhere — a no-break space, a form feed, a lone carriage return |

A test generates tens of thousands of files and checks that every one the
grammar accepts reads the same in Bun's and Node's `parseEnv` and in `dotenv`.
A byte order mark is dropped before the grammar reads the file, a link is followed (a release that links its
`.env` works), the file is read with a 256 KiB limit, and a file that is not
UTF-8 is refused. `readEnvFile` returns `{ values, precedence }`, the file's
assignments frozen as `values`; `load` takes the object as `file`, and a
composition of several files merges their `values`. Text that arrives without a
file — a payload, a secret store's value — reads by the same grammar with
`parseEnvFileText(text, { source })`; a refused line names `source` and its
number, never its text.

**Bun loads `.env` from the working directory by itself** and expands `$` in
values, so `PASSWORD=p$ss` arrives as `p`. When you read the file yourself, turn
that off: `env = false` in `bunfig.toml`, or `bun --no-env-file`. A Next.js
application loads its `.env` files itself; leave `file` out there. In a monorepo
Next.js reads only its own package's files — for a file at the root, see
[a monorepo's root `.env` and Next.js](#a-monorepos-root-env-and-nextjs).

## The browser and the server

One definition serves both sides, as in a Next.js or Vite application where a
shared module reads the API address on the server and in the page. The bundler's
config writes the browser values into the bundle; `load()` reads them there:

```ts
// apps/site/src/env-definition.ts — the declaration; the bundler's config reads it too
import { z } from 'zod';
import { defineEnv } from 'stitchkit/env';

export const siteEnv = defineEnv(
  {
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    INTERNAL_API_URL: z.url(),
    REVALIDATE_SECRET: z.string().min(16),
    NEXT_PUBLIC_API_URL: z.url(),
    NEXT_PUBLIC_RECAPTCHA_SITE_KEY: z.string().optional(),
  },
  { clientPrefix: 'NEXT_PUBLIC_', shared: ['NODE_ENV'] },
);

// apps/site/src/env.ts — imported by server code and by components alike
import { siteEnv } from './env-definition';

export const env = siteEnv.load();

// apps/site/next.config.ts
import type { NextConfig } from 'next';
import { loadEnvForBundler } from 'stitchkit/env/file';
import { siteEnv } from './src/env-definition';

const { define } = loadEnvForBundler(siteEnv);

export default { compiler: { define } } satisfies NextConfig;

// apps/site/src/api.ts — shared by the server render and the page
export const apiBase =
  typeof document === 'undefined' ? env.INTERNAL_API_URL : env.NEXT_PUBLIC_API_URL;
```

- **A browser variable is one whose name starts with `clientPrefix`** —
  `NEXT_PUBLIC_`, `VITE_`, `PUBLIC_`: the rule the bundler itself uses to decide
  what it writes into the browser bundle. `shared` names variables both sides
  read without the prefix, such as `NODE_ENV`. Every other variable is a server
  variable.
- **`loadEnvForBundler` checks the environment and hands the bundler the browser
  values** as one `define` entry. A bundler replaces only an expression written
  out in the code, so the values travel as one expression the definition reads,
  instead of each variable spelled out in the application. Next.js takes it as
  `compiler.define`, Vite, esbuild and `Bun.build` as `define`; the bundler writes
  it into the server's code as well, so on the server the bundled value wins for
  a browser variable and the page and the server render agree. `env` in its
  result is every variable, checked, for the config's own settings.
- **The config imports the declaration, not `env.ts`.** `env.ts` checks the
  environment when it is imported; in the config that would run before
  `loadEnvForBundler` gave the process the file's values. Two small modules keep
  the order.
- **Vite reads its `.env` into `import.meta.env`, not into the config's
  process:** pass the file, `loadEnvForBundler(siteEnv, { file: readEnvFile(new
  URL('.env', import.meta.url)) })`.
- **Where nothing was bundled,** in a test that runs browser code with a
  document, `load()` reads the browser variables from the runtime's own
  `process.env`. A browser variable missing there says that no bundler wrote the
  values in, rather than only that it is not set.
- **In the browser only the browser and shared variables are checked,** and the
  rules that read nothing else. Reading a server variable there throws an
  `EnvError` with reason `server-only`, instead of answering `undefined`, which
  would read as "not configured" and send a request to a wrong default.
- **A browser variable cannot be `secret()`:** the bundler writes it into a file
  anyone downloads, so `defineEnv` refuses the mark.
- **Which side runs is decided by a `document`:** a page has one; a server, an
  edge runtime, Deno and a test without a DOM do not. Pick a side in your own code
  by the same test, as `apiBase` does above; when it has to be another, pass that
  same answer as `isServer`, otherwise a test environment that defines `document`
  without `window` takes the browser branch in `load` and the server branch in
  your code. A web worker has neither, so it needs `isServer: false`.

## Values the page brings

A bundler writes a browser variable into the bundle when it builds. A value that
belongs to the place the application runs in — a site key, a public client id, a
bot name, the API address — is then the build's value wherever the bundle is
started: a build reused for another environment, or kept after the value
changed, shows the old one, and nothing reports it. A `fromPage` variable is
read by the server when it serves the page and handed to the browser before the
application's own scripts run, so one build serves every place:

```ts
// apps/site/src/env-definition.ts
import { z } from 'zod';
import { defineEnv, secret } from 'stitchkit/env';

export const siteEnv = defineEnv(
  {
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    INTERNAL_API_URL: z.url(),
    REVALIDATE_SECRET: secret(z.string().min(16)),
    API_URL: z.url(),
    RECAPTCHA_SITE_KEY: z.string(),
  },
  { shared: ['NODE_ENV'], fromPage: ['API_URL', 'RECAPTCHA_SITE_KEY'] },
);
```

```tsx
// apps/site/src/app/layout.tsx — the root layout, rendered for every request
import { connection } from 'next/server';
import { siteEnv } from '../env-definition';

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  await connection();
  return (
    <html lang="en">
      <head>
        <script dangerouslySetInnerHTML={{ __html: siteEnv.pageScript() }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
```

- **`pageScript()` reads the values on the server** from the same sources
  `load` reads (`environment` and `file` are its options), checks them with
  their schemas and rules, and returns the script. A refused value throws an
  `EnvError` naming it, so a page is never served without its values. The script
  escapes everything that could end its element, so a value cannot inject markup.
- **Render it when the page is served.** A page Next renders while building
  carries the build's values in its HTML; `connection()` (or any request-time
  API) keeps the layout per request. The same text is a script file's body too: a
  route returning it with `content-type: text/javascript` and `cache-control:
  no-store`, loaded by `<Script strategy="beforeInteractive">`, keeps pages static
  at the cost of one request before the page starts.
- **Markup that shows such a value renders per request, or only in the browser.**
  A static page keeps in its HTML what the value was at build time, and React in
  production does not report an attribute that differs after hydration.
- **In the browser `load` reads `fromPage` variables from the page,** any code
  included — an image loader, an API client, a socket — not only components that
  receive props. Without the script it refuses each of them by name, saying the
  page lacks it. On the server they are read from the process environment like
  any server variable.
- **Name them without `clientPrefix`:** a bundler writes every `process.env`
  read of a prefixed name into the bundle, so `defineEnv` refuses a prefixed or
  `shared` `fromPage` variable, and one marked `secret()` — anyone who opens the
  page reads it.

Keep in the bundle what belongs to the build itself — a version, a build id —
declared like any browser variable and computed in the config with
`loadEnvForBundler`'s `values` (below). An
address the browser can reach on its own origin (`/api/…` proxied by the server)
needs no variable at all.

## A build without the environment

`skipValidation: true` returns the raw values unchecked, for a step that imports
the module and never runs the application — a container image built without its
secrets, a lint pass:

```ts
export const env = siteEnv.load({ skipValidation: process.env.SKIP_ENV_VALIDATION === '1' });
```

The values are strings or absent, whatever the schemas say, and no rule is
checked; secrets stay hidden and a server variable read in the browser is still
refused. A build that renders pages with these values renders them wrong, so
turn it on only where nothing reads them.

## A monorepo's root `.env` and Next.js

Next.js loads the `.env` files of its own package; a file at the root of a
monorepo is not among them. Hand it to `loadEnvForBundler`:

```ts
// apps/site/next.config.ts
import type { NextConfig } from 'next';
import { loadEnvForBundler, readEnvFile } from 'stitchkit/env/file';
import { siteEnv } from './src/env-definition';

const { define } = loadEnvForBundler(siteEnv, {
  file: readEnvFile(new URL('../../.env', import.meta.url)),
});

export default { compiler: { define } } satisfies NextConfig;
```

- **Only declared names come into the process.** The root file usually holds
  every service's keys; a provider key the site does not declare stays out of
  its process, and out of anything that process starts.
- **What the process already has wins,** unless the file was read with
  `precedence: 'file'`: a deployment or CI that sets a variable is not overridden
  by a developer's file.
- `next.config.ts` runs when the build, the dev server and `next start` begin,
  so the server reads the same values at run time. It is the one place where
  the process environment is written — by the config that owns the process,
  with names the definition declares, and before anything is written the whole
  environment is checked.
- **A value the config computes** — a build id from the commit — goes in as
  `values: { NEXT_PUBLIC_BUILD_ID: buildId }`, typed by the declared names: it
  wins over the file and the process, and is checked, written and bundled like
  them. No `env:` block, no hand-written `process.env` line.
- A test setup that runs browser code with a document makes the same call: the
  process then has the file's values, and `load()` reads them where nothing was
  bundled.
- Under Node, Next.js loads `next.config.ts` with `require`; StitchKit's
  entrypoints answer it from Node 22.12, which loads an ES module that way.

## Changing the environment in a test

`load` returns a frozen object, so a test cannot assign `env.BOT_TOKEN`. An
application whose tests change the environment its modules read exports a
handle instead:

```ts
// packages/backend/src/config/env.ts
export const environment = applicationEnv.handle({
  file: readEnvFile(envPath),
  allowOverride: process.env.NODE_ENV === 'test',
});
export const env = environment.env;

// packages/backend/src/media.test.ts
const restore = environment.override({ MEDIA_STORE: 's3', MEDIA_S3_BUCKET: 'media-test' });
afterEach(restore);
```

- **`env` is one object** every module imports once; it answers each variable
  from the current load, so a module that read `env.MEDIA_STORE` reads the
  override without being handed anything. It cannot be written, and it shows
  its secrets masked like `load`'s result.
- **`override` loads again,** with its values over every other source — the
  file whatever its precedence, the process environment, the bundled values.
  The schemas and rules apply: `{ MEDIA_STORE: 's3' }` without its bucket throws
  `required-when` and changes nothing, so a test cannot run on an environment
  production would refuse. `values` names declared variables only, so a typo
  does not compile; a name that comes through a wider type is refused when the
  override runs.
- **`undefined` or `''` unsets a variable** even when the developer's `.env`
  sets it: the override is the last word.
- **Overrides add up** — one in `beforeEach`, one in the test — and each
  returns the function that restores what was there before it; restore them in
  reverse order, as `afterEach` does.
- **`allowOverride` is off unless you pass it.** Pass the test run's own
  answer; outside it `override` throws, so code that is not a test cannot change
  the environment the process was started with.

### Keeping a developer's `.env` out of tests

With `dotenv`, a variable set to `''` in the process hid the same key in the
file, and a test runner could blank every key of the repository's `.env` for
its children. **Here an empty value is unset in every layer, so the file shows
through it.** Decide in code whether the file is read at all:

```ts
const envPath = join(process.cwd(), '.env');
export const environment = applicationEnv.handle({
  file: process.env.NODE_ENV === 'test' ? undefined : readEnvFile(envPath),
  allowOverride: process.env.NODE_ENV === 'test',
});
```

A test that needs a variable unset says so with `override({ NAME: undefined })`;
one that needs the variable refused checks `parse` or `override` for the
`EnvError`.

## Why `process.env` is never written

A process environment is shared with everything the process starts and every
library it loads. Writing the file into it makes a value visible to code that
never declared it, and makes the order of imports decide what a library sees.
`load` returns the values instead. The one exception is a bundler's config,
which owns its process: `loadEnvForBundler` writes the declared values there, so
the bundler and the server it starts read them.

The consequence is one rule: **read configuration from `env`, never from
`process.env`.** A library that reads `process.env` itself sees only what the
process was started with. Hand it the value from `env` — for example
`createServer({ logging: { format: env.NODE_ENV === 'production' ? 'json' : 'pretty' } })`
— and pass `env` values into a child's `env` when you start one.

## Errors

A refusal is an `EnvError`. Use `EnvError.is(error)` (or `error instanceof EnvError`, which delegates to it for `EnvError` itself) to recognize instances across duplicate package copies, bundle chunks and realms via a non-enumerable own `Symbol.for('stitchkit.EnvError')` brand while rejecting prototype-delegated fakes. Its `issues` list every problem, each with a typed
`reason`:

| `reason` | Meaning |
| --- | --- |
| `missing` | a required variable is not set |
| `invalid` | a value its schema rejects |
| `required-together` | one of a `requireTogether` group is set and this one is not |
| `required-when` | a `requireWhen` condition holds and this one is not set |
| `file-missing` | a required file does not exist |
| `file-unreadable` | a file exists and cannot be read: a directory, no permission, too large, not UTF-8 |
| `file-invalid` | a line the grammar refuses; the message gives its number, never its text |

**A secret variable's problem is reported as `is not valid`**, without its
schema's message: a message can quote a trimmed or coerced copy of the value,
which no search for the value finds. For any other variable the message is the
schema's, with the raw value replaced by `<value>` where it quotes it — a derived
copy is not replaced. The Zod error is never kept as a cause.

```text
EnvError: The environment is not valid (2 problems):
- DATABASE_URL: is not set
- PORT: Invalid input: expected number, received NaN
```

## Rules between variables

- `requireTogether(['PUSH_PUBLIC_KEY', 'PUSH_PRIVATE_KEY'])` — as soon as one is
  set, all are required.
- `requireWhen('BOT_TOKEN', ['MINI_APP_URL'])` — when `BOT_TOKEN` is set.
- `requireWhen({ MEDIA_STORE: 's3' }, [...])` — when the parsed value equals this
  one. A condition compares the value after parsing, so
  `{ SEARCH_MONITOR_ENABLED: true }` works for a `z.stringbool()`.
- `check(['POOL_MIN', 'POOL_MAX'], (v) => v.POOL_MIN <= v.POOL_MAX, 'must not exceed POOL_MAX')`
  — any relation between parsed values no single schema states. It is checked
  only when each named variable is valid itself, and refuses with reason `check`
  under the first name. A value derived from several variables is plain code
  after `load`.

"Set" means a non-empty value reached the definition: for `requireTogether` and
a condition by name, a schema default does not set a variable. A condition by
value compares the parsed value, so a default counts there:
`MEDIA_STORE: z.enum(['fs', 's3']).default('s3')` requires the bucket with no
`MEDIA_STORE` set. A rule whose condition variable is itself invalid is not
checked, since that problem is already reported. Every name a rule uses must be
declared, and the types refuse a condition with more than one variable.

## One definition, several roles

```ts
export const webEnv = applicationEnv.pick(['NODE_ENV', 'PORT', 'SESSION_SIGNING_KEY']);
export const workerEnv = applicationEnv.extend({ QUEUE_CONCURRENCY: z.coerce.number().int().default(4) });
```

`pick` validates only the variables a role needs; a rule moves with it only when
every variable it reads is picked. `extend` adds variables or replaces a declared
schema — to make an optional variable required in one role — and refuses to drop a
`secret()` mark. Given another definition, `extend` takes its variables together
with its rules and shared variables, and refuses one with a different prefix: a
module of variables a platform or a library sets is declared once and joined
where it is used. Every method returns a new definition.

## Secrets

A variable is secret when its schema is marked with `secret()` or its name ends
like a secret (`TOKEN`, `SECRET`, `KEY`, `PASSWORD`, `PASSWD`, `CREDENTIAL(S)`,
optionally followed by `_ID`) — the same rule log masking uses. The mark stays
on what is built on or around the marked schema: a wrapper (`.optional()`,
`.default()`), a refinement (`.min()`, `.refine()`, `.describe()`), a pipe on
either side (`.pipe()`, `z.preprocess()`), a union with it among the options and
a `z.lazy()` returning it. `secretNames()` lists them.

The loaded object shows `[redacted]` for a secret in `JSON.stringify`,
`console.log` and `util.inspect`; code reads the real value as usual. That
protects the common accidents only: a spread, `Object.entries` or
`structuredClone` copies the real values.

To mask secret values in logs, hand the names to the masking:

```ts
import { secretValuesFromEnv } from 'stitchkit/observability';

const secrets = secretValuesFromEnv(env, { names: applicationEnv.secretNames() });
```

## The project declaration

The project declaration describes a definition with `declareEnvVariables` from
`stitchkit/declaration`, in the order it declares the variables:

```ts
import { declareEnvVariables } from 'stitchkit/declaration';
import { applicationEnv } from '../packages/config/src/env';

const variables = declareEnvVariables(applicationEnv);
```

Each entry is a name, a shape (`string`, `integer`, `number`, `boolean`, `url`,
`enum`), whether a deployment must supply it, whether its value is secret —
exactly the names `secretNames()` lists — and the enum members. A variable the
declaration has no shape for — a union, an array, a lower-case name — is refused
by name. Declaring yourself stays optional: neither entrypoint imports the other.
See [the declaration guide](./declaration.md).

## Coming from T3 Env

| T3 Env (`@t3-oss/env-core`, `@t3-oss/env-nextjs`) | `stitchkit/env` |
| --- | --- |
| `createEnv({ server, client, shared })` | one shape in `defineEnv`, split by `clientPrefix` and `shared` |
| `clientPrefix` | `clientPrefix`; a browser variable is the one with the prefix, so a misplaced one cannot be declared |
| `runtimeEnv`, `runtimeEnvStrict`, `experimental__runtimeEnv` | nothing: `loadEnvForBundler`'s `define` writes the browser values into the bundle; the server reads `process.env` or `environment` |
| `NEXT_PUBLIC_` values that change per environment, rebuilt for each | `fromPage` variables, read when the page is served — see [values the page brings](#values-the-page-brings) |
| `isServer` | `isServer`; absent, a server has no `document` |
| `skipValidation` | `skipValidation` |
| `emptyStringAsUndefined` | always: an empty value is unset, and nothing passed in is changed. Coming from `dotenv`, an empty value no longer hides the file's — see [keeping a developer's `.env` out of tests](#keeping-a-developers-env-out-of-tests) |
| `extends` | `extend(definition)`, which takes the rules along |
| `createFinalSchema` | `check(names, passes, message)`; a derived value is code after `load` |
| `onValidationError`, `onInvalidAccess` | catch `EnvError`: its `issues` carry `missing`, `invalid`, `server-only` and the rest by name |
| assigning `env.NAME` in a test | `handle({ allowOverride })` and `override(values)` — see [changing the environment in a test](#changing-the-environment-in-a-test) |
| `dotenv.config()` in `next.config.ts` for a root `.env` | `loadEnvForBundler(definition, { file: readEnvFile(path) })` — see [a monorepo's root `.env`](#a-monorepos-root-env-and-nextjs) |
| `import './src/env'` in `next.config.ts` to check at build | the same call: it checks every variable before the build starts |
| presets for hosting platforms | a shape of that platform's variables, joined with `extend` |
| Valibot, ArkType through Standard Schema | Zod only: the schema is the source of the type across StitchKit |

## Not here

- **Generating `.env.example`.** The declaration lists the variables; a file of
  example values is a project's own.
