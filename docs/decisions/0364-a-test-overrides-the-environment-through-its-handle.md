---
title: "ADR 0364 — A test overrides the environment through its handle"
description: "stitchkit/env gives an application whose tests change the environment one handle — an object answering from the current load and an override that loads again — and gives a bundler's config the declared variables of a file it does not read; whether to read a file stays the application's decision."
type: decision
status: accepted
created: 2026-12-17
updated: 2026-12-17
---

# ADR 0364 — A test overrides the environment through its handle

**Relations:** Serves **I3**, **I8**, **I9**. Extends [ADR 0363](0363-the-environment-is-declared-once-and-loaded-without-writing-process-env.md) without changing its decisions.

## Context

The first project that moved its whole monorepo from T3 Env and `dotenv` to `stitchkit/env` found
three things the module left to each application:

- **Tests could not change the environment.** `load` returns a frozen object. Its integration tests
  had assigned fields of the shared `env` for the length of a test; after the move they failed
  with a type error and a runtime `TypeError`. Passing configuration through every constructor of
  the graph was out of proportion for those tests, so the project wrote its own wrapper: an object
  with getters over the current load and a test-only function that loaded again.
- **An empty value stopped hiding the file.** With `dotenv`, a variable set to `''` in the process
  kept the file's value out, and the project's test runner had relied on that to keep a
  developer's keys out of tests. Under ADR 0363 an empty value is unset in every layer, so the
  file showed through and one test passed on the developer's key.
- **A monorepo's root `.env` did not reach Next.js.** Next loads the files of its own package. The
  project's `next.config.ts` had called `dotenv.config()` on the root file, putting every service's
  keys into the Next process; it wrote a helper that copied only the browser variables and named
  server variables instead.

Running the same helper on a packed StitchKit showed a fourth: under Node, Next loads
`next.config.ts` with `require`, and no entrypoint answered `require` at all
([ADR 0365](0365-every-entrypoint-answers-a-commonjs-loader.md)).

## Decision

1. **`definition.handle(options)` is the form for an application whose tests change the
   environment.** It loads as `load` does and returns `env` — one frozen object whose properties
   answer from the current load, shown with its secrets masked — and `override(values)`. The
   application exports `env` once; every module that reads it sees an override.
2. **`override` loads again, as the last word.** Its values go over every other source: the file
   whatever its precedence, the process environment, the bundled values. `undefined` or `''` unsets
   a variable the file sets. The schemas and rules apply, so a test cannot run on an environment
   production would refuse; a refused override throws and changes nothing; `values` is typed by the
   declared names, so a misspelt name does not compile, and one passed through a wider type is
   refused at run time. Overrides add up and each returns the function that restores what was there before it.
3. **`override` works only where the options say `allowOverride: true`.** The application passes
   its test run's own answer. Absent, `override` throws, so code outside a test cannot change the
   environment its process was started with.
4. **Whether a file is read is the application's decision, not a flag of the module.** A test run
   that must not see a developer's `.env` passes no `file`; a test that needs a variable unset says
   `override({ NAME: undefined })`. The guide says, where a reader coming from `dotenv` looks, that
   an empty value no longer hides the file.
5. **`readEnvFileFor(definition, options)` in `stitchkit/env/file` serves a bundler's config** (amended by
   ADR 0366: replaced by `loadEnvForBundler`, which also checks the environment and returns the browser
   values as one `define`). It
   returns the variables the definition declares which the file sets and the environment does not.
   A name the definition does not declare stays out, so a provider key in a shared root file never
   reaches the bundler's process. The config assigns the result to `process.env`: the one place the
   process environment is written is code that owns that process, with names a definition declares.

## Consequences

- An application keeps its configuration as module state and still tests it; the kit owns the mask,
  the rules and the immutability on both paths.
- The handle's `env` has every declared variable as an own key, an unset one reading `undefined`,
  where `load`'s result leaves an unset optional key out. Code that reads values by name does not
  see the difference; code that lists keys does.
- The definition a config imports must live in a module that does not load: the config imports it
  before the values are in the process.

## Alternatives considered

- **A mutable `env`.** Rejected: any module could change configuration for every other module, and
  the rules would hold only at start.
- **An override that changes `process.env` and calls `load` again.** Rejected: it writes the shared
  process environment, which ADR 0363 exists to avoid, and leaks into child processes and libraries.
- **Detecting a test run inside the module** (`NODE_ENV`, `BUN_TEST`). Rejected: a fingerprint of
  the environment decides a security property; the application states it in one option.
- **`file: false` or a "do not read" variable.** Rejected: `file` absent already means no file, and a
  second way to say it would be a parallel path.
- **A Next.js-specific helper that writes `process.env` itself.** Rejected: the returned values
  serve any bundler config, and the assignment stays visible in the config that owns the process.
