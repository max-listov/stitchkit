---
title: "ADR 0363 — The environment is declared once and loaded without writing process.env"
description: "stitchkit/env declares an application's environment as Zod schemas, loads it from an explicit file and the process environment without mutating process.env, and refuses it with every problem at once and no value."
type: decision
status: accepted
created: 2026-12-16
updated: 2026-12-16
---

# ADR 0363 — The environment is declared once and loaded without writing process.env

**Relations:** Serves **I1**, **I3**, **I5**, **I9**. Keeps the leaf of [ADR 0104](0104-the-project-declaration-ships-from-the-framework.md) intact.

## Context

Every application on the framework validates its environment, and each one builds the same thing from
parts: a Zod schema per variable, a third-party `createEnv`, `dotenv` to read a file, a custom error
handler, hand-written checks for variables that depend on each other, and a script that turns the schema
into the declaration's `env.variables`. A survey of the consuming projects found the same pieces in
almost every env module, written again each time:

- empty strings turned into `undefined` in all but one;
- a file loader in most of them, with a different precedence in different projects;
- a custom error formatter in about half;
- `if (a && !b) throw` lines for dependent variables.

The pieces also disagree with each other:

- The common option that turns empty strings into `undefined` deletes the keys from the object it is
  given. When that object is `process.env`, it deletes them from the process.
- `dotenv`, Bun's `parseEnv` and Node's `parseEnv` read plain lines alike and the rest differently:
  `A="say \"hi\""` is `say \"hi\"` in Bun 1.4 and `say \` in Node 26, and a line without `=` is a variable
  in Bun and nothing in Node. Bun's automatic `.env` loading also expands `$` in values.
- A secret is recognised by log masking through a name rule, and nowhere in the schema.

## Decision

Zod validates; the module ships no validator of its own (I5). It does read the file with its own grammar,
because wrapping a runtime's parser would make a value depend on the launcher. After a byte order mark is
dropped, the grammar accepts only files that Bun, Node and `dotenv` read the same way, and a test generating
tens of thousands of files compares all four readings. What else it adds is the part every project wrote by
hand.

1. **One declaration.** `defineEnv(shape)` takes each variable's Zod schema. The loaded object's type is
   inferred from the schemas (I3). `pick` projects a role, `extend` adds or replaces schemas, and every
   method returns a new definition.
2. **Rules are declared, not written as code:**
   - `requireTogether(names)` requires all of them once any is set;
   - `requireWhen(condition, names)` applies when a variable is set, or when its parsed value equals a
     given one.
   - "Set" means a non-empty raw value, so a schema default does not set a variable; a condition by value
     compares the parsed value, a default included.
3. **The file is explicit, and `process.env` is never written** (amended by ADR 0366: a bundler's config
   writes the declared values through `loadEnvForBundler`, and `readEnvFile(path, { required, precedence })`
   returns what `load({ file })` takes). `readEnvFile({ path, required })` in
   `stitchkit/env/file` reads it on the server, and `load({ file: { values, precedence }, environment })`
   takes the values:
   - one absolute path or `file:` URL, following a link;
   - parses it with one strict grammar, the same in every runtime. A line the common parsers read
     differently is refused with its number and without its text: an escape other than `\n`, text after a
     closing quote, a `#` inside an unquoted value, a quote never closed, a line without `=`, blanks after `=`
     with no value, whitespace other than a space or a tab, a name set
     twice;
   - drops a byte order mark, limits the size, refuses non-UTF-8;
   - `file.precedence` (`'file' | 'environment'`) states which side wins;
   - `required: false` forgives only a file that does not exist.

   The result is returned, so a value never becomes visible to code that did not declare it.
4. **An empty string is unset in every layer.** It does not hide a value from the other layer, a required
   variable set to `''` is missing, and a default applies. No object passed in is changed.
5. **One report.** A refusal is an `EnvError` whose `issues` carry a typed `reason`:
   - `missing`, `invalid`, `required-together`, `required-when`, `check`, `server-only` for a variable;
   - `file-missing`, `file-unreadable`, `file-invalid` for a file.

   A secret variable's problem is reported without its schema's message, which can quote a trimmed or
   coerced copy no search for the value finds. Any other message has the raw value replaced where it
   quotes it. The Zod error is not kept as a cause.
6. **One rule decides what is secret.** A variable is secret when its schema is marked with `secret()` or
   its name passes the name rule log masking uses, now in one place. The mark stays on every schema built
   from the marked one: a wrapper, a refinement Zod clones, either side of a pipe. The loaded object hides secret values from `JSON.stringify`, `console.log` and `util.inspect`.
   `secretValuesFromEnv` takes the declared `names`.
7. **One module for the server and the browser bundle.** `stitchkit/env` imports no Node built-in; the
   file reader is the separate server entry above. `defineEnv(shape, { clientPrefix, shared })` splits the
   variables the way a bundler does: a name with the prefix is a browser variable, a `shared` one is read on
   both sides, every other one is a server variable.
   - `load({ client })` takes the browser and shared variables written out as `process.env.NAME`, the only
     form a bundler replaces; the types require each of them (amended by ADR 0366: `client` is removed, the
     bundler writes the browser values in as one `define` that `load` reads). On the server the bundled value wins for a
     browser variable, so the page and the server render agree.
   - In the browser only the browser and shared variables and the rules that read nothing else are
     checked, and reading a server variable throws `EnvError` with reason `server-only`.
   - A browser variable cannot be `secret()`: the bundler writes it into a downloadable file.
   - The side is decided by a `document`, and `isServer` overrides it.
   - `check(names, passes, message)` states a relation between parsed values; `extend` takes another
     definition with its rules; `skipValidation` returns the raw values for a step that never runs the
     application.
8. **The declaration reads the schemas, not the module.** `stitchkit/env` does not import
   `stitchkit/declaration`. Instead, `declareEnvVariables(shape)` in `stitchkit/declaration` describes
   `defineEnv(...).shape` as `env.variables` of declaration schema version 1. It refuses, by name, a
   variable version 1 has no shape for (a fractional number, a union). (amended by ADR 0369:
   `declareEnvVariables(definition)` reads `shape` and `secretNames()` of the definition and writes
   version 2, with `secret` on every variable and a `number` shape; a union is still refused.)

## Consequences

- An application reads configuration from the loaded object only. A library that reads `process.env` by
  itself sees what the process started with, so the application hands it the value. A child process gets
  its variables passed explicitly.
- When an application loads the file itself, Bun's automatic `.env` loading has to be off
  (`env = false` in `bunfig.toml`), or `$` in a value is expanded before the application sees it.
- Hiding a secret covers the common accidents only. A spread, `Object.entries` or `structuredClone`
  copies the real values; the loaded object is frozen shallowly.
- The declaration still has no `secret` and no `number` shape. Adding them changes a published schema and
  is its own decision, made with the readers of the declaration.
- A browser variable's value is fixed when the bundle is built, so changing it means a new build;
  `load` checks what the bundle holds.
- The file reader lives in its own entry so the browser bundle stays free of the file system. Moving the
  shared file reader behind a lazy `process.getBuiltinModule` was rejected: tests that replace `node:fs`
  with a module mock to inject failures would no longer reach it.

## Alternatives considered

- **Keep the third-party `createEnv`.** It works, but every project then rebuilds the file loader,
  precedence, rules, error handling and the declaration projection around it, differently each time. Its
  empty-string handling mutates the object it is given. Its browser and server variables are two
  declarations whose prefix only a type checks; here the prefix is the split itself.
- **A server-only module, browser variables left to the bundler.** A Next.js application then keeps a
  second schema file for its public variables and reads server values in shared code straight from
  `process.env`, past every check — what a consuming project hit on the first migration.
- **Write the file into `process.env`, as `dotenv` does.** That makes import order decide what a library
  sees and leaks every value to code that never declared it.
- **`defineEnv(...).declaration()`.** It would make the env module import the declaration, which
  [ADR 0104](0104-the-project-declaration-ships-from-the-framework.md) keeps a leaf so that declaring
  yourself stays optional.
- **Parse with `node:util` `parseEnv`.** It ships with both runtimes, but they implement it differently,
  and a password with an escaped quote gets a different value under each launcher.
- **A permissive grammar of our own that matches `dotenv`.** It would carry the ambiguous cases forward:
  `PASSWORD=ab#cd` is `ab` in `dotenv`, which no reader of the file expects. Refusing the line costs one
  quote; guessing costs a wrong secret nobody sees.
