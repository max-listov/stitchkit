---
title: Environment
description: An application's environment declared once as Zod schemas, one module for the server and the browser bundle, loaded without writing process.env, refused with every problem at once.
type: guide
status: active
created: 2026-12-16
updated: 2026-12-16 23:21 +04:00
---

# Environment

`stitchkit/env` declares an application's environment once, as Zod schemas, and
loads it the same way in every role: from the process environment and, when you
name one, an environment file. It never writes `process.env`. A bad environment
is refused with one report of every problem, by name and reason.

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
  file: {
    values: readEnvFile({ path: new URL('../../../.env', import.meta.url), required: false }),
    precedence: 'environment',
  },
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
| `readEnvFile({ path })` | an absolute path or a `file:` URL; a relative path is refused, because it would name a different file under every launcher. `import.meta.url` names the module that runs: in a bundled server (Next.js puts it under `.next/server/chunks/`) that is the bundle, not the source file, so build the path from a directory the launcher fixes, such as `join(process.cwd(), '.env')` |
| `readEnvFile({ required })` | `true` refuses a missing file; `false` reads nothing when it does not exist. A file that exists and cannot be read is refused either way |
| `file.precedence` | which side wins when the file and the process both set a name: `'environment'` keeps what a supervisor or test supplied, `'file'` replaces it — for a process manager that keeps stale variables across restarts |
| `environment` | the values to use instead of `process.env` on the server — a test, an isolated run |
| `client` | the browser variables, written out — see [the browser and the server](#the-browser-and-the-server) |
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
UTF-8 is refused. `readEnvFile` returns the file as a frozen record; `load`
takes it as `file.values`, and a composition of several files merges records.

**Bun loads `.env` from the working directory by itself** and expands `$` in
values, so `PASSWORD=p$ss` arrives as `p`. When you read the file yourself, turn
that off: `env = false` in `bunfig.toml`, or `bun --no-env-file`. A Next.js
application loads its `.env` files itself; leave `file` out there.

## The browser and the server

One module serves both sides, as in a Next.js or Vite application where a
shared module reads the API address on the server and in the page:

```ts
// apps/site/src/env.ts — imported by server code and by components alike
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

export const isServer = typeof window === 'undefined';

export const env = siteEnv.load({
  client: {
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
    NEXT_PUBLIC_RECAPTCHA_SITE_KEY: process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY,
    NODE_ENV: process.env.NODE_ENV,
  },
  isServer,
});

// apps/site/src/api.ts — shared by the server render and the page
export const apiBase = isServer ? env.INTERNAL_API_URL : env.NEXT_PUBLIC_API_URL;
```

- **A browser variable is one whose name starts with `clientPrefix`** —
  `NEXT_PUBLIC_`, `VITE_`, `PUBLIC_`: the rule the bundler itself uses to decide
  what it writes into the browser bundle. `shared` names variables both sides
  read without the prefix, such as `NODE_ENV`. Every other variable is a server
  variable.
- **`client` writes each browser and shared variable out.** A bundler replaces
  `process.env.NEXT_PUBLIC_API_URL` written literally and nothing else, so the
  values have to be spelled out; Vite's `import.meta.env` is one object and can be
  passed whole. The types require every browser and shared variable and refuse
  a server one. On the server the bundled value wins for a browser variable, so
  the page and the server render agree.
- **In the browser only the browser and shared variables are checked,** and the
  rules that read nothing else. Reading a server variable there throws an
  `EnvError` with reason `server-only`, instead of answering `undefined`, which
  would read as "not configured" and send a request to a wrong default.
- **A browser variable cannot be `secret()`:** the bundler writes it into a file
  anyone downloads, so `defineEnv` refuses the mark.
- **Which side runs is decided by a `document`:** a page has one; a server, an
  edge runtime, Deno and a test without a DOM do not. When your own code picks a
  side by another test, as `apiBase` does above, pass that same answer as
  `isServer`: otherwise a test environment that defines `document` without
  `window` takes the browser branch in `load` and the server branch in your code.
  A web worker has neither, so it needs `isServer: false`.

## A build without the environment

`skipValidation: true` returns the raw values unchecked, for a step that imports
the module and never runs the application — a container image built without its
secrets, a lint pass:

```ts
export const env = siteEnv.load({
  client: { /* … */ },
  skipValidation: process.env.SKIP_ENV_VALIDATION === '1',
});
```

The values are strings or absent, whatever the schemas say, and no rule is
checked; secrets stay hidden and a server variable read in the browser is still
refused. A build that renders pages with these values renders them wrong, so
turn it on only where nothing reads them.

## Why `process.env` is never written

A process environment is shared with everything the process starts and every
library it loads. Writing the file into it makes a value visible to code that
never declared it, and makes the order of imports decide what a library sees.
`load` returns the values instead.

The consequence is one rule: **read configuration from `env`, never from
`process.env`.** A library that reads `process.env` itself sees only what the
process was started with. Hand it the value from `env` — for example
`createServer({ logging: { format: env.NODE_ENV === 'production' ? 'json' : 'pretty' } })`
— and pass `env` values into a child's `env` when you start one.

## Errors

A refusal is an `EnvError`. Its `issues` list every problem, each with a typed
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

`defineEnv(...).shape` holds the schemas in declaration order. The project
declaration describes them with `declareEnvVariables` from `stitchkit/declaration`:

```ts
import { declareEnvVariables } from 'stitchkit/declaration';
import { applicationEnv } from '../packages/config/src/env';

const variables = declareEnvVariables(applicationEnv.shape);
```

Each entry is a name, a shape (`string`, `integer`, `boolean`, `url`, `enum`),
whether a deployment must supply it, and the enum members. A variable the
declaration has no shape for — a fractional number, a union, a lower-case name —
is refused by name; declare a whole number with `.int()`. Declaring yourself
stays optional: `stitchkit/env` does not import the declaration. See
[the declaration guide](./declaration.md).

## Coming from T3 Env

| T3 Env (`@t3-oss/env-core`, `@t3-oss/env-nextjs`) | `stitchkit/env` |
| --- | --- |
| `createEnv({ server, client, shared })` | one shape in `defineEnv`, split by `clientPrefix` and `shared` |
| `clientPrefix` | `clientPrefix`; a browser variable is the one with the prefix, so a misplaced one cannot be declared |
| `runtimeEnv`, `runtimeEnvStrict`, `experimental__runtimeEnv` | `client` for the browser variables, required by the types; the server reads `process.env` or `environment` |
| `isServer` | `isServer`; absent, a server has no `document` |
| `skipValidation` | `skipValidation` |
| `emptyStringAsUndefined` | always: an empty value is unset, and nothing passed in is changed |
| `extends` | `extend(definition)`, which takes the rules along |
| `createFinalSchema` | `check(names, passes, message)`; a derived value is code after `load` |
| `onValidationError`, `onInvalidAccess` | catch `EnvError`: its `issues` carry `missing`, `invalid`, `server-only` and the rest by name |
| presets for hosting platforms | a shape of that platform's variables, joined with `extend` |
| Valibot, ArkType through Standard Schema | Zod only: the schema is the source of the type across StitchKit |

## Not here

- **Generating `.env.example`.** The declaration lists the variables; a file of
  example values is a project's own.
