---
title: "ADR 0366 — The bundler writes the browser values as one define"
description: "loadEnvForBundler checks the environment in a bundler's config, gives its process the declared file values and returns the browser values as one define entry that load reads in the browser, so no application spells its browser variables out."
type: decision
status: accepted
created: 2026-12-17
updated: 2026-12-17
---

# ADR 0366 — The bundler writes the browser values as one define

**Relations:** Serves **I3**, **I8**. Amends [ADR 0363](0363-the-environment-is-declared-once-and-loaded-without-writing-process-env.md)
(points 3 and 7) and [ADR 0364](0364-a-test-overrides-the-environment-through-its-handle.md) (`readEnvFileFor`).

## Context

Moving the first consuming projects from T3 Env to `stitchkit/env` made each of them longer where it
should have become shorter. Every Next.js package repeated the same three blocks:

- `load({ client: { NEXT_PUBLIC_A: process.env.NEXT_PUBLIC_A, … } })`, five to twelve lines naming each
  browser variable twice, because a bundler replaces only an expression written out in the code;
- in `next.config.ts`, `Object.assign(process.env, readEnvFileFor(definition, { path, required: false }))`
  for the root `.env` of a monorepo, often behind a `jiti` loader;
- a second import of the application's `env` module from the config, only to check the environment
  before the build.

The first block is the definition's knowledge — which names the browser holds — copied by hand into every
application. The other two are one step, "the config prepares the environment", written as three.

A bundler's `define` replaces one expression with a value everywhere it is written, the code of installed
packages included: checked with Next.js 16.5 under Turbopack and webpack, in client and server output.

## Decision

1. **`loadEnvForBundler(definition, { file?, environment?, values? })` in `stitchkit/env/file`** is the one
   call a bundler's config makes. It loads the definition as a server does, refusing the environment before
   anything else; writes the declared values it read into `process.env` — the process the bundler and its
   server run in — and nothing undeclared; and returns `{ env, define }`. With `environment` given it reads
   that and writes nothing. `values` are declared variables the config computes itself, such as a build id
   from the commit: typed by the declared names, they win over the file and the process and are checked,
   written and bundled like them, so no `env:` block or hand-written `process.env` line remains.
2. **`define` is one entry: `process.env.STITCHKIT_BROWSER_ENV`, the browser values as JSON.** Next.js
   `compiler.define` writes the text in as a string; Vite, esbuild and `Bun.build` write it in as the object
   it spells. `load` reads both. It holds the browser and shared variables only, never a `fromPage` one.
3. **`load` takes no `client`.** In the browser it reads the bundled values; where nothing was bundled — a
   test that runs browser code with a document — it reads the runtime's `process.env`, and a missing browser
   variable then says that no bundler wrote the values in. On the server the bundled values, when present,
   win for a browser variable, as the written-out ones did, so the page and the server render agree.
4. **`readEnvFile(path, { required?, precedence? })` returns what `load({ file })` takes** —
   `{ values, precedence }` — with `required` `false` and `precedence` `'environment'` unless given. A
   relative path is still refused.

## Consequences

- A Next.js package is a declaration module, `export const env = definition.load()`, and in
  `next.config.ts` `const { define } = loadEnvForBundler(definition, { file: readEnvFile(rootFile) })` with
  `compiler: { define }`. The config imports the declaration, not the loading module, which would check the
  environment before the file's values reach the process.
- `process.env` is written in one place, by the config that owns the process, with declared names only —
  what each application did by hand with `readEnvFileFor` and `Object.assign`.
- Browser values are the build's values, as before: a value that belongs to the place the bundle runs in is
  still a `fromPage` variable.
- `client`, `readEnvFileFor`, `EnvFileForOptions`, `EnvBrowserNames` and `EnvLoadCommonOptions` are
  removed; `readEnvFile` changes its signature. Breaking, with a mechanical migration in the upgrade guide.

## Alternatives

- **Keep `client` beside the define.** Two ways to hand the browser its values, and the written-out one is
  exactly the repetition this removes.
- **Read the root `.env` in the loading module on the server.** The module is also in the browser bundle, so
  it would carry the file reader; and the bundler's own server would still lack the values its config read.
- **One `define` entry per variable.** It works for `process.env.NAME` written in application code, but
  the definition reads its values in one place, inside the package, and cannot name each expression.
