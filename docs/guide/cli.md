# CLI

The same contract and managed runtime tools that drive HTTP, MCP and agent
surfaces can also drive a command-line program. `createCli` composes their
commands with explicitly local binary commands in one router and help tree.
Managed commands — `myapp generate "a fox" --wait`,
`myapp models list --json | jq …` — run through the same validation, auth gate
and error model as every other managed surface (HTTP ≡ MCP ≡ agent ≡ CLI,
[ADR 0014](../decisions/0014-tool-http-parity.md)).

It exists for what the other three surfaces cannot do: a generation kicked off
with `Bash(run_in_background)` that notifies on exit, a `SKILL.md` that shells
out in one line, a pipeable terminal command.

## Installation and types

Install `stitchkit` and `zod` for a CLI. The public `stitchkit/cli` runtime and
declarations do not require `ai`, the MCP SDK or Bun globals. Node consumers can
use strict `NodeNext` resolution with `skipLibCheck: false` and ordinary Node
types; the package keeps its required dependencies separate from optional SDKs.

CLI runtime tools use the one runtime-tool declaration: identity, input and output
schemas, handler, and explicit CLI exposure. SDK presenters are the adapter's extension
of that declaration (the fourth type argument of `RuntimeToolDefinitionWithOutput`, or
`defineRuntimeTool` in `stitchkit/tools`), whose presenter types name the corresponding SDKs. A typed
definition returned by `defineRuntimeTool` or `createRuntimeToolFactory` can be
passed directly to both CLI and SDK mounts.

Keep transport-specific `present` on that typed SDK definition, rather than on
an inline object in `CliConfig.runtimeTools`. CLI never executes those presenters;
its neutral configuration does not validate SDK presentation. Native CLI command
presentation remains on `defineCliCommand({ present })` and retains its inferred
output type.

For a CLI-only managed tool, use the neutral generic construction contract to
infer the handler from its schemas:

```ts
import type { RuntimeToolDefinitionWithOutput } from 'stitchkit/cli'
import { z } from 'zod'

const input = z.object({ text: z.string() })
const output = z.object({ size: z.number() })
const measure = {
  name: 'measure', description: 'Measure text',
  identity: { serviceName: 'text', action: 'measure', method: 'POST' },
  expose: ['CLI'], input, output,
  handler: ({ input }) => ({ size: input.text.length }),
} satisfies RuntimeToolDefinitionWithOutput<typeof input, typeof output>
```

Pass `measure` to `runtimeTools`. `RuntimeToolDefinition`, the heterogeneous
registration type, accepts it unchanged, and types an inline handler written directly
in `runtimeTools` by the parsed object (use the construction type above to type the
input from the schema). Execute it through `createCli` or `createCliInvoker` so
validation remains on the canonical path.

## Exposure is opt-in

Unlike MCP and agent — where an endpoint with no `expose` is a tool by default —
**a method becomes a CLI command only when its `expose` lists `'CLI'`.** Adding
the CLI never silently turns your existing API tools into shell commands.

```ts
{ method: 'POST', path: '/', desc: 'Generate media', tool: { name: 'generate' },
  expose: ['CLI', 'MCP', 'AGENT'], input: GenerateInput, output: Generation }   // CLI + MCP + agent
{ method: 'GET', path: '/models', desc: 'List models', tool: { name: 'list_models' },
  expose: ['CLI'] }                                                             // CLI only
{ method: 'GET', path: '/search', desc: 'Search' }                              // HTTP + MCP + AGENT — NOT CLI
```

A fresh contract shows **zero** CLI commands until methods opt in — that is the
design, not a bug. A pathless runtime definition follows the same rule: it must
explicitly include `'CLI'` in `expose`; the undefined default remains
`['MCP', 'AGENT']`. The command name is the tool name — `tool.name` if set, else
a verb-aware name from the method + prefix (`list` → `list_widgets`, `get` →
`get_widget`), not a literal `prefix_key`.

## A minimal CLI

stitchkit ships no binary — you write the executable and point your app's `bin`
at it:

```ts
#!/usr/bin/env node
// src/cli.ts
import { createCli } from 'stitchkit/cli'
import { catalogService, generateService } from './services'

await createCli({
  name: 'myapp',
  version: '1.0.0',
  services: [catalogService, generateService],
  access: { gate: { beforeHandle: authHook } },
  resolveAuth: () => resolveToken(process.env.MYAPP_TOKEN), // lazy, at most once
})
```

`createCli({ signal })` and its wait loop honor an explicit caller
`AbortSignal`. StitchKit does not install a process-global SIGINT handler for
ordinary CLI programs: if desired, the application binds SIGINT to an
`AbortController` and passes its signal. Aborting wait stops polling only; it
does not cancel the underlying job.

`instructions` says how to work with the program as a whole: what to give with
every call, where to begin. `myapp --help` shows it above the commands, and the
help of one command points there. An agent that runs commands reads no MCP
instructions, so give both the same text:

```ts
const instructions = 'Sign every call with --as "<your name>". Start with `myapp today`.'
await createCli({ name: 'myapp', version: '1.0.0', instructions, commands })
```

```json
// package.json
{ "bin": { "myapp": "./dist/cli.js" } }
```

`stitchkit/cli` pulls in neither the MCP SDK nor `ai`, so a CLI binary needs no
MCP/agent peer dependencies.

## Pathless managed commands

Use `runtimeTools` when an application operation has no HTTP path but must keep
the canonical operation identity, context, lifecycle/RBAC, hooks and
introspection. It can share one definition with MCP and Agent while opting into
CLI explicitly:

```ts
import { createCli } from 'stitchkit/cli'
import { defineUploadTool } from 'stitchkit/tools'
import { z } from 'zod'

const uploadInput = defineUploadTool({
  name: 'upload_input',
  description: 'Upload one local input file',
  identity: { serviceName: 'jobs', action: 'uploadInput', scope: 'user' },
  output: z.object({ url: z.url() }),
  expose: ['MCP', 'AGENT', 'CLI'],
  upload: (path, context) => uploadFile(path, context.signal),
})

await createCli({
  name: 'myapp',
  version: '1.0.0',
  runtimeTools: [uploadInput],
  access: { gate: { beforeHandle: authHook } },
})
```

`services` and `runtimeTools` may each be static arrays or factories receiving
the resolved identity. A runtime-only CLI is valid; `stitchkit/cli` still pulls
in neither MCP nor AI peers. Contract/runtime name collisions and reserved
option fields fail through the same checks before managed dispatch.

## Native binary commands

Login, self-update, diagnostics, integration setup and shell completion belong
to the executable, not to HTTP/MCP/Agent. Define them with `defineCliCommand`:

```ts
import { createCli, defineCliCommand, readSecret, readSecretFile } from 'stitchkit/cli'
import { z } from 'zod'

const login = defineCliCommand({
  name: 'login',
  description: 'Store credentials for later managed commands',
  input: z.object({
    keyFile: z.string().optional().describe('Read token from a 0600 file instead of prompting'),
  }),
  output: z.object({ configured: z.boolean() }),
  handler: async ({ input }) => {
    // Never accept tokens as CLI arguments (--token): arguments end up in shell
    // history and process listings (`ps`). `readSecret` disables TTY echo and
    // restores terminal mode in `finally`, or reads piped stdin; `readSecretFile`
    // refuses symlinks, FIFOs, and any file readable by group or others (`chmod 600`).
    const token = input.keyFile
      ? readSecretFile(input.keyFile)
      : await readSecret({ prompt: 'API token: ' })
    await saveToken(token)
    return { configured: true }
  },
})

await createCli({
  name: 'myapp',
  version: '1.0.0',
  commands: [login],
  resolveAuth: loadStoredIdentity,
  services: (identity) => createRemoteServices(identity),
  access: { open: 'remote' },
})
```

For local daemons that issue a scoped program key only after interactive operator
consent over a `0600` Unix control socket, `defineLocalKeyInitCommand` pairs with
`createLocalConsentKeyIssuance` from `stitchkit/server`: it requests a key over the
local socket without retries, waits for the operator prompt, and writes the returned
key directly to the local profile file (`0600`) without printing the secret.

Native commands receive only typed `input`, parsed global `options` and the
configured stdout/stderr writers. They reuse help, argv/stdin parsing,
validation, dry-run, error envelopes and exit mapping, but deliberately have no
fake service/action/scope/method identity, lifecycle or tool hooks and never
appear in MCP/Agent manifests.

A command that prints until it is stopped writes with `stdoutWhileOpen`. It answers `false` when nobody reads the
output any more, because `head -1` closed the pipe or the program that started the command is gone:

```ts
const watch = defineCliCommand({
  name: 'watch',
  description: 'Print what happens until it is stopped',
  input: z.object({}),
  handler: async ({ stdoutWhileOpen }) => {
    for await (const event of events()) {
      if (!stdoutWhileOpen(`${JSON.stringify(event)}\n`)) return
    }
  },
})
```

`stdout` says nothing of that, and the command would go on alone. Only a write finds out that the reader is gone, so a
command that has nothing to print stays until its next line. A stream operation of a contract ends by itself in
the same way.

A native command with a declared output may also own its final terminal
presentation and successful process status. Both callbacks receive the exact
Zod output type and run only after output validation; help, dry-run and failed
validation never invoke them:

```ts
const doctor = defineCliCommand({
  name: 'doctor',
  description: 'Inspect local health',
  input: z.object({}),
  output: z.object({ status: z.enum(['ok', 'degraded']) }),
  handler: () => ({ status: 'degraded' }),
  present: ({ result, options }) =>
    options.json ? `${JSON.stringify(result)}\n` : `STATUS ${result.status}\n`,
  exitCode: (result) => result.status === 'degraded' ? 1 : 0,
})
```

`present` returns the exact stdout bytes, which StitchKit writes once. Without
it the canonical JSON output is unchanged. `exitCode` classifies a successfully
validated result and must return an integer in `0..255`; failed `ToolResult`
envelopes and the application-wide `exitCodes` mapping remain authoritative for
failures. A throwing or invalid exit-status callback becomes a normalized
`INTERNAL_SERVER_ERROR`. A throwing or non-string `present` preserves the validated
result on stdout and reports `CLI_PRESENTATION_FAILED` separately, as described
under [Aggregate views](#aggregate-views). Void native commands cannot declare
either callback.

### The same policy for a managed command

A command that comes from a contract or a runtime tool declares the same two
callbacks where the CLI is mounted — inside `CliConfig.commandSettings[name].result`.
A client and a server print nothing, so the policy belongs to the CLI, not to
the contract. `defineCliResult` types both callbacks against the operation's
output schema:

```ts
import { createCli, defineCliResult } from 'stitchkit/cli'

await createCli({
  name: 'myapp',
  version: '1.0.0',
  services: [recordService],
  access: { open: 'local-operator' },
  commandSettings: {
    lookup: {
      result: defineCliResult(LookupOutput, {
        present: ({ result, options }) =>
          options.json ? `${JSON.stringify(result)}\n` : `${result.location ?? 'not found'}\n`,
        exitCode: (result) => (result.found ? 0 : 1),
      }),
    },
  },
})
```

The guarantees are the native ones, because one function applies both: the
callbacks run only after the operation's output is validated, `present` is
called with and without `--json` — honouring it is the presenter's — and
returns the exact stdout bytes, a throwing `present` reports
`CLI_PRESENTATION_FAILED`, and a throwing or out-of-range `exitCode` becomes
`INTERNAL_SERVER_ERROR`.

The schema handed to `defineCliResult` is the command's own output schema — the
object the contract declares, or the item schema of a stream. A policy typed
against any other schema is a startup error, as is a key naming no managed
command or naming a native one.

The policy speaks for the command's own result only. An
[aggregate view](#aggregate-views) (`--table`, `--count-by`, …) answers a
different question, and after `--wait` the result is the polled command's, so
both print without the policy. `createCliInvoker` applies `exitCode` — the
in-process code equals the printed one — and never calls `present`.

`--version`, a selected native command and its command help run before
`resolveAuth`, services, context or runtime-tool factories. Top-level help is
also credential-free when managed surfaces are static. A dynamic factory must
resolve identity to discover its command names; its collisions are checked at
that resolution boundary. If eager global collision proof matters, keep the
surface static.

## Calling commands

```
<app> <command> [positional] [--flags]
```

Arguments are coerced to the contract schema's types — every argv token is a
string, the schema says what it should be:

| Zod field            | CLI                                            |
| -------------------- | ---------------------------------------------- |
| `z.string()`         | `--name "box"` or a positional                 |
| `z.number()`         | `--count 3` → `3`                              |
| `z.boolean()`        | `--active` (presence) / `--active false` / `--no-active` |
| `z.literal(1)` / `z.literal([1, 2])` | `--level 1` → `1`              |
| `z.literal(true)`    | `--enabled` / `--no-enabled`                    |
| `z.literal('007')`   | `--code 007` → `"007"`                          |
| `z.enum([...])`      | `--size large`                                 |
| `z.array(z.string())`| `--tag a --tag b` → `["a","b"]`                |
| `z.object({...})`    | `--opts '{"k":"v"}'` (JSON) or `--opts.k v`    |
| `z.record(z.string(), z.unknown())` | `--data '{"code":"007"}'` or `--data.code=007` → `"007"` |
| `.optional()` / `.default()` | not required                           |

An array option takes **one value per occurrence**, never a bare list after the flag.
Repeat it (`--tag a --tag b`) or assign the whole array (`--tag:='["a","b"]'`).
Without an explicit command `positionals` policy, combining any named array option
with bare positionals is refused before dispatch: schema-order inference could otherwise
assign the remaining array elements to unrelated fields. This includes short aliases,
dotted array leaves, whole-array JSON and tokens after `--`, regardless of token order.
Name the scalar fields too, or declare their exact positional destinations. An explicitly
declared trailing positional array is the variadic form described below.

Use the inline `:=` form to assign a whole JSON value without scalar coercion:

```bash
myapp upsert --productId:=null --count:=null
myapp upsert --productId null            # the literal string "null"
myapp upsert --productId:='"null"'        # the same string, written as JSON
```

`null` is accepted only when the unchanged command schema permits it. Omitting an
optional field leaves it absent; it does not imply `null`. The same syntax works
for application global options and dotted leaves (`--settings.note:=null`). A
JSON assignment supplies the whole field, so an array uses one assignment such as
`--tags:='["a","b"]'`; mixing it with repeated element flags or another assignment
is refused. Invalid JSON is a usage error before the handler runs. Framework
options such as `--json` retain their existing grammar. An exact declared field
name ending in `:` or `@` retains its existing inline spelling.

A long value can stand in a file. `@=` takes the text of the file, `:@=` takes JSON:

```bash
myapp page --source@=page.html
myapp page --options:@=options.json --tags@=first.txt --tags@=second.txt
myapp page --author @anna                 # the text "@anna": the mark stands in the name
```

The value is all of the text, the newline at the end included, and it is read as if it
had been written on the line. The path is relative to the current folder, and one that begins
with `~/` to your home folder, which a shell does not put there inside a word. A file that is
missing, is not UTF-8 or is larger than 16 MiB is a usage error before the handler runs, and
the error does not quote the text. It works for every command, for application global options
and for dotted leaves (`--options.note@=note.txt`).

Primitive literals use the same coercion through optional, nullable and default wrappers and as
array elements. A literal set whose members have different primitive types stays lexical because
argv has no type tag: for `z.literal([7, '007'])`, `--value 007` remains the string `"007"` rather
than being guessed as the number `7`. The unchanged Zod schema makes the final admission decision.
Object and record JSON keeps the same behavior when a CLI discovers a tool through MCP. Restored
`propertyNames`, `minProperties` and `maxProperties` constraints still run before dispatch; CLI
coercion does not execute application transforms.

A dotted leaf follows the leaf schema, including through optional/nullable wrappers and restored
MCP object guards. A declared number or boolean is coerced; a string stays byte-for-byte lexical.
For a free `z.record(z.string(), z.unknown())`, argv provides no JSON type tag, so the dotted
value also stays a string: `007`, `+007`, `1e3`, `true` and `false` keep those spellings.
Use the whole-object JSON form when a free record value must be a JSON number or boolean. This
avoids silently changing identifiers while keeping `z.record(..., z.number())` and
`z.record(..., z.boolean())` explicitly typed.

After a bare boolean flag, the next token is its value when it is exactly
`true` or `false` — `--active false` turns it off, as it reads. Any other word
there stays a positional, and `--` makes a literal `false` one too. The same
holds for a short alias, a framework flag such as `--json false` and an
application option.

Only the next token in the original invocation can supply a framework flag's
boolean value. For example, `app --dry-run inspect false` previews `inspect`
with the positional string `false`. If the app declares a `--profile` option,
`app inspect --dry-run --profile demo false` does the same. To execute the
command with dry-run explicitly disabled, use `app inspect --dry-run false`.

`--dry-run` prints the arguments that were read. A native command that knows what it
would do answers with its own plan: `dryRun` runs instead of `handler`, and its answer
has the same `output`, `present` and `exitCode`.

```ts
const push = defineCliCommand({
  name: 'push',
  description: 'Send the pages of a folder',
  input: z.object({ folder: z.string() }),
  output: z.object({ sent: z.array(z.string()), applied: z.boolean() }),
  handler: async ({ input }) => ({ sent: await send(await changed(input.folder)), applied: true }),
  dryRun: async ({ input }) => ({ sent: await changed(input.folder), applied: false }),
})
```
On a named command, `--schema false` and `--help false` also allow execution.
At the top level, `app --help false` searches the command list for `false`.

Every declared non-array option is single-use, including framework and
application globals. Bare, separate-value, inline, negative and short-alias
forms of a command option count as the same name: `--active=false --active`,
`--active false --no-active` and `-f --active` are argument errors even when
the values agree. Duplicates are refused before command execution. Array
options accumulate across long and short forms; unknown non-dotted passthrough
options retain their raw-list grammar. Tokens after `--` are literal data.
Command `--help` and `-h` keep their diagnostic precedence over malformed
operation arguments; application globals are validated before routing. Help is a
request, not a setting, so repeating it in any spelling (`-h -h`, `-h --help`) asks once
and never errors.

Without presentation configuration, positional arguments fill non-boolean
fields in declaration order, so `myapp generate "a fox"` is
`--prompt "a fox"`. A piped value fills the first required unset field:
`echo "a fox" | myapp generate`.

Automatic stdin routing skips TTYs and waits at most **250 ms for the first byte**.
An empty open pipe or EOF without data leaves the field unset, so normal schema
validation reports the missing field instead of waiting indefinitely. Once any
byte arrives, the reader collects the entire stream until EOF, including chunks
separated by long pauses; it decodes UTF-8 after collecting all bytes and trims
surrounding whitespace. Read errors or a close before EOF fail the invocation.
Explicit arguments and commands without required unset fields never read stdin.

A producer that takes longer than 250 ms to start must supply its value as an
argument (for example, `myapp generate --prompt "$(slow-producer)"`) or the
application must provide an explicit `CliConfig.stdin` reader that waits for it.
That hook is not wrapped in the availability timeout. `-` remains literal data,
not a special stdin marker. JSONL stream/batch commands own their input and wait
for lines as usual; MCP/serve and long-running handlers have no new deadline.

A token is an option only when it is a long form (`--name`, `--name=value`,
`--`) or `-` followed by a letter. Anything else that starts with `-` is data:
`myapp note a "- item"` fills a positional, and after an option that expects a
value the next token is that value — `--grep -foo`, `--count -5`. The next
token is refused as a value only when it is itself an option, so `--grep --json`
still reports that `--grep` requires a value. A value that cannot be read as
its field's type is refused naming the flag and what was typed:
`--tail expects a whole number, got "abc"`.

For a stable shell grammar, declare the default command, short aliases and the
exact positional fields on `createCli`:

```ts
await createCli({
  name: 'myapp',
  version: '1.0.0',
  services,
  access: { gate: { beforeHandle: authHook } },
  commands: [doctor],
  defaultCommand: 'logs',
  commandSettings: {
    logs: {
      aliases: { f: 'follow', n: 'lines' },
      positionals: ['target'],       // `lines` is option-only
    },
    doctor: {
      positionals: [],               // no argv positionals
    },
  },
})
```

Now `myapp`, `myapp --json` and `myapp logs --json` select `logs`;
`myapp -f -n 100 --target api` maps to
`logs --follow --lines 100 --target api`. A leading non-option token remains an
explicit command so typos stay loud rather than becoming ambiguous default
positionals; use an explicit `myapp logs api` when passing positionals. Leading
framework globals may precede that explicit command. Top-level `--help`, `-h`
and `--version` never execute the default, and top-level help marks it.

Aliases are command-local, one ASCII letter and validated against the resolved
command schema. `-f` / `-f=false` / `-f false` are boolean forms; values accept `-n 100` and
`-n=100`. Arrays accumulate across short and long forms. `-h` is reserved,
bundles such as `-fn`, attached values such as `-n100`, `--no-f` and unknown
short flags are rejected. Canonical `--no-follow` remains available.

For commands of a server that you do not name one by one, `'required-first'` takes every field that
is not a boolean, the required ones before the others:

```ts
commandSettings: Object.fromEntries(tools.map(({ name }) => [name, { positionals: 'required-first' }]))
```

A command with `projectId?`, `siteId` and `command` is then `myapp run <siteId> <command> [projectId]`.
Without a setting the fields keep the order of the schema, so the first word would go to `projectId`.
An entry point that reads a line itself gives the same word to `parseCliArgs`: `{ positionals: 'required-first' }`.
The order is read when the command is used, and mounting hundreds of them builds no schema.

### A trailing list

When the LAST declared positional is an array field, it takes every remaining
token, each coerced by the array's element type:

```ts
commandSettings: { handoff: { positionals: ['to', 'files'] } }   // files: z.array(z.string())
```

```
myapp handoff proj a.md b.md     → { to: 'proj', files: ['a.md', 'b.md'] }
myapp handoff proj a.md          → { to: 'proj', files: ['a.md'] }
```

One token is a one-element list, not a scalar, so the parsed shape never depends
on how many a caller happened to pass. Command help marks it:
`Usage: myapp handoff <to> <files...>`. The flag form still works
(`--files '["a.md","b.md"]'`, or a repeated `--files`) — but passing both forms
in one call is an argument error rather than a silent merge.

Only the trailing position is variadic. An array declared anywhere else in the
list keeps taking exactly one token (a JSON array), and its help stays `<tags>`,
so the usage line always says which field is the list.

`positionals` replaces automatic schema-order selection only for the named
command. An empty array disables argv positionals. Fields remain available as
long/short options and stdin still fills the first required unset field with the
same schema-aware coercion. Unknown, duplicate or boolean targets and a required
positional after an optional/default positional fail when that command surface
resolves. Native dispatch retains its lazy credential-free boundary; dynamic
managed policies validate when their identity-dependent surface resolves.

The advertised schema is never mutated — a CLI call validates against the exact
same Zod schema an HTTP or MCP call does.

## Global flags

Framework options can precede an explicit command even when the CLI has no
default command. In every CLI profile — static, native or managed factory —
`myapp --quiet item_list --json` and `myapp item_list --quiet --json` produce
the same output. Keep an option's value next to it, as in
`myapp --sort date item_list`. Place `--help` before the command name to filter
the command list or after the name to show that command's help. A command's own
option goes after its name: without a default command, `myapp --verbose inspect`
is a usage error (exit 2) that says so, the same answer `routeCliArgv` returns as
`error`.

Shell command names cannot be option-shaped (`-x`, `--custom`), use a framework
option spelling such as `--quiet`, `--sort` or `--json=false`, the separator `--`, or a built-in help or version
token. Static CLI declarations are checked before dispatch. Names supplied by
a managed factory are checked when that factory is resolved.

Native and managed commands alike accept leading framework options in any CLI
profile, including a CLI with a managed factory and no default command —
`myapp --quiet whoami` and `myapp whoami --quiet` both resolve the native
command offline without loading credentials. Do not separate a bare boolean
framework flag from a trailing `true` or `false` token with a command name or
application option (`myapp --dry-run inspect false` exits with code 2); write
`myapp --dry-run=true inspect false`, `myapp inspect --dry-run=true false`, or
`myapp inspect --dry-run -- false` instead.

| Flag                  | Effect                                                     |
| --------------------- | ---------------------------------------------------------- |
| `--json`              | Compact success/error JSON records for scripts             |
| `--wait`              | Block-poll an async result to a terminal state             |
| `--wait-timeout <s>`  | Override the `--wait` timeout                              |
| `--output-dir <dir>`  | Save the files a result names or carries into a directory  |
| `--quiet`             | Suppress non-essential stderr output                       |
| `--dry-run`           | Print the resolved call, or the command's own plan, without executing |
| `--schema`            | One JSON line: the JSON Schema of a command's input and output |
| `--help`, `-h`        | Usage — top-level or per-command flag table                |
| `--help <text>`       | List only the commands matching a substring                |
| `--count-by <field>`  | Count records per distinct value — see [Aggregate views](#aggregate-views) |
| `--sum <f> [--by <g>]`| Total a numeric field, optionally grouped                  |
| `--sort <field>`      | Order records by a field, largest first                    |
| `--ascending`         | Flip `--sort` to smallest first                            |
| `--top <n>`           | Keep the n leading entries of the view asked for           |
| `--table <a,b>`       | Render named fields as an aligned table                    |

stdout carries the result; structured errors and progress go to stderr. With
`--json`, a success or structured failure is exactly one compact,
newline-terminated JSON record on its respective stream, a refused line included;
progress remains ordinary stderr text. This keeps stdout pipeable and
`2>/dev/null` clean. The process exit code carries the error class (`0` ok,
`VALIDATION_ERROR → 1`, `UNAUTHORIZED → 2`, `FORBIDDEN → 3`, `NOT_FOUND → 4`,
`UNKNOWN_OPERATION → 4`, `TIMEOUT → 7`, `STREAM_LIFETIME_EXCEEDED → 7`,
`CLI_PRESENTATION_FAILED → 8`,
…) — override per app with `exitCodes`.

### A name the CLI does not know

An unknown option or command is refused with the next step. Nothing is corrected or
run, and the exit code is `2` for an option and `4` for a command:

```text
$ myapp messages x --topic 5
Unknown option "--topic". Did you mean "--topicId"? The whole call is "myapp messages --channel <value>". Run "myapp messages --help" for its options.
$ myapp messages --chat 1
Unknown option "--chat". The whole call is "myapp messages --channel <value>". Run "myapp messages --help" for its options.
$ myapp mesages
Unknown command "mesages". Did you mean "messages"? Run "myapp --help" for the command list.
```

A name is offered only when it is really alike: one begins the other, or there is at
most one typo in every three letters. The call that follows holds every option the
command requires, and a command that requires none shows no call. An object is written
`--filter:=<JSON>`. A command discovered from a server answers the same way.

With `--json` the hint is a field of its own, and so are the names, the required options and the call:

```json
{"error":"BAD_REQUEST","retryable":false,"details":{"message":"Unknown option \"--topic\"","didYouMean":["--topicId"],"required":["--channel"],"call":"myapp messages --channel <value>"},"_hint":"Did you mean \"--topicId\"? The whole call is \"myapp messages --channel <value>\". Run \"myapp messages --help\" for its options."}
```

No value that was typed is repeated, also not in the call. `createCliInvoker` answers an
unknown command with the nearest one in `error.hint`.

### The schema of a command — `--schema`

`myapp <command> --schema` prints one line of JSON and exits `0` without
validating arguments or calling anything:

```json
{"command":"lookup","input":{"type":"object","properties":{"name":{"type":"string"}},"required":["name"]},"output":{"type":"object","properties":{"found":{"type":"boolean"}},"required":["found"]}}
```

`input` is the schema the command's arguments are read by — the one `--help`
renders — and `output` is the JSON Schema of the result, both derived from the
operation's Zod schemas and both in JSON Schema draft-07, so a script or another
program can hold a command to its schema without a copy. A command without a
declared output carries no `output`; a
[stream command](#a-contract-stream-as-a-command) carries `item` instead.
Managed and native commands answer alike. Like `--help`, the answer needs no
identity when the managed surface is static; a surface built by a
`services` or `runtimeTools` function resolves identity first to learn its
commands. `schema` is a reserved option name: a command field called `schema`
is a startup error for a contract command and makes a runtime-catalogue command
unavailable, like every other reserved name.

### A narrower question than "all of them"

On a discovered surface `--help` is the only way to learn what exists, and that
can be two hundred commands. At that size the list stops being an answer: it
scrolls past a person and costs an agent the same context an unfiltered result
would. So there is a question between "one command" and "all of them":

```bash
myapp --help broadcast     # also: -h broadcast · help broadcast · --help=broadcast
```

```
Commands matching "broadcast" (3 of 205):
  broadcast_send    Send a broadcast to every subscriber
  broadcast_cancel  Stop a running broadcast
  announce_publish  Publish an announcement as a broadcast
```

The description is searched as well as the name, because the word someone knows
is often in the sentence rather than the name — `announce_publish` above is
matched that way. The count says what was left out.

**No match is an exit code**, not an empty success: `0` over an empty list reads
as "there are none", which is a different statement from "none of these". It
exits with whatever `NOT_FOUND` maps to (`4` by default). Bare `--help` is
unchanged, and `--help=false` still means what it always did — the reserved
boolean's negation — so one value never carries two meanings.

## Application global options

`--json` and friends above are the framework's. An application usually has
globals of its own — which identity key to use, which checkout a call speaks
for, which profile — and they belong to no single operation:

```ts
await createCli({
  name: 'myapp',
  version: '1.0.0',
  globalOptions: z.object({
    caller: z.string().optional().describe('Identity key file'),
    root: z.string().optional().describe('Checkout the call speaks for'),
  }),
  resolveAuth: (globals) => loadIdentity(globals.caller),
  context: (auth, globals) => ({ auth, root: globals.root }),
  runtimeTools: (auth) => catalogFor(auth),
  access: { gate: { beforeHandle: authHook } },
})
```

```
myapp --root /srv/app handoff_read --handoffId u
myapp handoff_read --root /srv/app --handoffId u   # the same call
```

These flags are lifted out of argv wherever they stand — before or after the
command name — validated against the declared schema, and kept out of every
operation's arguments: `handoff_read` above receives `{ handoffId: 'u' }` and
nothing else. The values reach `resolveAuth(globals)`, `context(auth, globals)`
and a native command's `globals`. An invalid value is an argument error naming
the flag. An application global that collides with a framework option is refused
at startup. Field collisions in authored commands are configuration errors;
runtime catalogue entries are isolated as described below. Past a bare
`--` every token is a literal, so a positional value that reads like a global
survives intact.

Both help levels list them under `Application options:`.

### Parsing argv yourself

An entry point that needs the globals or the command before `createCli` runs —
to pick a profile, or to decide whether to discover a catalogue — reads the line
with the same grammar through the public projections. Each answers what
`createCli` answers: the same refusal, the same arguments, the same exit code.

```ts
import { CliArgumentError, extractCliGlobalOptions, parseCliArgs, routeCliArgv } from 'stitchkit/cli'

try {
  const lifted = extractCliGlobalOptions(argv, GlobalsSchema)
  if (lifted.error !== undefined) return refuse(lifted.error.message) // exit 2, nothing ran
  const route = routeCliArgv(lifted.argv, { separatedBefore: lifted.separatedBefore })
  if (route.error !== undefined) return refuse(route.error) // exit 2, nothing ran
  if (route.command === undefined || route.topLevelHelp) return showHelp()
  const parsed = parseCliArgs(route.commandArgv, inputFor(route.command), {
    separatedBefore: route.separatedBefore,
  })
  if (parsed.options.help) return showCommandHelp(route.command)
  if (parsed.options.schema) return showSchema(route.command)
  const result = await invoker.invoke(route.command, parsed.toolArgs)
} catch (error) {
  if (!(error instanceof CliArgumentError)) throw error
  return refuse(error.message) // exit 2
}
```

`separatedBefore` is how a boundary survives the lift: in
`inspect --verbose --profile demo false` the word `false` was never the value of
`--verbose`, so it stays the positional it was. A `--` before the command stays in
the lifted argv and the route refuses it; a line answered by help, `--version` or
`--schema` reports no global's error; the route refuses in `error` every line
`createCli` refuses before a command runs (a repeated or malformed framework option
included); `parseCliArgs` answers help and `--schema` before arguments it cannot read
(`inspect --verbose=maybe --help` asks for help, with empty `toolArgs`); a pure boolean
written `--verbose=maybe` is otherwise a `CliArgumentError`; and a name no command
answers to is `UNKNOWN_OPERATION` (exit `4`) on both `createCli` and `createCliInvoker`.
`unknownOption` of a `CliArgumentError` is the name of an option the command does not have, and
`reason` is the message without the value it quotes, for a log or a screen that must not have it.

## When one runtime command cannot be represented in argv

A `runtimeTools` catalogue can change independently of the CLI application. An
entry whose input declares a framework option such as `json`, or a field shadowed
by an application global such as `caller`, cannot receive that field through argv.
Only that entry becomes unavailable. Other commands still run, and top-level,
filtered and command-specific help retain the entry and its full reason:

```text
  inspect  Inspect an operation [unavailable]
    Unavailable: [stitchkit] CLI command "inspect" declares field(s) shadowed by application global options: caller
```

Calling it returns `CLI_COMMAND_UNAVAILABLE`, `retryable: false`, and the same
reason in `details.message` on stderr; the default exit code is 1. `--json`
compacts the error as usual; `exitCodes` and `errorHint` apply. The refusal precedes
command argument parsing, stdin, context, hooks and the handler; `--dry-run` cannot
turn it into success. A known unavailable `--wait` target returns the same refusal;
an unknown target answers `UNKNOWN_OPERATION`.

This isolates only reserved/global **field** conflicts in `runtimeTools`.
Native commands and contract-defined `services` still fail at startup for those
conflicts. Duplicate or reserved command names and invalid local aliases,
positionals or passthrough policies remain configuration errors for every entry.
`createCliInvoker` receives globals and command input separately and has no argv
projection, so its own `caller` or `json` input stays callable without renaming.
See [ADR 0273](../decisions/0273-a-runtime-cli-field-conflict-is-one-commands-unavailability.md).

## When the managed surface cannot resolve

A CLI whose commands come from a running server declares them with a factory,
and that factory needs an identity. When `resolveAuth` fails — the server is
down, the key file is missing — the commands it would have named are unknown to
the CLI, but the native ones are not:

```
$ myapp --help
myapp 1.0.0
...
Commands:
  serve  Run the server

Managed commands are unavailable: UNREACHABLE: socket closed
```

Help still lists what does not depend on identity and says, in one line, why the
rest is missing. Calling a name the CLI cannot resolve answers with that same
refusal and the exit code its error class declares through `exitCodes` — never
`Unknown command`, which would claim the name does not exist when the truth is
that it could not be looked up. A native command and its help still run: they
never needed an identity. Identity is still resolved at most once per
invocation, failure included.

Per-command help derives the positional form from the same resolved policy as
the argv parser. For example, a required `action` and optional `profile` render as
`Usage: myapp skill <action> [profile] [--flags]`; the argument table also shows
`<action> | --action` and `[profile] | --profile`. Boolean fields remain flags.
Declared aliases render beside their canonical options, for example
`-n, --lines`.

The argument table and `Application options:` show bounds from their JSON Schema,
for example `<integer> [>=1, <=50]`, `<string> [length >=1, length <=12]`, and
`<value> [items >=2, items <=4]`. Numeric `>` and `<` are exclusive, while `>=`
and `<=` include the endpoint; a zero limit is displayed too. Only limits the
schema declares are shown: the safe-integer range every `z.int()` carries is the
type, not a bound, so a bare integer prints `<integer>`, `.min(1)` prints `>=1` and
`.positive()` prints `>0`. Unbounded fields keep just their type and description. Bounds on an array's items are not bounds
on the array itself.

A string says what shape it must have, before its bounds. A format JSON Schema
defines is said by name — `<string> [uuid]`, `[email]`, `[uri]`, `[date-time]` —
and the expression it is checked with is not printed. Any other shape is said
by its pattern between slashes, `<string> [pattern /^[a-z]+$/, length >=2]`, and
by its format's name only when the schema carries no pattern. A named format
keeps its name with a pattern beside it — `z.uuid().regex(…)`, or a discovered
server's `"format": "uuid"` with its own `"pattern"` — and prints `[uuid]`. A
discovered argument prints the format its server declared, whichever it is:
`[time]`, `[uri-reference]`, `[idn-email]`. A string that composes two patterns
under no standard format prints both under `all of:`.

Composed schemas retain their meaning: `any of:` and `one of:` separate
alternative branches with `|`, while `all of:` joins constraints with `&`.
For example, a nullable bounded string renders
`<value> [any of: string [length >=1] | null]`. These labels describe the input;
the same contract schema still validates the call.

## `--wait` — background-friendly generation

`--wait` polls an async result until it is done. It is generic — the core knows
nothing about "generations": you say how to read the poll target, which command
to re-call and when it is done.

```ts
await createCli({
  name: 'myapp',
  version: '1.0.0',
  services,
  access: { gate: { beforeHandle: authHook } },
  commandSettings: {
    generate: {
      wait: {
        tool: 'get_generation',
        poll: (r) => (isRecord(r) && typeof r.id === 'string' ? { id: r.id } : null),
        done: (r) => isRecord(r) && ['COMPLETED', 'FAILED'].includes(String(r.status)),
        failed: (r) => isRecord(r) && r.status === 'FAILED',
      },
    },
  },
})
```

`failed` is optional. When it matches either the initial result or a later poll,
polling stops and the CLI emits `WAIT_FAILED` on stderr with a non-zero exit;
the terminal payload is retained under `details.result`. `failed` is checked
before `done`, so overlapping predicates fail closed. A failed poll tool call
keeps its own error code, and an elapsed deadline remains `TIMEOUT`.

```bash
# foreground
myapp generate "a fox" --wait --output-dir ./out

# background — frees the agent; a notification fires on exit
myapp generate "a fox" --wait --json > result.json &
```

### Saving result media

`--output-dir <dir>` saves the files a successful result carries, as one batch in one
directory: the blocks of the result's top-level `content` array that hold a file inline, and
the `{ url, name }` files the optional `download(result)` callback names. Inline files need
no callback — a `defineViewFileTool` result, or a file returned through an MCP client
connection, is saved as it arrives. URL files keep their SSRF checks, redirect checks and
fetch deadlines.

Three kinds of block hold a file, and the file may be of any type:

| Block | Bytes | File name |
| --- | --- | --- |
| `image`, `audio` (`McpMediaContentSchema`) | standard base64 in `data` | `_meta['stitchkit/fileName']` |
| `resource` with `blob` — a PDF, a spreadsheet, an archive | standard base64 in `resource.blob` | last path segment of `resource.uri` |
| `resource` with `text` — CSV, Markdown, JSON | `resource.text` as UTF-8 | last path segment of `resource.uri` |

A part of `content` is saved only when it matches one of these shapes. Any other part — a
rich-text node that also calls itself `image`, a `resource` without content — is the result's
own data and is left alone.

**Names.** A name is reduced to its basename, like a URL download name;
`defineViewFileTool` and `mountViewFile` set a media block's `_meta['stitchkit/fileName']`
(`MCP_FILE_NAME_META_KEY`) to the file name of the source. A block that names no file
is `<type>-<sha256-of-its-bytes><extension>`: known media types supply the extension and
the rest use `.bin`. A name is written once per batch. The same bytes under the same name
are one file; different bytes under a name the batch already wrote fail that file, and the
first one stays.

**Bytes.** Padded and unpadded canonical base64 are accepted; anything else fails that file
alone. `maxDownloadBytes` — a positive safe integer, checked when the CLI is created —
limits each URL file and each inline file by its decoded or UTF-8 size (default 100 MB). The
size is checked before the bytes are allocated, and inline files are decoded and written one
at a time.

**Output.** `saved <path> (<size>KB)` goes to stderr; `--quiet` suppresses those lines and
keeps errors. On stdout each saved inline block is replaced by a link to its file, so the
bytes are not printed a second time:

```json
{
  "type": "resource_link",
  "uri": "file:///work/out/shot.png",
  "name": "shot.png",
  "mimeType": "image/png",
  "size": 48213
}
```

The link carries `mimeType` when the block declared one. A block that could not be saved
keeps its bytes, so nothing the operation returned is lost;
the other files of the batch are still saved and the exit is `1`. A result policy
(`results`) receives the operation's own result, not the linked one. Without `--output-dir`,
an inline result is ordinary JSON.

**Nothing to save.** A result that carries no files is not an error. The command prints and
exits exactly as it does without the flag — views and result policies included — and stderr
says `--output-dir: the result carries no files to save` unless `--quiet` is given. A failed
operation keeps its own error and exit code. Help, schema inspection and dry-run do not
execute the operation.

### Download filesystem boundary

`--output-dir` resolves the explicitly configured root once before fetching or decoding and pins that
one directory for the whole batch. An initial root alias (including a symbolic link) selects
its canonical directory; missing components are created through pinned parents. The root
capability continues to name the same directory if another actor renames it or replaces its
pathname. The original spelling printed in `saved` is a display path, not a re-open of the root.

Each media name becomes a direct child. URL and inline files atomically replace an existing file,
symbolic link (including a dangling link), or hard link without changing the inode a link
points to. An existing directory refuses replacement. Ordinary files retain their permission
bits; new files use `0666 & ~umask`. Replacing writes a new file beside the old one, so it needs
write permission on the directory, gives the file to the process user, replaces a read-only
file, and refuses a bind-mounted one. Symlinks inside a contained parent path are never followed.
The successful operation's JSON remains on stdout when a download fails; per-file diagnostics
go to stderr and any failed file makes the exit non-zero. Already saved files remain saved.

This filesystem protection supports Linux and macOS. On Linux it uses directory descriptors;
on macOS it uses the packaged native backend. A bundled or compiled macOS CLI must use
[`createNativePackaging`](./native-io.md) from `stitchkit/files/packaging` at build
time. Missing native support and unsupported platforms, including Windows, refuse the download;
CLI commands without downloads continue to work. There is no weaker path-based fallback.

## Aggregate views

The CLI's audience is agents, scripts and `jq`, so output is JSON. That settles
the *encoding*; it does not settle whether the answer to "how many items per
status" should be every item. Measured on a live server, one ordinary question:

| call | characters returned |
|---|---|
| the listing (98 records) | 34 750 |
| `--count-by status` | ~90 |

An agent pays for every one of those characters in its context window, and `|
jq` does not help: the bytes have been read into the conversation by the time
`jq` sees them. So the aggregate is computed on the result, before anything is
written.

```bash
myapp item_list --count-by status          # { "active": 33, "idle": 33, "stopped": 32 }
myapp item_list --count-by status --top 2  # the two largest groups
myapp item_list --sum messages             # 4753
myapp item_list --sum messages --by status # one total per status
myapp item_list --top 5 --by status        # same view, written the other way round
myapp item_list --table id,status          # the one human-facing shape
```

Two words, one each: **`--by` groups, `--sort` orders.** That leaves `--top` a
single meaning everywhere — *the n leading entries of the view you asked for* —
so the question a CLI actually gets asked composes out of the parts:

```bash
myapp item_list --top 5 --sort messages --table id,messages   # the five biggest, as a table
myapp item_list --sort messages --top 5 --json                # the same five, as records
myapp item_list --sort name --ascending                       # ordered the other way
```

Groups come back largest first for the same reason, in the printed bytes even when a key looks
like a number; a reader that parses them into a JavaScript object reorders such keys itself.
A string equal to `null` or `(absent)` is quoted, so it stays apart from the missing value. A record that carries no
value for the sort field sorts **last in both directions**: it is not the
smallest, it is not on the scale at all, and letting it lead an ascending list
would answer a question nobody asked.

Rules worth knowing before you rely on them:

- **A field no record carries in a nonempty collection is a presentation error.** A group of zero
  over a misspelled field is indistinguishable from a true empty answer, and the
  caller reads it as data. The message names the fields that *are* there.
  Plain and dotted field paths read own properties only at every segment; inherited
  properties are not record data. Own keys named `constructor`, `prototype` or `toString`
  are ordinary fields.
- **An empty collection is a successful answer.** Count and grouped sums return `{}`,
  an ungrouped sum returns `0`, and sorted records return `[]`. Tables keep their header
  and separator without data rows. This applies both to a direct `[]` and to the single
  array field of an envelope such as `{ items: [], total: 0 }`. With no records, field
  presence cannot be checked, so a misspelled field answers empty too; malformed paths, unsafe
  `__proto__` segments and a field of the envelope itself (`--sum total` here) still refuse.
- **An aggregate needs a collection** — the result itself when it is an array,
  or the single array field of a result object. An aggregate over a scalar, or
  over an object with two array fields, is refused rather than guessed.
- **Without a view flag the output is byte-for-byte what it was.** The flags are
  reserved CLI behaviour like `--json`; they never reach a tool argument.
- **Ordering and grouping do not mix.** `--sort` with `--by`, `--count-by` or
  `--sum` is refused rather than given a second meaning.

A failed call still reports its own error and exit code. An aggregate over an
error is not an answer to the question that was asked.

If the command succeeds but its requested view cannot be built, the CLI writes a
structured `CLI_PRESENTATION_FAILED` diagnostic to stderr and exits with `8`,
configurable through `exitCodes`. Its `details.operationSucceeded: true` and
`retryable: false` distinguish a presentation refusal from a failed operation;
`details.cause` preserves the safe reason, such as the misspelled field and the
fields that are there. Domain retry hints are not appended to this diagnostic.

What reaches stdout depends on whether the command can be called again for its answer,
and `details.resultOnStdout` states which case occurred:

| Command | stdout | Recover the answer by |
|---|---|---|
| has an effect | the complete original result in the normal JSON format (`--json` still selects compact output) | reading stdout — never by repeating the mutation |
| only reads | nothing | repeating the command with a corrected view |

A managed command only reads by the single canonical `isReadOnlyOperation` rule
shared with MCP `readOnlyHint` and HTTP client network-failure replay
([MCP & agents → `readOnlyHint`](./mcp-and-agents.md#saying-which-tools-only-read--readonlyhint),
[Client → calls that never got an answer](./client.md#calls-that-never-got-an-answer)):
`effect: 'write'` or `destructiveHint: true` is never a read; otherwise an
explicit `annotations.readOnlyHint` decides in either direction; otherwise
`effect: 'read'` is a read; otherwise `GET`/`HEAD` defaults to a read.
`readOnlyHint: false`, `effect: 'write'`, or `destructiveHint: true` keeps the
result on stdout. A native `defineCliCommand` says it with `effect: 'read'`; without it a
failed `present` keeps the validated result on stdout.

A CLI that mounts a server's tools through `defineMcpClientConnection` never sees the
method or contract `effect` — every MCP call is a `POST` — so it reads the `readOnlyHint`
the server publishes. A StitchKit server publishes it for every repeatable read by the
rule above ([MCP → `readOnlyHint`](./mcp-and-agents.md#saying-which-tools-only-read--readonlyhint)),
so the same command behaves the same over the contract and over MCP. The hint is the
server's word: a server that labels a write as read-only makes the CLI withhold that
write's result on a refused view, and repeating the command repeats the effect.

CLI argument errors detected before execution still exit with `2`
and have no successful result to preserve.

## Tell the environment what a command did — `STITCHKIT_STEPS`

An agent runs commands in a shell: in a loop, in the background, with the answer sent to a
file. From the text of the shell call nobody can tell what was done. So the environment that
started the agent names a file, and every command of a StitchKit CLI adds two lines of JSON to
it, one as it starts and one as it ends:

```json
{"id":"…","at":"2026-12-26T09:00:00.000Z","state":"running","program":"shop-bot","title":"Shop bot","operation":"bot_stats","name":{"en":"Bot statistics"},"reads":true,"place":"@shop","pid":812,"parent":811}
{"id":"…","at":"2026-12-26T09:00:01.100Z","state":"succeeded","code":null,"durationMs":1100,"place":"@shop","main":2849}
```

`STITCHKIT_STEPS` is the absolute path of that file. Without it nothing is written. A line that
cannot be written is lost and the command does not notice: its answer, its exit code and its
stderr are the same. A symbolic link and anything that is no regular file is not written to.

With `NODE_ENV=test` nothing is written either. An agent runs the tests of a project in the same
shell, and the commands in them are not what it did. `bun test` sets the variable, and the commands
of a test inherit it. A test of the steps themselves runs its command without `NODE_ENV`.

### Describe what a person may see

Without a description a step has the program, the command, the state and the time, and nothing
of the arguments or of the answer. `shown` names what may be seen:

```ts
const contract = defineContract({ prefix: 'bots' }, {
  stats: {
    method: 'GET',
    path: '/:botId',
    desc: 'Statistics of one bot',
    output: z.object({ users: z.object({ total: z.number(), active: z.number() }) }),
    tool: {
      name: 'bot_stats',
      shown: {
        name: { en: 'Bot statistics', de: 'Bot-Statistik' },
        place: '{input.botId}',
        main: '{output.users.total}',
        result: {
          kind: 'numbers',
          items: [
            { name: { en: 'People' }, value: '{output.users.total}' },
            { name: { en: 'Active' }, value: '{output.users.active}' },
          ],
        },
      },
    },
  },
})
```

`effect` of `shown` is for an operation that is a `write` and a read for a person, such as one that
marks a document as read. The step says `reads` by it, and it gives no permission.

`defineRuntimeTool` and `defineCliCommand` take the same `shown`. `title` of `createCli` is the
name of the program for a person. `effect` of `defineCliCommand` says whether the command only
reads; `reads` is absent from the step when nothing says it.

A command that keeps a server running says so, and is no step:

```ts
defineCliCommand({ name: 'mcp', description: 'Answer an agent over MCP', input: z.object({}), serves: true, handler: serveMcp })
```

The environment of an agent starts such a command itself and keeps it for a whole session. A program
that calls `startCliStep` leaves the call out there.

`name` is one wording or one per language, and `place` is a text. Every other value has four forms:

| Form | The step has |
|---|---|
| `'{output.users.total}'`, `'{output.total.0.amount}'` | the value itself: a number stays a number |
| `{ en: 'Orders: {output.orders}', de: '…' }` | a text per language |
| `{ value: '{output.amount}', unit: '{output.currency}' }` | `{"value":227413,"unit":"EUR"}`, so the reader writes the number its own way. `scale: 0.000001` beside them is for money kept in millionths |
| `{ of: '{output.published}', words: { true: 'Published', false: { en: 'Withdrawn' } } }` | the name of the state. A state without a name stays as it is; `true` and `false` without one are left out |

A list of these forms, `['{output.device.name}', '{input.deviceId}']`, gives the first that says
something. `place` takes one too: a step that starts, or one that is refused, has no answer yet,
and the reader takes the `place` of the end over the one of the start.

A hole in a text is `{input.…}` for an argument, `{output.…}` for a value of the answer, and
`.length` for how many a list has. A text with an empty hole is left out as a whole, so the first
of an empty list is no value. An argument that was not given has none either, also when its schema
has a default.

| `result.kind` | What it takes |
|---|---|
| `numbers` | `items`, each with a `name` and a `value` |
| `list` | `items`, one hole that leads to an array; `item` with `title` and, if wanted, `note`, `value` and `brand`, where `{item.…}` is the row; `total` when it is not the length |
| `change` | `before` and `after` |
| `link` | `url` and, if wanted, `title` |
| `media` | `type` and one of `path` and `url`. `type` is `image`, `video` or `audio`; when the answer calls them otherwise, `{ of: '{output.file.kind}', words: { IMAGE: 'image', TEXT: null } }`, with `null` for one that is nothing to look at |

`brand` is the brand or service a row is about, by a simple name: `'openrouter'` or `'{item.provider}'`. The step has
it in lower case, and nothing for a text that is no such name. Whoever shows the list may draw its mark.

A hole that leads to nothing is an error: for an endpoint when its server is built, for a command
when its program starts. So is a kind of file that the schema lists and `media` cannot show. An open
object is not looked into. **Everything the description names
goes into a file that another program reads**, so do not name a key or a signed link.

A server lists the description beside its tool, so a CLI over `defineMcpClientConnection` tells
its commands in the words of the server, from a [kept catalog](#commands-discovered-from-a-running-server)
too. One that does not fit the schemas costs the description and not the command.
In `tools/list` it stands in the `_meta` of the tool under `MCP_SHOWN_META_KEY`, from
`stitchkit/tools/mcp`: a check that every command of a server is described reads it there.

### Say what was made, and of what

A program that makes something says with `made` what a reader keeps of each work: its name, how it stands and
its values. Each value has a key of your own and one of the [seven types](./fields.md#the-types-of-a-value).

```ts
shown: {
  name: 'Draw a picture',
  made: {
    ref: '{output.task.id}',
    refScope: 'global',
    state: { of: '{output.task.status}', words: { QUEUED: 'running', DONE: 'succeeded', ERROR: 'failed' } },
    error: '{output.task.error}',
    startedAt: '{output.task.from}',
    endedAt: '{output.task.to}',
    values: {
      picture: { type: 'file', value: [{ each: '{output.files}', path: '{file.path}', sha256: '{file.sha256}' }] },
      model: { type: 'text', name: { en: 'Model', de: 'Modell' }, value: '{output.task.model}', brand: '{output.task.vendor}' },
      price: { type: 'money', name: 'Price', value: { amount: '{output.task.micros}', currency: 'USD', scale: '0.000001' } },
      fit: { type: 'choice', of: '{output.task.fit}', words: { ok: { en: 'Fits', de: 'Passt' } }, tones: { ok: 'ready' } },
      prompt: { type: 'text', from: true, value: '{input.prompt}' },
      images: { type: 'file', from: true, value: [{ each: '{input.image}', path: '{file}' }] },
    },
  },
}
```

The end of the step then has a list, one entry for each work:

```json
{"made":[{"ref":"task-1","refScope":"global","state":"succeeded","endedAt":"2026-12-31T16:14:47+04:00","values":{"picture":{"type":"file","value":[{"path":"/work/out/1.png","sha256":"…"}]},"model":{"type":"text","name":{"en":"Model","de":"Modell"},"value":"draw-3"},"price":{"type":"money","name":"Price","value":{"amount":"0.09","currency":"USD"}},"fit":{"type":"choice","value":"ok","text":{"en":"Fits","de":"Passt"},"tone":"ready"},"prompt":{"type":"text","from":true,"value":"a gecko"},"images":{"type":"file","from":true,"value":[{"path":"/work/in/a.png"}]}}}]}
```

About the work:

- `ref` is the name of the work in your program. Give the same one in the command that starts it, waits for it and fetches it, so that the reader counts it once. An answer without it tells of no work. It must not repeat on this machine: add the time to a counter that starts again. `refScope: 'global'` says that it does not repeat anywhere.
- `state` is `running`, `succeeded` or `failed`. Write `state: 'succeeded'` where the answer is the end of the work.
- A command that makes several says `each: '{output.tasks}'`, and `{item.…}` is one of them.
- With `--wait` the values of both answers are joined by their keys. What was asked comes from the command and the end from the operation that `wait.tool` names, so describe `made` in both.

About the values:

- A key stays the same, because the reader finds the value by it. `name` is for a person and may change. A key cannot be a number.
- Put what matters most first. There is no size and no colour to choose.
- `from: true` marks what the work was made of.
- What is not known is absent, and `0` is a zero. A choice without its word, a price without its amount and a file without a place are not told.
- `scale` multiplies exactly: `'0.000001'` for money kept in millionths. `unit` beside money is what the price is for each of, such as `min`.
- `each` of a file leads to a list or to one file, and `{file.…}` is that file. An address in `path` is told as `url`, and a `data:` address is left out.
- Name the files as they were given, before you make them smaller or send them. The step has their whole paths. `sha256` is told when your answer has it.
- A moment can be a day, a time with its offset or milliseconds since 1970.
- Only what `values` names is told, so do not name a key or a signed link.

What is too long for the line is cut: a text has `cut: true` then, and `madeMore` says how many works are not in the list.

Any text here takes a list too, `['{item.prompt}', '{input.prompt}']`, and the first that says something is taken.

### A command of several actions

One command can do several things by an argument: `shots list` reads and `shots capture` changes.
`action` describes each:

```ts
shown: {
  place: '{input.screen}',
  action: {
    of: '{input.action}',
    cases: {
      list: {
        name: 'List pictures',
        effect: 'read',
        result: { kind: 'list', items: '{output.shots}', item: { title: '{item.name}' } },
      },
      capture: {
        name: 'Take a picture',
        effect: 'write',
        result: { kind: 'media', type: 'image', path: '{output.path}' },
      },
    },
  },
}
```

A case says only what differs: `place` here is one for both. An action without a case, or a call
that does not name one, takes the description above the cases, so keep there only what is true of
all. When the schema lists the actions, a case for one that does not exist is an error.

### What the reader of the file sees

- `state` is `running`, then `succeeded`, `refused` (a rule of the program, or a command line it
  does not take) or `failed` (it broke, or its time ran out). `code` is the error code.
- `reason` says the same for a person, in one line: `Unknown option "--priorities"`. It is what the
  command prints as its error, after `errors` renamed or hid it. See
  [what stays out of it](#why-a-command-was-refused).
- A command that exits with another code than 0 is never `succeeded`. When it answered, as a
  command with `exitCode` does, it is `failed` without a `code`, and `main` and `result` are there.
- A `main` made of `{input.…}` alone is in the first line and stays with any end: a refused
  `start mux` still says `mux`. One with `{output.…}`, or without a hole, needs an answer.
- A line has at most 64 KB and is written at once, so lines of parallel commands do not mix. A word
  has at most 200 characters and a list 8 rows beside its `total`. An address is whole or absent.
  What a program [made](#say-what-was-made-and-of-what) gives up the ends of its prompts first.
- A command that ends the process itself is `succeeded` or `failed` by its exit code, without a
  code. One that was killed has a start and no end; `pid` tells whether it still runs.
- `--wait` is one step for the whole wait. It has the name of the command, and it ends by the
  description of the operation that `wait.tool` names, because the answer is of that one. A wait that
  failed or ran out of time keeps what was seen last. `--help`, `--schema` and `--dry-run` are none, and
  neither are the calls of `createCliInvoker`: the command around them is the step.
- Skip a line that is not JSON: a disk that fills up can cut one.

`hooks` of the program are called as before. Why a file: [ADR 0409](../decisions/0409-a-command-tells-the-environment-that-started-its-agent.md).

### Why a command was refused

The last line of a step that was refused or failed has `reason`:

```json
{"id":"…","at":"2026-12-28T19:11:00.004Z","state":"refused","code":"BAD_REQUEST","durationMs":4,"reason":"Unknown option \"--priorities\""}
```

An argument stands in it only when `shown` shows that argument:

- A refused command line is told without the value: the terminal has
  `--count expects a whole number, got "abc"`, and the step `--count expects a whole number`.
- A text of the operation that quotes any other argument is left out as a whole, and `code` stays.
  To have `There is no shop "north"` told, describe the shop: `place: '{input.shop}'`.

Only the arguments are looked for. Keep a key of the environment, or a part of a secret argument,
out of the text of an error: the terminal shows it too. A command that answered and exits with
another code than 0 has no `reason`.

### A program with its own command line

A program that does not use `createCli` tells the same step with `startCliStep`, by the same rules:

```ts
import { startCliStep } from 'stitchkit/cli'

const step = startCliStep({
  program: { name: 'shop', title: 'Shop' },
  operation: 'orders cancel',
  input: { order },
  effect: 'write',
  shown: { name: { en: 'Cancel an order' }, place: '{input.order}', main: '{output.left}' },
  schemas: { input: CancelInput, output: CancelOutput },
})
try {
  step.succeed(await cancel(order))
} catch (error) {
  if (error instanceof OrderIsSent)
    step.refuse({ code: 'ORDER_IS_SENT', reason: `Order ${order} is already sent` })
  else step.fail({ reason: 'The order could not be cancelled' })
  throw error
}
```

`reason` is what the program prints as its error, one text or one per language. It is left out when
it quotes a value of `input` that `shown` does not show; the name of an action that `shown` has a case
for may stand in it. `refuse` and `fail` take the answer too, when
there is one: `step.refuse({ code: 'REJECTED', output: answer })`. Say how it ended when the exit code
is known.

Start it when the command and its arguments are read, one for a command, and not for help or a
dry run. `refuse` is for a rule of the program, `fail` for what broke. The first end counts; a
process that ends without one is told by its exit code. `schemas` are the Zod schemas the holes of
`shown` are checked by. Without them a hole that leads to nothing is a value that is absent.

A command that runs until it is stopped, such as a server, is not a step.

### Tell a person about a call through MCP

A call through MCP writes no step: the environment sees it in the conversation itself, as a name,
arguments and an answer. `describeToolCall` makes of them what the file has for a command, `name`,
`reads`, `place`, `main`, `result` and `made`, by the same rules and within the same limits:

```ts
import { describeToolCall } from 'stitchkit/tools/contract'

const view = describeToolCall(tool, { input: call.arguments, answer: call.result })
```

- `answer` is the result of `tools/call`, its list of `content`, or the text alone: the function
  finds the data in `structuredContent` or in the JSON of one text. Leave it out while the call
  runs. Then, and for a call that was refused, there is what the arguments alone tell.
- `undefined` means there is no description, or one that cannot be used. The function does not throw
  because of what another program wrote.

The description is not in the conversation, and the reader has no key to the server. So the program
prints it: `defineShownCommand` makes `<program> shown`, which needs no network, no key and no profile.

```ts
import { createCli, defineShownCommand } from 'stitchkit/cli'

defineShownCommand({ services })                                  // it serves its tools itself
defineShownCommand({ listed: async () => [(await store.load())?.result] }) // it keeps the catalog of a server
```

```json
{ "tools": [{ "operation": "bot_stats", "reads": true, "shown": { "name": "Bot statistics" } }] }
```

- `listed` takes the `tools/list` results the program keeps, one for each server or profile. Of two
  tools with one name the first is printed. A catalog that was never stored lists nothing.
- A program that discovers its commands must not connect for this one, as it does not for `login`.
- Read the answer with `ToolDescriptionsSchema` of `stitchkit/tools/contract` and give one entry of
  `tools` to `describeToolCall` as it is.

## Settings of the program

`defineSettingsCommand` makes `<program> settings` of settings described once: it shows them, changes one with `--why`, reads the change back and refuses what the program would not take. See [Folders and settings of a program](./program.md#the-command).

## Named profiles

A CLI that talks to a deployed server needs an address and a credential per
environment, and the way a person picks one is a name: `--profile prod`.
`globalOptions` gives the flag a home and `resolveAuth(globals)` gives it a
resolution point. The rule that makes the mechanism safe is easy to write the
wrong way round, because the unsafe version reads as kindness:

> the named profile does not exist, but exactly one profile is configured — use it.

That is correct exactly while a single profile exists. The day a second appears
it is a command run against the wrong deployment, with nothing in the output to
say so. **A profile named explicitly and not found is a refusal, never a
substitution.** When no name is given, the store checks its default pointer
(`<directory>/.default`, `0600`, excluded from `list()`) first: if a default is
set, `resolve(undefined)` reads and announces it (`[<name>] using the default
profile (<path>)`), or refuses by name if that default profile is missing,
unreadable, or shared — never silently falling back to another profile. Without
a default pointer, exactly one configured profile is selected and announced
(`[name] using the only configured profile (<path>)`), and multiple profiles
refuse until named or a default is chosen. `--quiet` suppresses the default
stderr notice in both cases, including when the app selects the profile before
discovering its commands. Profile refusals still report their cause without
emitting a notice first, and an explicit `--profile <name>` always bypasses
`.default`. An app that supplies `announce` controls its own notice.

`createCliProfileStore` is that rule, plus the twenty lines every consumer of
this shape writes:

```ts
import { createCliProfileStore } from 'stitchkit/cli'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const profiles = createCliProfileStore({
  directory: join(homedir(), '.config/myapp/profiles'),
  schema: z.object({ url: z.url(), token: z.string().min(1) }),
  // defaultPolicy defaults to 'explicit' (two writes without setDefault still refuse).
  // Pass defaultPolicy: 'first-write' to pin the first configured profile automatically.
  createHint: (name, path) => `write ${path} with {"url","token"} for "${name}"`,
})

// Manage the default profile pointer explicitly:
profiles.setDefault('prod')
profiles.getDefault() // 'prod'
profiles.clearDefault()

await createCli({
  name: 'myapp',
  version,
  globalOptions: z.object({ profile: z.string().optional() }),
  resolveAuth: (globals) => profiles.resolve(globals.profile).value,
  services,
  access: { open: 'remote' },
})
```

Profile files and `.default` are written atomically `0600` in a `0700` directory
— a profile file or `.default` pointer other users can read is refused with the
`chmod` that fixes it, and a symlinked `.default` pointer is refused outright
(`FORBIDDEN`), because profiles hold credentials.

## Distribution and self-update

`createCli` ships no executable, and that is right — but the step after the
executable is not application logic either. It is the same problem for every
consumer, with the same three traps:

1. **The installer cannot parse the manifest.** A `curl … | sh` runs on a
   machine where nothing is installed yet, including `jq`. So the installer is
   generated *from* the manifest, server-side, with the URL and digest already
   substituted — it parses no JSON at all.
2. **Replacing a running binary is a rename, not a write.** Anything else can
   leave a half-written executable on someone's PATH when the connection drops.
3. **The digest covers the decompressed bytes** — the file that will actually be
   executed, not the archive that was transferred.

The framework owns the manifest shape, the installer generation and the update
primitive. The application owns where the assets live, which platforms it
publishes and who may download them.

```ts
import {
  CliBuildManifestSchema, assertCliPublishable, renderCliInstaller,
  selectCliBuildAsset, checkCliUpdate, applyCliUpdate,
} from 'stitchkit/cli'

// Publishing: refuse to republish one version from a different commit —
// otherwise everyone who already installed it never receives the fix.
assertCliPublishable(previous, next)

// Serving: omit `asset` and one script covers every published target, selecting
// by uname at run time — otherwise that dispatch is the last hand-written piece
// of the install path, and every publisher writes the same x86_64 → x64 table.
renderCliInstaller({ manifest, binaryName: 'myapp' })
// Or pin one target explicitly:
renderCliInstaller({ manifest, asset: selectCliBuildAsset(manifest, target), binaryName: 'myapp' })

// Checking: bounded, at most once per interval, silent on any failure.
const check = await checkCliUpdate({ manifestUrl, currentVersion, lastCheckedAt })
if (check.status === 'outdated' && check.asset) {
  // Replacing is always an explicit command, never a side effect of a check.
  await applyCliUpdate({ asset: check.asset })
}
```

`checkCliUpdate` has **four** answers, not three: `skipped`, `current`,
`outdated` and `unknown`. "Could not ask" is not "up to date" — collapsing them
is how a tool goes quiet about its own staleness for months. It never throws,
and a command still exits with the code it earned.

`afterInstall` starts the installed program once, for what only it can do: [say that the program
is here](./products.md#say-that-the-program-is-here).

Carry the build stamp inside the binary (`CliBuildStampSchema`,
`formatCliBuildStamp`) so the tool can say what it is rather than leaving the
reader to infer it from behaviour.

#### A download on a slow link

A build is tens of megabytes, and on a slow link that is minutes. `applyCliUpdate` streams
every transfer directly to disk rather than buffering the binary in RAM: without `partialPath`
it streams into an ephemeral staging file beside `targetPath` (created only after a `2xx`
response), decompresses via streaming `gunzip` while checking the declared size and SHA-256
in one pass, and cleans up the staging file on any error. `idleTimeoutMs` (default 30 seconds)
ends the download when nothing has arrived for that long, and `timeoutMs` (default 30 minutes)
bounds the response headers and, separately, the body. A declared `timeoutMs` keeps meaning
exactly that, with an idle deadline only when `idleTimeoutMs` is declared too.

Give it a `partialPath` in your state directory and an interrupted download continues where
it stopped:

```ts
await applyCliUpdate({ asset: check.asset, partialPath: join(stateDir, 'update.part') })
```

Every received chunk is appended to that file (`O_NOFOLLOW`), and `<partialPath>.json` records
the URL, the build's digest and the server's validator (a strong `ETag`, else `Last-Modified`).
The next attempt asks for the rest with `Range` and `If-Range`; `206` from the right offset
continues the file, `200` (the build changed) replaces it, `416` with the full length means it
is already whole. A part is never trusted: the finished transfer is decoded from disk and
checked against the manifest like a fresh one, and a continued file that fails — a corrupt
part, a build re-published under the same URL — is thrown away and downloaded once more from
zero. Both files are removed once the download is decoded, and `<partialPath>.lock` refuses a
second update into the same part while one is running. The size ceiling counts the kept part
too.

#### Binary delta updates (`zstd --patch-from`)

When updating a compiled single-file CLI that changes only its JavaScript bundle between
releases, opt in to binary deltas with `delta: true` (or a `CliUpdateDeltaConfig` object with
`zstdPath`, `deltaUrl`, and `timeoutMs`):

```ts
const applied = await applyCliUpdate({
  asset: check.asset,
  manifest: check.manifest,
  trust,
  targetPath,
  delta: { timeoutMs: 60_000 },
})
// applied.delivery is 'delta' when patched, or 'full' when fetched whole.
```

`applyCliUpdate` validates `trust` and the signed manifest first, resolves `targetPath` via
`realpath` (skipping deltas cleanly without any HTTP request when the target is missing,
dangling, or non-regular), hashes the installed binary on disk, and requests
`<asset.url>/delta/<baseSha256>` (or `delta.deltaUrl`). It validates the lowercase response
headers (`x-stitchkit-delta-format: zstd-patch-v1`, `x-stitchkit-delta-window-log` bounded by
the base and target sizes, `x-stitchkit-delta-sha256`, and optional
`x-stitchkit-delta-base-sha256` / `x-stitchkit-delta-target-sha256`), checks the delta's
SHA-256 while streaming it to disk, runs `zstd -d --patch-from` into a staged executable, and
verifies the patched binary's exact size and SHA-256 against the signed manifest. On any delta
failure (missing `zstd`, `404`, corrupt patch, or header mismatch) it removes temporary files
and transparently falls back to the full streaming asset download (`delivery: 'full'`). SSRF
private-address refusals are never swallowed.

#### A manifest inside your own network

The check goes through the same SSRF boundary every outbound fetch does, so a
manifest served from `10.x`, `localhost` or a `.internal` name is refused and
the answer is `unknown`. For a self-hosted deployment that is a wrong answer
dressed as a careful one, and the refusal says so — it names the field that
lifts it rather than reading like a timeout:

```text
refusing to fetch an internal host — the manifest endpoint is not public.
Set `allowPrivateHosts` if it is your own deployment; the download keeps its
own setting, because an asset URL comes from the document.
```

```ts
const check = await checkCliUpdate({ manifestUrl, currentVersion, allowPrivateHosts: true })
```

Set it from whether **your** endpoint is private, not as a blanket switch, and
leave `applyCliUpdate` at its default. The two are not the same decision: the
manifest URL is configuration you wrote, while an asset URL arrives inside a
document the endpoint served, and a document is exactly what an SSRF boundary
exists to distrust.

### Publishing a complete version

`publishCli` is an opt-in publisher for a local application-owned distribution
directory. It commits every target and its version manifest before atomically
replacing the public `manifest.json`. It ships from its own evolving entrypoint,
`stitchkit/cli/publish`: artifact publication and HTTP serving infrastructure follows how distributions are
published, so it is not held to the stable promise of `stitchkit/cli`
([ADR 0245](../decisions/0245-cli-publication-is-an-evolving-leaf.md)). The
manifest, signatures, installer and updater it writes for stay in
`stitchkit/cli`. Your application selects the CLI source identity and admits
that snapshot at each phase:

```ts
import { publishCli } from 'stitchkit/cli/publish'

const result = await publishCli({
  storageRoot: '/srv/myapp/cli',
  name: 'myapp', version: cliVersion, commit: selectedCliCommit,
  baseUrl: 'https://downloads.example.com/cli/',
  targets: [{ platform: 'linux', arch: 'x64' }],
  signal,
  admit: ({ phase, identity, signal }) => assertSelectedSource({ phase, identity, signal }),
  build: ({ target, stamp, signal }) => compileSelectedSource({ target, stamp, signal }),
})
// result.outcome: 'published' | 'existing'; result.manifest is ready to serve.
```

The builder returns `Uint8Array` or `ReadableStream<Uint8Array>` containing the
executable. Every target receives the same immutable `{ version, commit,
builtAt }` stamp; carry it inside the binary. The publisher owns staging,
gzip assets, paths and manifests. Callbacks receive the cancellation signal and
run under the publication lock. Admission phases are `prepare`, each target's
`build`, `commit`, and `promote`; validate the selected source through commit
and promotion. A backend release can explicitly select an unchanged older CLI
identity. The helper never substitutes a different commit or rebuilds an
existing version under a new identity.

Assets live at `<version>/<name>-<platform>-<arch>.gz`, with an immutable
`<version>/manifest.json` and a public `manifest.json`. A verified repeat keeps
the exact bytes and `builtAt`, requires the same target set and base URL, and
returns `existing` without invoking the builder. A version committed before a
failed promotion is recovered and promoted without rebuilding. Conflicting
same-version commits, downgrades, unsafe components, corrupt manifests and
assets are refused. Version/name/target components are validated before any
build; `storageRoot` is absolute and its existing parent must be trusted.

All limits are finite positive safe integers; `limits` overrides these defaults:

| Field | Default | Enforced boundary |
| --- | --- | --- |
| `maxTargets` | 16 | Requested and verified target count |
| `maxManifestBytes` | 256 KiB | Read and written manifest bytes |
| `maxAssetBytes` | 256 MiB | Builder and decompressed executable bytes |
| `maxCompressedBytes` | 256 MiB | Archived asset bytes |
| `maxDirectoryEntries` | 128 | Version layout, root scan and commit space |
| `maxStoredVersions` | 16 | Verified publisher-owned history |
| `lockTimeoutMs` | 10,000 | Wait to acquire the lock |
| `timeoutMs` | 600,000 | Whole publication deadline |

`retention` defaults to 2 and keeps the current and previous published versions.
It must be at least 2 and less than `maxStoredVersions` (at least 3), leaving a
recovery slot. Older versions are pruned only after their own identity, exact
layout, raw size and digest are verified. Runtime folders and foreign semver
directories remain untouched. A full or unverifiable store refuses further
publication; repeated completed candidates stay inside the owned history cap.
Cancelled or failed incomplete staging is removed only while its root and
directory generations still match. The publisher's asynchronous gzip decoder
bounds published asset expansion by the declared raw size and configured byte
cap, while `applyCliUpdate` enforces the same bounds while streaming directly
to disk.

The publisher rejects symlink roots/versions/assets, non-regular files and
multiply linked files, and checks held-lock, root and prior-pointer generations
before commit and promotion. This is cooperative publication under a trusted
parent directory. Portable path checks do not provide an atomic comparison with
a hostile process replacing ancestors between syscalls. Durability uses file
and directory sync on POSIX; Windows publication is refused. A deadline stops
callback/stream waits and blocks late promotion; trusted callbacks remain
responsible for cancelling their own subprocesses and external effects.

A failure after an immutable commit reports that the publication outcome must
be checked. A failure after public-pointer rename may already have published;
`AtomicFilePublicationError.published` remains available when the atomic writer
reports that boundary. Read the durable manifest and retry the admitted same
identity to recover; an error does not promise rollback. Optional `signing` and
`trust` reuse the Ed25519 contract below; when `trust` is passed, `publishCli`
validates it eagerly with `CliTrustRootSchema` (requiring at least one valid Ed25519
public key) and requires a `'valid'` manifest signature fail-closed. The generated shell
installer checks raw digest and size; the updater checks manifest authorship when given a
trust root.

### Versioning from shipping inputs and verifying clean source

When a CLI lives inside a larger repository, ordinary backend commits should not
force a new CLI version. `stitchkit/cli/publish` provides three git-backed
helpers (`deriveCliVersionFromShippingInputs`, `cliShippingInputsChanged`, and
`assertCleanCliSource`) built on `runNativeCommand` with a declared-only
environment (`GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, ignoring inherited
`GIT_DIR` / `GIT_WORK_TREE`):

```ts
import {
  assertCleanCliSource,
  cliShippingInputsChanged,
  deriveCliVersionFromShippingInputs,
} from 'stitchkit/cli/publish'

const shippingPaths = ['packages/cli', 'packages/shared', 'bun.lock']
const head = await assertCleanCliSource({
  repository: '/srv/myapp/source',
  untrackedPaths: ['packages/cli', 'packages/shared', 'scripts/cli-publish*'],
})
const version = await deriveCliVersionFromShippingInputs({
  repository: '/srv/myapp/source',
  commit: head,
  packageJsonPath: 'packages/cli/package.json',
  shippingPaths,
})
const changed = await cliShippingInputsChanged({
  repository: '/srv/myapp/source',
  previousCommit,
  nextCommit: head,
  shippingPaths,
})
```

`deriveCliVersionFromShippingInputs` reads `major.minor` from `packageJsonPath`
at `<commit>` and counts commits touching `shippingPaths` up to `<commit>`
(`major.minor.<count>`). Both `deriveCliVersionFromShippingInputs` and
`cliShippingInputsChanged` accept either a git worktree root or a bare
repository root (`realpath(--show-toplevel)` or `realpath(--absolute-git-dir)`
matching `realpath(repository)`), while `assertCleanCliSource` requires a
worktree root; subdirectories and non-bare `.git` directories are refused. All
three helpers require exact 40-hex commit objects (refusing tree, blob and
annotated-tag SHAs), full history for version counting (refusing shallow
clones), and safe repository-relative paths without `:` magic pathspecs.
`assertCleanCliSource` returns the verified 40-hex `HEAD` and checks tracked
changes plus either all untracked files (`--untracked-files=normal`) or only
untracked files matching `untrackedPaths`.

### Serving a published CLI channel

`createCliDistributionRoutes` returns portable `RawRoute[]` (`GET` only) that
serve a directory published by `publishCli` under `<root>/channels/<channel>/`:

```ts
import { createCliDistributionRoutes } from 'stitchkit/cli/publish'
import { createServer } from 'stitchkit/server'

const server = createServer({
  rawRoutes: createCliDistributionRoutes({
    root: process.env.CLI_DISTRIBUTION_DIR,
    name: 'myapp',
    trust: RELEASE_TRUST_ROOT,
    onUnavailable: (event) => logger.warn(event, 'CLI distribution unavailable'),
  }),
})
```

Each configured channel mounts `${basePath}/channels/<channel>/manifest.json`
(`Cache-Control: no-store`, exact raw verified bytes) and
`${basePath}/channels/<channel>/:version/:asset` (immutable `manifest.json` or a
descriptor-streamed binary listed in the signed manifest with `Content-Length`
and `Content-Disposition`). `${basePath}/install.sh` renders `renderCliInstaller`
from the verified `installerChannel` manifest (`no-store`). Every read checks
each directory segment with `lstat` plus canonical containment (`realpath` +
`isWithinDir`), opens regular files with `O_NOFOLLOW`, parses strict UTF-8 JSON
without `__proto__`, verifies `manifest.name` and Ed25519 signature strictly
(`verifyCliManifest === 'valid'`), and streams full asset bodies portably on both
Bun and Node without `Bun.file`.

`createCliDistributionRoutes` also supports opt-in on-demand `zstd --patch-from` binary deltas
via `deltas: true` or a `CliDistributionDeltasOptions` object (`cacheDir`, `maxRatio` default
`0.75`, `maxConcurrent` default `2`, `encodeTimeoutMs` default `60_000`, `zstdPath` default
`'zstd'`, `maxCachedDeltas` default `64`). When enabled, each channel mounts
`GET ${basePath}/channels/<channel>/:version/:asset/delta/:baseSha256`. The handler verifies
both the target and prior base version manifests with Ed25519, streams and verifies both
assets before running `zstd` under a bounded concurrency semaphore and wait queue
(`maxConcurrent * 4`) with single-flight deduplication, caches content-addressed deltas outside
`<root>/channels/` (default `<root>/.deltas`, leaving `publishCli` layout and retention
untouched) with oldest-mtime eviction, and serves immutable responses
(`Content-Type: application/vnd.stitchkit.zstd-delta`,
`Cache-Control: public, max-age=31536000, immutable`) carrying lowercase headers
`x-stitchkit-delta-format`, `x-stitchkit-delta-sha256`, `x-stitchkit-delta-window-log`,
`x-stitchkit-delta-base-sha256`, and `x-stitchkit-delta-target-sha256`. Missing bases,
unavailable `zstd`, full queues, or deltas at or above `maxRatio` of the full asset size return
`404` (`Cache-Control: no-store`) so clients fall back cleanly to the full asset.

Channel manifest and installer routes deliberately separate a genuinely empty
(not yet published) channel from configuration, path, integrity and signature
faults:

- When `reason` is `'missing'` (an existing `root` whose channel directory or
  `manifest.json` has not been published yet), the route responds with the
  exported contract `CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE` (`503`,
  `Cache-Control: no-store`, header
  `x-stitchkit-cli-distribution-state: unpublished`, body
  `No verified CLI build is published`). External probes and gates identify this
  state with the synchronous, body-free `isCliDistributionUnpublishedResponse(res)`
  helper instead of matching prose strings.
- For every other failure (`unconfigured-root`, missing or non-directory `root`,
  `empty-trust-root`, `unsafe-path` including dangling or escaping symlinks,
  `too-large`, `invalid-manifest` including empty `assets` on `install.sh`,
  `identity-mismatch`, `untrusted-signature`, or `io-error`), the route fails
  closed with a distinct `503` carrying
  `x-stitchkit-cli-distribution-state: unavailable` (`CLI distribution is
  unavailable`), for which `isCliDistributionUnpublishedResponse(res)` always
  returns `false`. Exceptions thrown by `onUnavailable` are isolated.

### Proving who built it — signing the manifest

The asset digest proves the bytes that arrived are the bytes the manifest named.
It proves nothing about who named them: the manifest and the assets come from
one origin, so whoever can replace one can replace the other. Authorship needs a
key the build carries and the server never holds.

```ts
// Publishing — the only side that holds a private key.
const signature = signCliManifest(manifest, { keyId: 'release-2026', privateKey })
publish({ ...manifest, signature })

// Installing — the trust root is compiled into the binary. One fetched at run
// time from the same origin as the manifest would prove nothing.
const trust = { keys: { 'release-2026': PUBLISHED_KEY } }
const check = await checkCliUpdate({ manifestUrl, currentVersion, trust })
if (check.status === 'outdated' && check.asset) {
  await applyCliUpdate({ asset: check.asset, manifest: check.manifest, trust, backupPath })
}
```

The signature covers `{name, version, commit, builtAt, assets[]}` with **every
asset's digest**, so the chain closes on the file that will execute rather than
on the document describing it; moving an asset to a new URL does not invalidate
it, changing what an asset contains does.

Five verdicts, and `unenforced` is the one that earns its keep: a build with no
pinned key keeps updating, and the fact that nothing was checked is *visible*
rather than assumed. `missing`, `unknown-key` and `invalid` are distinguished
because they need different answers — a key you forgot to pin is not a forged
signature.

A bad verdict does not produce a fifth status. `outdated` is an instruction to
install, and a manifest that failed its signature has not established that there
is a newer build worth installing — only that a document claims one. The check
answers `unknown` with the verdict in its reason, so it is never mistaken for a
network failure. `applyCliUpdate` checks again and refuses **before** the
download: a signature verified after the bytes are on the machine produces a
cleanup problem rather than a refusal.

### A way back — `backupPath` and `rollbackCliUpdate`

Rolling back is a property of updating, not of the application:

```ts
const applied = await applyCliUpdate({ asset, targetPath, backupPath })
// …the new build turns out to be wrong. `backupSha256` is absent when there was
// nothing to keep — a first install — and that is the case with nothing to roll
// back to:
if (applied.backupSha256) {
  rollbackCliUpdate({ targetPath, backupPath, expectedSha256: applied.backupSha256 })
}
```

The copy is streamed in 64 KiB chunks between "the new bytes verified" and the replacement —
earlier would preserve a binary about to be replaced by a download that then failed its
digest, later has nothing left to copy — and it carries the target's file mode,
because a backup that cannot be executed is not a way back. A first install has
nothing to keep, which is not a failure. `rollbackCliUpdate` stays synchronous and streams
the backup back in 64 KiB chunks into a staging file, verifying `expectedSha256` before the
atomic rename.

`expectedSha256` is required, not optional. A rollback that installs whatever
happens to be at the backup path is a second install of an unverified binary,
and the day it is used is the day nobody is in a position to check.

### Run it before it replaces anything — `verify`

A digest proves the bytes are the ones published, not that they load. A tool
that updates itself unattended — a daemon — and installs a build that does not
start takes its own updater down with it, and every machine is then repaired by
hand. `verify` is the step between "digest matched" and "target replaced":

```ts
await applyCliUpdate({
  asset, targetPath, backupPath,
  verify: async (candidate, signal) => {
    const child = Bun.spawn(['bun', candidate, 'version'], { signal, stdout: 'pipe' })
    const printed = (await new Response(child.stdout).text()).trim()
    if ((await child.exited) !== 0 || printed !== check.version) {
      throw new Error(`printed ${printed}, expected ${check.version}`)
    }
  },
  verifyTimeoutMs: 15_000,   // default 30 000
})
```

The verified staged file is copied beside the target as an isolated executable candidate
with the target's extension, and `verify` gets that copy's path — a path rather than a
command, because a JavaScript bundle is started through its runtime. It runs
before the backup and the replacement. If it throws or outlives
`verifyTimeoutMs` (its `signal` aborts at the deadline), both the candidate and the staged
file are removed, the target and any earlier backup are untouched, and the update is
refused with the reason as its cause. The target is replaced by atomically renaming the
untouched verified staged file on disk, never the candidate copy, so nothing the candidate did
while it ran can change what is installed.

### Two release tracks

`assertCliPublishable` takes one manifest **or every manifest already
published**:

```ts
assertCliPublishable([stableManifest, betaManifest], next)
```

With a single argument and two tracks the check is silently useless: `1.2.3`
goes to beta from one commit and to stable from another, the function is called
with the track being published and sees no conflict, and the person who
installed the beta is told they are current forever. Nothing on their machine
looks wrong.

**The channel itself is not an argument of the framework, and will not become
one.** The framework has no model of how your URLs are built and should not: an
asset's address comes from the manifest, and the manifest's address belongs to
your server. A channel is two documents at two addresses — which of them a build
consults is your decision, and `assertCliPublishable` is told about all of them
rather than taught the shape of any.

## A contract stream as a command

A streaming endpoint whose `expose` lists `'CLI'` is a command that prints one
line per item — `['HTTP', 'CLI']` for a stream both carry, `['CLI']` for a feed
only a terminal reads:

```ts
watch: {
  method: 'POST', path: '/watch', desc: 'Follow record events',
  expose: ['HTTP', 'CLI'],
  input: z.object({ record: z.string() }),
  stream: { item: RecordEvent },
}
```

```sh
myapp watch_record --record main | head -n 5
```

The command is named from the contract prefix and the endpoint key
(`records.watch` → `watch_record`); a stream takes no `tool` group, so it has no
`tool.name`. `commandSettings[name].aliases` and `.positionals` apply as to any command.

The call opens through the same runner as every command — validation, the
`access` gate (`beforeHandle`), hooks — and the handler's async iterable is read
by the loop the HTTP response uses: each item is validated against
`stream.item` (`STREAM_ITEM_INVALID` otherwise), a declared `terminal` item
completes the command, and a stream that ends before it fails with
`STREAM_TERMINAL_MISSING`. A stream proxied by `implementRemote` is a stream
here too. Without a policy an item is one compact JSON line;
`commandSettings[command].result.present` formats each item instead. A presenter that throws
ends the feed with `CLI_PRESENTATION_FAILED` after the lines already printed.
`exitCode` is refused for a stream at startup — a feed has no single result to
classify.

How a feed ends:

| End | stdout / stderr | Exit |
| --- | --- | --- |
| the stream completes | every item | `0` |
| stdout is closed (`head`, a pager that quit) | the items read so far | `0` |
| `CliConfig.signal` aborts | nothing more, no error | `130` (`REQUEST_ABORTED`) |
| `stream.lifetimeMs` passes | `STREAM_LIFETIME_EXCEEDED` on stderr | `7` |
| the source or an item fails | the error on stderr | by its code |

In every case the handler's `ctx.signal` aborts and the source is asked to
close. The command does not wait for a source that ignores its signal: the
deadline and the cancellation are the command's, not the source's.

`--wait`, `--output-dir` and aggregate views do not apply to a stream and exit
`2`; a stream command is not reachable through `createCliInvoker`, whose answer
is one result per line.

## One operation per line — `createCliInvoker`

The most common way an agent drives a CLI is not one command: it is a stream —
a JSON line per operation, an answer per line — and a resumable batch of the
same. The mechanics contain nothing product-specific, and until now the
framework left the one piece that cannot be written outside it: running an
already-parsed call.

```ts
import { createCliInvoker, defineCliStreamCommand, defineCliBatchCommand } from 'stitchkit/cli'

const invoker = await createCliInvoker({
  name: 'myapp',
  services,
  access: { gate: { beforeHandle: authHook } },
})

const outcome = await invoker.invoke('create_item', { title: 'hello', tags: ['a'] })
// { ok: true, exitCode: 0, data: { … } }   — nothing written, nothing exited
```

`invoke` runs the same pipeline a typed command runs — the same validation, the
same `access` gate, the same hooks — and returns the handler's validated
output with **the exit code the printed path would give**, from the same table.
`data` is typed `unknown`: the surface is resolved at run time from services and
runtime tools, so there is no compile-time name to key a result type on. Narrow
it with the contract's own output schema. That table used to
live inside the function that prints, so the only way to learn a code was to
print it.

Without this, a stream loop had to re-spawn the binary per line: arguments
serialised back into `--flag value` strings, nested objects pushed through
`JSON.stringify` into one argv slot and parsed again on the other side, the
result read back out of stdout text. Three conversions of data the framework was
already holding, plus a process start measured at 0.15 s — thirty seconds for a
two-hundred-line manifest before any work begins. The ban on nesting one stream
inside another was a consequence of that child process, not a rule anyone wanted.

### Native commands in the stream

A native command is in the invoker's surface when — and only when — it declares
`output`:

```ts
const describe = defineCliCommand({
  name: 'describe', description: 'Describe the catalogue',
  input: z.object({ model: z.string() }),
  output: z.object({ model: z.string(), ratios: z.array(z.string()) }),
  handler: ({ input }) => ({ model: input.model, ratios: ['1:1', '16:9'] }),
})

await createCliInvoker({
  name: 'myapp',
  services,
  access: { gate: { beforeHandle: authHook } },
  commands: [describe],
})
// invoke('describe', { model: 'flux' }) → { ok: true, exitCode: 0, data: { … } }
```

A command that declares `output?: never` prints itself and returns nothing, so
there is no result to hand back; it answers `UNKNOWN_OPERATION` and stays on the command
line, where stdout exists. Your stream command is one of these, which is why a
stream still cannot invoke itself.

On this path `present` is not called — it is stdout formatting, and there is no
stdout — while `exitCode` is applied through the same function the command line
uses, so a script branching on the code sees one answer from both. Anything the
handler writes comes back as `written` rather than interleaving with your own
output:

```ts
const outcome = await invoker.invoke('describe', { model: 'flux' })
outcome.written // { stderr: 'warming the cache\n' } — absent when nothing was written
```

### Mounting the loop

```ts
await createCli({
  name: 'myapp', version, services,
  access: { gate: { beforeHandle: authHook } },
  commands: [
    defineCliStreamCommand({ name: 'jsonl', invoker }),
    defineCliBatchCommand({ name: 'batch', invoker, checkpointPath: '.myapp-batch.json' }),
  ],
})
```

They are factories, not framework-owned names. Reserving `jsonl` and `batch`
would take two names out of a namespace that belongs to the application — one
that already has a `batch` command would either fail at startup or find its own
command silently shadowed — so you mount them under whatever you call them, like
any other command of yours.

Each line is `{ id, command, args }`; each answer is the invocation result plus
that `id`. A line that is not JSON, or has no `id`, is **answered** and the
stream continues: a stream that goes quiet on one line leaves its consumer
unable to tell which request it lost. Answers go to stdout, one object per line,
and nothing else does.

### Resuming a batch

The checkpoint records, per id, a digest of the line that produced the recorded
answer, and is written after **every** line by atomic rename — a checkpoint that
only survives a clean finish protects against exactly the case that does not
happen.

A re-run replays what already ran. A line whose content changed under the same
id is **refused**: replaying it would report success for an operation nobody
ran, and re-running it would repeat a paid call. Both answer a question nobody
asked.

What stays yours: what makes a repeat safe (an idempotency key derived from the
line id), which operations a batch may contain, and how much of it runs at once.
That is product knowledge, and the framework has no business guessing it.

## Commands discovered from a running server

A CLI compiled from contracts carries the surface of the build it was compiled
from. One built from discovery carries the surface the server has *right now* —
which matters, because a long-lived MCP client freezes schemas at connect time
and then refuses the server's own newer fields:

```ts
const { tools: discovered, close } = await mountConnections([
  defineMcpClientConnection({
    name: 'api',
    transport: { url },
    token: () => key,
    expose: ['CLI'],   // the opt-in: this server's tools are commands
    limits: {
      discovery: { maxResponseBytes: 4 * 1024 * 1024 }, // 300 s total, 30 s of silence
      call: { timeoutMs: 120_000 },
    },
    // Skip tools/list while the stored catalog is the one the server serves.
    catalog: {
      load: async () => JSON.parse(await readFile(catalogPath, 'utf8')),
      store: (entry) => writeFile(catalogPath, JSON.stringify(entry)),
    },
  }),
])
try {
  await createCli({ name: 'myapp', version, runtimeTools: discovered, access: { open: 'remote' }, commands: [...] })
} finally {
  await close()
}
```

`expose` is where the opt-in belongs: a whole server becomes a set of
commands, and a connection without it still contributes nothing to the CLI —
exposure stays explicit, as it is everywhere else in the framework.

One unconvertible schema does not take the connection down. The tool
is skipped and **named** (`onSkippedTool`, or a stderr line by default), so a
surface of two hundred tools is not lost to one. That happens in `mountConnections`,
whether or not anybody reads the schema later.

A large catalog costs little until a tool is used. Its documents are checked at the mount, and
the Zod schemas of a tool are built when its `input`, `output` or `shown` is first read: for
one command, those of that command, and for `--help`, none. Keep the definitions as they are:
a copy such as `{ ...tool, name }` reads every field, and builds the schemas of each tool it copies.

**A discovered schema leaves unions and string formats to its server.** The arguments are
coerced and parsed against the schema the server advertised. Reported structural failures
(a missing field, wrong scalar type, unknown key or enum value) and bounds stay local.
A union in that schema is not judged
here: a server's presentation may join a discriminated union into one object whose
shared field is an unlabelled `anyOf` (a stitchkit server with `flattenUnionInput`
does), and judged against that, a wrong value could only be refused with every branch
listed. The value goes to the server, which holds the original schema, and its refusal
names the one wrong field — `blocks.0.data.artifactId: expected string` rather than
`No union branch matched — branch 1 … and 6 more branches`.

String formats and patterns also lose the author's error messages in JSON Schema. A
restored `date-time`, email, UUID or regex check would substitute Zod's generic wording.
Those `invalid_format` refusals go to the remote instead: a bare `2026-10-12` reaches
the original datetime schema, whose answer can explain that a full UTC timestamp such
as `2026-10-12T00:00:00Z` is required. This also applies inside arrays, objects and
record keys. A mixed refusal retains only its reported local reasons; a record-key
wrapper stays local when it contains any of those reasons. A schema authored locally
keeps its complete verdict, including custom errors and refinements. No second parse
invents checks that the first parse did not reach. See [ADR 0272](../decisions/0272-a-restored-string-format-is-judged-by-its-server.md).

MCP connection limits follow the operation phase. `initialize`, the initialized
notification, `tools/list` and legacy endpoint discovery use `limits.discovery`;
`tools/call` uses `limits.call`. A mounted call's handshake still uses discovery
limits. Each logical operation has one deadline, including initial transport
negotiation and response-body reading. Legacy endpoint readiness has a discovery
deadline; the lifetime of an established SSE stream does not.

Inside that deadline an operation may have an idle one: `idleTimeoutMs` ends it when
nothing has arrived for that long — the response headers and every body chunk restart
it, so a slow link that keeps delivering a large catalog is never cut off, while a
silent one still ends with `ConnectionTimeoutError` whose `deadline` is `'idle'`. On a
shared legacy SSE stream any byte is progress for every pending operation.

Omitted phase fields inherit the connection-level `timeoutMs` and `maxResponseBytes`.
With neither set, discovery allows 300 seconds in total and 30 seconds of silence, and
a call 30 seconds with no idle deadline — a tool may compute in silence before it
answers, so a call's idle deadline is only what you declare. A declared `timeoutMs`
keeps meaning exactly that deadline: discovery then has an idle deadline only when you
declare one too. The byte default is 1 MiB.
Values must be positive safe integers; deadlines must also fit the runtime timer range. The byte ceiling
counts raw UTF-8 body bytes, including SSE framing, regardless of `Content-Length`.
Pending legacy calls also count comments and wrong-id frames. `budget.maxTools`
and `budget.maxSchemaBytes` remain separate mount limits.

**A stored catalog is mounted while it is current.** A StitchKit server sends its
[catalog stamp](./mcp-and-agents.md#knowing-your-catalog-is-stale--the-catalog-stamp) with
the `initialize` answer, as the `stitchkit-catalog` response header. Given a `catalog:
{ load, store }`, the connection compares it with the stamp of the stored `tools/list`
result and mounts the stored one when they match — every stored tool must carry the same
stamp, and there must be as many — so a start costs no catalog transfer. A different
stamp (the server's contract moved, or the credential sees another surface) lists and
stores again. A listing is stored only when every tool in it carries the stamp the
`initialize` answer announced, so a rolling deploy answering the two requests from
different builds stores nothing. A server without a stamp, a surface with raw SDK tools
and a failing `load` or `store` all cost one `tools/list`, never the mount. The stamp
covers what `tools/list` publishes as StitchKit builds it; the JSON Schema text the
server's MCP SDK renders from the same schema is not hashed separately.

Only the initial `initialize` can negotiate HTTP-to-legacy fallback on 400, 404
or 405. A failed `tools/call` is not replayed. Caller cancellation preserves its
original reason for in-process observers.

Expected local failures produce safe tool errors: `CONNECTION_TIMEOUT` (exit 7),
`CONNECTION_RESPONSE_TOO_LARGE` (exit 1), `UNAUTHORIZED` (exit 2), `FORBIDDEN`
(exit 3) or `CONNECTION_REQUEST_FAILED` (exit 1). Deadline and response-limit
failures include fixed `operation`/`phase`, the applicable bound and measured
`observedReadBytes`. The public `ConnectionTimeoutError` and
`ConnectionResponseTooLargeError` classes carry the same diagnostics. Raw URL,
credential, body, identity and stack stay with the original in-process cause in
`onToolError` / `afterToolCall`; tool errors produce no process console dump.
Unknown throws remain `INTERNAL_SERVER_ERROR`. A timeout is not proof that a
write did not happen: verify the remote outcome before repeating an operation.

**A remote refusal keeps its code.** A failed `tools/call` must keep three things:
the code (so `exitCodes` can map it instead of every remote failure exiting `1`),
the message the operator needs, and the error's own class — a plain `Error` is
an *unexpected* error to the runner, which would print a code frame of the framework
bundle before the JSON failure and scrub it to `INTERNAL_SERVER_ERROR`.
A `tools/call` response with `isError: true` and a structured `{ error, details }` body is relayed as the contract error it
is, on every transport; anything else fails as `UPSTREAM_TOOL_ERROR` carrying
what the server did send. Not `INTERNAL_SERVER_ERROR`, because nothing of ours
broke.

The CLI writes this refusal to stderr, leaves stdout empty and exits with the
mapped nonzero error code (`1` for an unmapped code). A successful response may
contain an ordinary field named `error`; its payload alone does not establish a
tool failure.

**On the CLI a discovered command prints the answer, not the envelope.**
`tools/call` returns `{ content: [...], structuredContent? }`, and an agent mount
needs exactly that — the parts are what a model is shown. The CLI is different in
kind, because the handler's value is what gets printed, piped and aggregated:
handed the envelope, `--count-by status` groups the *content parts* and answers
`no record carries the field "status" — available: text, type`. So the CLI
transport unwraps, and only it: `structuredContent` when the server sent one, a
lone text part when it parses as JSON, its text when it does not, and `null` when
there are no parts at all — a tool without an output contract answers that way,
and the `_meta` beside an empty `content` is protocol metadata, never the answer.
Several parts, an image or audio pass through whole — picking one of many would
be inventing an answer.


## Local application over a unix socket

A CLI compiled from contracts can target a local desktop or daemon host over its unix socket using
`implementRemote`, `createUnixClientTransport`, and application-owned `globalOptions` (for example
`--socket` or `--dev`). `services` and `runtimeTools` factories receive `(auth, globals)` so the
application computes the socket path for the selected variant and closes the transport after the
command finishes:

```ts
import { createHttpClient } from 'stitchkit'
import { createCli } from 'stitchkit/cli'
import { implementRemote } from 'stitchkit/remote'
import { createUnixClientTransport } from 'stitchkit/unix-client'
import { z } from 'zod'

let activeTransport: ReturnType<typeof createUnixClientTransport> | undefined

try {
  await createCli({
    name: 'myapp',
    version: '1.0.0',
    globalOptions: z.object({
      socket: z.string().optional().describe('Path to the local app unix socket'),
      dev: z.boolean().optional().describe('Target the development variant'),
    }),
    access: { open: 'remote' },
    services: (_auth, globals) => {
      const socketPath = globals.socket ?? resolveVariantSocketPath(globals.dev === true)
      const transport = createUnixClientTransport({ socketPath })
      activeTransport = transport
      const client = createHttpClient({
        baseUrl: 'http://local-app',
        fetch: transport.fetch,
        headers: { 'x-client-name': 'myapp-cli' },
      })
      return [implementRemote(appContract, client)]
    },
  })
} finally {
  await activeTransport?.close()
}
```

When a remote call over `createUnixClientTransport` fails, the CLI preserves the transport's
delivery guarantee as distinct error codes and default exit codes:

- **`not-dispatched` (exit `9`)** — `UNIX_CONNECT_FAILED`, `UNIX_TARGET_REFUSED`,
  `UNIX_CLIENT_CLOSED`, `UNIX_CONNECTION_LIMIT`, `UNIX_REQUEST_TOO_LARGE`. The request never
  reached the application (`Not executed: application is not listening on "<path>"` or target
  refusal); scripts can safely start the application and retry.
- **`possibly-dispatched` (exit `10`)** — `UNIX_DELIVERY_UNCERTAIN`, `UNIX_HEADERS_TIMEOUT`. The
  request left the client and the connection dropped or timed out before response headers arrived
  (`Outcome unknown, not retried: ...`). Endpoints without `idempotent: true` (other than unflagged
  `GET`/`HEAD`) are never retried automatically; inspect application state before repeating.
- **`response-received` (exit `1`)** — `UNIX_RESPONSE_TOO_LARGE`, `UNIX_HEADERS_TOO_LARGE`,
  `UNIX_RESPONSE_ABORTED`, `UNIX_REDIRECT_REFUSED`.

## Auth parity

Every managed CLI (any `createCli` / `createCliInvoker` with `services` or
`runtimeTools`) requires an explicit `access` policy — guard scoped commands
with the same `createAuthHook` your HTTP server uses via
`access: { gate: { beforeHandle: authHook } }`, and inject the identity through
`context` so `resolveFromContext` can read it:

```ts
const authHook = createAuthHook({ /* resolve, resolveFromContext, rules */ })

await createCli({
  name: 'myapp',
  version: '1.0.0',
  resolveAuth: () => resolveIdentityFromToken(process.env.MYAPP_TOKEN),
  context: (identity) => ({ user: identity }),      // resolveFromContext reads this
  access: { gate: { beforeHandle: authHook } },     // same policy; HTTP wires it as authorize
  services,
})
```

Omitting `access` (or passing an empty object or legacy `lifecycle`) is both a
type error and a startup `TypeError` before the first command executes
([ADR 0311](../decisions/0311-planned-breaking-release-access-expose-and-clean-boundaries.md),
amending [ADR 0014](../decisions/0014-tool-http-parity.md)). When a CLI talks
only to a remote server that enforces its own auth, or serves a deliberately
public or local-operator surface, declare that explicitly with
`access: { open: 'remote' | 'public' | 'local-operator', afterHandle? }`.
A native-only CLI (only `commands`, no `services` or `runtimeTools`) takes no
`access`.

## Typed context

For a peer-free CLI, import `createCli` directly from `stitchkit/cli` and
annotate the `context` factory's return type against your app's context shape
— no optional peers are loaded:

```ts
import { createCli } from 'stitchkit/cli'

await createCli({
  name: 'myapp',
  version: '1.0.0',
  services,
  access: { gate: { beforeHandle: authHook } },
  context: (identity): { user: User | undefined } => ({ user: identity }),
})
```

If your application already installs `@modelcontextprotocol/server` and mounts
MCP, peer-free agent tools (`mountAgentTools`), and CLI surfaces together, you
can also pin the shared context type once via `createToolkit<AppContext>()`
from `stitchkit/tools/toolkit` — the tool-side mirror of `createImplement`
([ADR 0017](../decisions/0017-typed-tool-context.md),
[ADR 0284](../decisions/0284-the-tools-barrel-loads-no-optional-peer.md),
[ADR 0338](../decisions/0338-toolkit-stays-free-of-ai-peer.md)). It stays free
of the `ai` peer; callers needing an AI SDK `ToolSet` use `mountAgent` from
`stitchkit/tools/agent`:

```ts
import { createToolkit } from 'stitchkit/tools/toolkit'

const tools = createToolkit<{ user: User }>()
await tools.createCli({
  name: 'myapp',
  version: '1.0.0',
  services,
  access: { gate: { beforeHandle: authHook } },
  context: (identity) => ({ user: identity }),   // checked against { user: User }
})
```

## Remaining boundary

File-upload (`multipart`) contract endpoints remain CLI-invisible, the same as
on MCP/Agent: their wire body is not a JSON tool form. Model file-oriented
application behavior as a managed pathless command, or binary-only behavior as
a native command. Streaming (SSE) output is not yet piped to stdout.

## Active decisions

The current CLI parsing, routing, view-checking and runner contract is governed
by:

- [ADR 0083](../decisions/0083-cli-composes-managed-and-native-commands.md) — composition of contract, runtime and native commands with lazy credential-free native startup.
- [ADR 0289](../decisions/0289-a-managed-command-owns-its-terminal-result-and-a-stream-is-a-command.md) — managed `results` presentation/exit policies, `--schema` and streaming CLI commands.
- [ADR 0295](../decisions/0295-quiet-suppresses-profile-selection-notices.md) — `--quiet` suppresses inferred-profile notices before and inside `createCli`.
- [ADR 0296](../decisions/0296-framework-options-reserve-their-cli-spellings.md) — framework option spellings are reserved and cannot be declared as command names.
- [ADR 0310](../decisions/0310-one-model-for-cli-invocation-and-json-schema-keywords.md) — single-pass `scanCliInvocation`, exhaustive JSON Schema keyword table, pre-call view column checks, shared runner and removal of the ADR 0296 transitional refusal:
  - **Boolean case policy:** inline boolean words (`true`/`1`/`yes`/`on`, `false`/`0`/`no`/`off`) and separate adjacent boolean tokens (`true`, `false`) are matched **case-insensitively** (`--quiet TRUE cmd` sets `quiet: true` and selects `cmd`); invalid inline values such as `--quiet=maybe` fail with exit code 2 before any profile notice is printed.
  - **Broken boolean boundary:** adjacent `--flag false` remains a value (`inspect --dry-run false` executes `inspect`), but a bare boolean framework flag separated from `true` or `false` by a stripped token (a command name or an application option — `--dry-run inspect false` or `inspect --dry-run --profile demo false`) is refused with exit code 2, zero handler calls, and a hint to pass `--flag=false` or `-- false`.
  - **Passthrough coercion:** untyped passthrough flags coerce only `true`/`false` and numbers (`--mode on` stays `"on"`).
