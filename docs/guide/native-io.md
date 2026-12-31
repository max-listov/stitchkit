---
title: Bounded commands and file guarantees
description: Native IO for Bun and Node with an explicitly chosen durability, safe bounds and a caller-owned lifetime.
type: guide
status: active
created: 2026-10-01 20:44 +07:00
updated: 2026-12-25 18:05 +04:00
---

# Native IO

Shortest working example: publish a file atomically, then run one bounded command.

```ts
import { writeFileAtomic } from 'stitchkit/files'
import { runNativeCommand } from 'stitchkit/process'

await writeFileAtomic('/srv/app/state.json', '{"version":2}')
const { exitCode, stdout } = await runNativeCommand({
  executable: '/usr/bin/git', args: ['rev-parse', 'HEAD'], cwd: '/srv/app',
  capture: true, maxOutputBytes: 4096, timeoutMs: 5000,
})
console.log(exitCode, new TextDecoder().decode(stdout))
```

A program that only writes files takes `writeFileAtomic` from `stitchkit/files/atomic`. It is the same function, and
neither Zod nor the managed files load with it: about 3 300 objects of memory and not 21 700.

When the answer is text, `runTextCommand` is shorter: [a command that answers in text](#a-command-that-answers-in-text).

The examples use public imports and run the same in Bun >= 1.4 and Node >= 22.3.

## Writing a file

```ts
import { writeFileAtomic, AtomicFilePublicationError } from 'stitchkit/files'

try {
  await writeFileAtomic('/srv/app/receipt.json', JSON.stringify({ id: 'receipt-1' }), {
    replace: false,
    mode: 0o600,
    durability: 'directory',
  })
} catch (error) {
  if (error instanceof AtomicFilePublicationError) {
    // The target is already visible. Check the receipt before deciding whether to retry.
    console.error(error.phase, error.cause)
  } else throw error
}
await writeFileAtomic('/srv/app/state.json', '{"version":2}', {
  replace: true, durability: 'directory',
})
// When a privileged process (e.g. root) updates a private config owned by a service user:
await writeFileAtomic('/etc/app/node.json', '{"version":2}', {
  mode: 0o600, owner: 'preserve',
})
// Or set an explicit POSIX owner on creation or replacement:
await writeFileAtomic('/etc/app/node.json', '{"version":2}', {
  mode: 0o600, owner: { uid: 1000, gid: 1000 },
})
```

The defaults are `replace: true`, `durability: 'file'` and `mode: 0o600`: file fsync and atomic
replacement. `durability: 'none'` skips every sync. `'directory'` runs the full sequence: write all
bytes, optional descriptor `fchown`, exact descriptor `fchmod`, file fsync, rename (replace) or link
(create), remove the staging link, parent directory fsync. `writeFileAtomicSync` takes the same
options and runs the same order. Create fails with the native `EEXIST` when the target exists, is a
symlink, or a concurrent writer won. Never turn that refusal into a replace automatically.

`owner: 'preserve'` inspects an existing regular file at `target` with `lstat` (never following a
symlink; missing or non-regular targets keep the kernel default) and cannot be combined with
`replace: false`. `owner: { uid, gid }` validates numeric POSIX IDs (`0..4294967294`; `0xffff_ffff`
is refused because POSIX `fchown` treats `(uid_t)-1` as a no-op). Both forms compare against the
staged descriptor's actual `fstat(fd)` — never guessing from `process.getuid()`/`process.getgid()`
— call `fchown` strictly before `fchmod(mode)` and `fsync`, narrow the staging creation mode to
`mode & 0o700` while ownership is pending, remove the staging file on any error (including `EPERM`
and `EACCES`), and rethrow the original system error untouched. With `replace: false`,
`idempotent: true` and an explicit `owner`, an existing target satisfies the idempotent check only
when its bytes, mode and `(uid, gid)` all match (while a staging `fchown` failure such as `EPERM`
still fails before publication). Ownership options are refused explicitly on Windows.

`AtomicFilePublicationError.published === true` tells a visible target from an unconfirmed
acknowledgement. `phase` is `cleanup`, `directory-sync` or `directory-close`; the primary cause is
kept in `cause`. An error before publication leaves the previous target untouched. Cleanup errors are
secondary to the primary error. While a create is in flight a second hardlink briefly exists, so a
strict single-link reader may refuse in that window.

### Abandoned staging files

The bytes are staged beside the target under `.stitchkit-<24 lowercase hex>.tmp`, the same name for
`writeFileAtomic`, `writeFileAtomicSync`, the managed writer and the chunk spool. A process killed
between the staging and the publication (SIGKILL, OOM, power loss) leaves that file behind, and no
later write removes it: a random name alone cannot tell an abandoned write from one in flight.
Removing it is the caller's responsibility. A directory that does not exist yet has nothing to
sweep and yields `[]`; a file standing where the directory should be, or a denied listing, throws:

```ts
import { isAtomicStagingName, sweepAtomicStaging } from 'stitchkit/files'

// At startup, or before trusting that a directory holds only your own records:
const removed = await sweepAtomicStaging({ directory: '/srv/app/registry', olderThanMs: 60 * 60_000 })

// Skip staging files when listing a directory of your records:
const records = (await readdir('/srv/app/registry')).filter((name) => !isAtomicStagingName(name))
```

`olderThanMs` is required and must exceed the longest write in flight; a younger staging file is
left alone. The sweep removes only regular files, never follows a symlink and never enters a
subdirectory. The name form is a stable public contract: changing it is a breaking change of
`stitchkit/files`. An exclusive lock's `.lock-*.tmp` file is not an atomic-write staging file and
does not match.

Directory fsync is a native POSIX filesystem capability. Windows refuses it explicitly, and another
filesystem may refuse at open or sync. A check on Linux does not confirm macOS behavior, network
filesystems or survival of a power loss; the disk state is whatever the filesystem and OS guarantee.
`createManagedFileBoundary.write(..., { durable: true })` uses the same publish owner and parent sync;
its create stays a create, and `replace: true` allows replacement explicitly.

## What only your account may open

A directory for sockets, keys and a journal must be closed to other accounts, and `mkdir` with a mode
does that only when it makes the directory: one that stood there keeps its rights. One call gives the
directory in the state you rely on:

```ts
import { ensurePrivateDirectorySync, isOwnerOnly, readRegularFileSync } from 'stitchkit/files'

ensurePrivateDirectorySync('/srv/app/run')
const key = readRegularFileSync('/srv/app/run/operator.key', { accept: isOwnerOnly })
```

- Every level it makes is `0700` under any umask. Levels that stood there before are left alone.
- The directory itself is closed when others could read it. When others could write to it, or it is a
  link or belongs to another account, the call refuses: what lies in it may not be yours.
- `isOwnerOnly` asks the same of a file: it belongs to this account, and nobody else can open it. As
  `accept` it looks at the descriptor the bytes are read from. A check of an installation gives it the
  answer of `stat`.

## A unix socket private from birth

When access to a socket is the credential, the socket must never exist with wider rights. `bind(2)`
accepts no mode — a socket file takes its rights from the process umask — so `chmod` after `listen`
leaves the umask rights (`0755` under `022`) on disk until it runs, and a process watching the path
sees them even when `chmodSync` is the very next line. `bindUnixSocket` binds under a umask narrowed
to exactly `mode` for one synchronous call and restores it before any other JavaScript runs:

```ts
import { createServer } from 'node:http'
import { bindUnixSocket } from 'stitchkit/files'

// Bun
const server = bindUnixSocket({ path: '/run/app/door.sock', mode: 0o600 }, (path) =>
  Bun.serve({ unix: path, fetch: () => new Response('ok') }),
)

// Node (and Bun's node:http) — the bind happens inside `listen`; its error arrives on 'error'
const door = createServer(handler)
bindUnixSocket({ path: '/run/app/door.sock', mode: 0o600 }, (path) => door.listen(path))
```

`createServer({ unix: { path, mode } })` from `stitchkit/server` binds through the same function.

- The path must be free: whatever stands there after the call was created by it. Remove a stale
  socket first (`createServer` probes and reclaims one); an existing file is refused before anything
  binds.
- After the call the path must be a socket with exactly `mode`, or the call throws. A bind that
  failed (Node and Bun report a `listen` error asynchronously), one that binds later than the call,
  and a directory whose default ACL — not the umask — decides the rights all end here; a socket born
  with other rights is removed first, so no client reaches it by path. The listener your `bind`
  started is yours to stop.
- The umask is process-wide. A file another thread creates during the call is born at most as
  permissive as the socket — narrower, never wider. Work that needs the normal umask, a child
  process above all, runs before the call, not inside `bind`. A Node worker thread cannot set the
  umask and gets that error.

## Strict reads

```ts
import { createManagedFileBoundary } from 'stitchkit/files'

const files = await createManagedFileBoundary({ root: '/srv/app', maxReadBytes: 64 * 1024 })
const source = await files.read('receipt.json', {
  rejectSymlinks: true, singleLink: true, stable: true, observe: true,
})
console.log(source.observation) // dev, ino, size, nlink, mtimeMs, ctimeMs
const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source.bytes))
// Schema parsing and digest checks belong to the application.
```

Without options the result is `{ ref, bytes }` and a trusted in-root symlink or hardlink is
allowed. `rejectSymlinks` refuses a symlink at the requested leaf, `singleLink` checks `nlink` of
the opened descriptor, `stable` compares dev/ino/size/mtime/ctime/nlink around the byte read, and
`observe` adds the metadata. These refusals are distinct: `FILE_NOT_FOUND`, `FILE_NOT_REGULAR`,
`FILE_UNSAFE_LINK`, `FILE_TOO_LARGE`, `FILE_CHANGED`, `FILE_UNSUPPORTED` and `FILE_IO_ERROR`. Abort
keeps the caller's reason. A nonblocking open lets a FIFO be refused without waiting for a writer.
Bytes are bounded while reading, including a file that grows, not only by the initial stat. Chunk
allocation is at most `maxBytes + 1 + 64 KiB` and the flattened result at most `maxBytes`. The
descriptor closes on success, refusal, abort and IO error. A close error keeps the primary read error;
after a successful read a close error is returned to the caller.

The root and its ancestors belong to a trusted actor. These options do not give
descriptor-relative containment against a hostile concurrent ancestor replacement, and there is no
switch to treat ancestors as safe: the portable owner has no such capability. Metadata stability does
not prove an immutable snapshot against an arbitrary hostile writer; use an application lock or
immutable publication.

## Hear of a changed file

```ts
import { readFileSync } from 'node:fs'
import { watchFile } from 'stitchkit/files'

const read = () => use(readFileSync('/srv/app/words.txt', 'utf8'))
const stop = watchFile('/srv/app/words.txt', read, { onError: (error) => console.error(error) })
read()
```

`watchFile` calls back after the file was written, replaced, removed or made, and has no timer while
nothing happens. It follows links and directories that are not there yet. Start it before the first
read, so that nothing falls between the two. It may also call when nothing changed, so compare what you
read. A file written in several steps is told once, 50 ms after the first of them (`settleMs`).

`onError` hears once that the system refuses to watch, for example at its limit of watchers; it is
tried again after a growing pause. With `keepAlive: false` the watch does not keep the process alive.

The directory that holds the file may be replaced as a whole, by two renames: that is told, and so is what is
written in the new one. A directory above that one is not followed this way, nor one that lies in the root of
the disk.

So it listens to the directory of the file and to the one above. Other entries that are written there all the
time wake the process too, without a call. On a Mac that goes for everything below those directories. Give
such a file a directory of its own, in a place that is quiet.

The system tells only of changes made on this machine. A file on a network disk that another machine
writes is not told of.

### Watches of your own on a Mac

On a Mac one `fs.watch` is not independent of another. When any of them is opened or closed, the system
tells nobody of what is written in that moment, not even later. So open every watch of a process at one
place, and look yourself when something may have been missed:

```ts
import { watching } from 'stitchkit/files'

const watch = watching.open('/srv/app/inbox', () => readInbox())
const forget = watching.onMissed(() => readInbox())
```

`onMissed` calls once for many openings and closings, after they are over, with the time at which the first
of them began. Where they follow each other without a pause it calls every five seconds meanwhile
(`everyMs`), and never more often. `heard()` resolves when what is written from
now on is heard. On other systems `onMissed` is never called. A watch that is kept open disturbs nobody,
so do not open it anew after each event. `watchFile` and the rest of this package follow the same rules.

For a config of a running service take [`startConfigReloader`](../api/reference.md#in-process-config-reloader)
with `createJsonConfigSource`, which uses it.

## Commands

```ts
import { runNativeCommand } from 'stitchkit/process'

const captured = await runNativeCommand({
  executable: '/usr/bin/git', args: ['rev-parse', 'HEAD'], cwd: '/srv/app',
  envPolicy: 'declared-only', env: { PATH: '/usr/bin:/bin' },
  capture: true, maxOutputBytes: 4096, timeoutMs: 5000,
})
console.log(captured.exitCode, new TextDecoder().decode(captured.stdout))

const lifetime = new AbortController()
await runNativeCommand({
  executable: '/usr/bin/git', args: ['status'], signal: lifetime.signal,
  ownerLoss: 'terminate', // also stop its group if this JavaScript process is SIGKILLed
  onOutput: async (bytes, channel, outputSignal) => {
    outputSignal.throwIfAborted()
    await output.write(bytes, channel, outputSignal) // application-owned bounded sink
  },
})
```

To read output as it appears, use `streamNativeCommand`: the same owner, group ownership, `stop`
policy and bounds, with the output as `ReadableStream<Uint8Array>`.

```ts
import { streamNativeCommand } from 'stitchkit/process'

const lifetime = new AbortController()
const command = streamNativeCommand({
  executable: '/usr/bin/tail', args: ['-f', '/var/log/app.log'], signal: lifetime.signal,
})
void command.stderr.cancel() // not interested: dropped, the command keeps running
for await (const bytes of command.stdout) handle(bytes) // a slow reader slows the child
await command.result // settles like `runNativeCommand`; `stop()` ends the group and waits for it
```

The streams own `capture`, `onOutput` and `stdio`; passing one is refused. Each stream queues up to 1 MiB, so
a small output can be read in any order, even after `result`; past that an unread stream fills its pipe
and holds the command, and its `result`, until the signal or `timeoutMs`, so read large outputs
concurrently or cancel the stream you ignore. Cancelling a stream drops its later bytes and leaves the command running. When the
command fails or is stopped, both streams error and the bytes still queued are dropped.

A command needs a caller `signal` or a finite `timeoutMs` (1 to 2147483647 ms, the native timer
range; a larger value is refused, never turned into 1 ms). `timeoutMs` counts from the moment the
command started. A guarded command (`ownerLoss: 'terminate'`) first starts its guard; that start is
bounded by `timeoutMs` or 5 seconds, whichever is longer, and does not use the command's budget. Streaming runs for the caller's lifetime,
with no hidden 60-second timeout or 1 MiB output limit. `capture` defaults to false; `true` requires
`maxOutputBytes` for the combined stdout and stderr. The limit counts source bytes; the API returns
`Uint8Array` and does not decode invalid UTF-8. The result holds the observed `exitCode: number | null`
and `signal: string | null`; a signal termination is never turned into an invented exit code.
`maxOutputBytes` may bound streaming too. `stdin` is bytes bounded by `maxStdinBytes` (default 1 MiB).
`envPolicy` defaults to `declared-only`: no `env` means an empty environment, and `ambient` inherits
explicitly. The application owns cwd and executable policy; the primitive launches a native
executable and never creates a shell.

`NativeCommandError.reason` classifies a limit error by machine: `deadline` when the command's own
`timeoutMs` expires, `output-budget` when the combined stdout and stderr bytes exceed the limit, in
capture or streaming, and `stdin-budget` when a streamed `stdin` exceeds `maxStdinBytes`. All three
keep `code: 'COMMAND_LIMIT'`; `message` is for diagnosis, not for protocols. `COMMAND_UNAVAILABLE`
and `COMMAND_CLEANUP` have no reason. A caller abort and a sink failure keep the original error.
When cleanup fails, the original limit and its reason stay inside the `AggregateError` cause.

```ts
import { NativeCommandError } from 'stitchkit/process'

try {
  await runNativeCommand({ executable: '/usr/bin/git', args: ['status'], timeoutMs: 5000 })
} catch (error) {
  if (error instanceof NativeCommandError && error.code === 'COMMAND_LIMIT') {
    if (error.reason === 'deadline') console.error('Command timed out')
    if (error.reason === 'output-budget') console.error('Command produced too many bytes')
    if (error.reason === 'stdin-budget') console.error('Streamed stdin exceeded maxStdinBytes')
  }
  throw error
}
```

The constructor is `new NativeCommandError(code, message, { cause })`; it accepts
`{ cause, reason: 'deadline' | 'output-budget' | 'stdin-budget' }` only for `COMMAND_LIMIT`. The
owner always sets the reason for its own limits. An error a caller constructs without a reason gets
none inferred from the text; its `reason` is `undefined`.

Output is read with backpressure, stdout and stderr separately: one running sink per channel plus a
bounded native Readable buffer, with no accumulation of the whole history while streaming. The
callback receives the lifetime signal. Abort releases the wait even for a callback that ignores the
signal, but it cannot cancel third-party work the callback continues after the abort. A sink must
cancel its own IO, must not keep an unbounded history and must not change shared descriptor flags.
After an abort the owner starts no new callbacks. Normal completion waits for all bytes and sinks.

Cleanup uses the POSIX process group under the `stop` policy, then KILL; `cleanupTimeoutMs`
(default 2000, maximum 30 000) bounds the wait for close after the signals. On
Darwin a transient `EPERM` when signalling a group can mean zombies the OS reaper has not collected
yet. The retry is bounded by `cleanupTimeoutMs`; success needs a delivered signal or `ESRCH`, and a
permanent refusal is kept in the cause. The close of every owned pipe and the leader's exit are
observed separately, including the absence of a shared `child.close` during teardown. The caller or
sink cause is kept; a cleanup failure is a `NativeCommandError` with `COMMAND_CLEANUP` and an
`AggregateError` cause. Even an exited parent does not exclude a helper that holds a pipe. Windows refuses with `COMMAND_UNAVAILABLE`; a descendant that has left the session of the command with `setsid` is outside this capability. `runNativeCommand` and `streamNativeCommand` provide one-shot execution, not a PTY or an OS daemon host; for an in-process sidecar child tied to a `createApplication` lifecycle, compose `managedSubprocessResource` below (OS-level supervision stays in `stitchkit/service-host`).

### A command that answers in text

Most commands of an application say a line or two, and one that fails says why. `runTextCommand` is `runNativeCommand` for them:

```ts
import { runTextCommand } from 'stitchkit/process'

const { stdout } = await runTextCommand({
  executable: '/usr/bin/git', args: ['rev-parse', 'HEAD'], cwd: '/srv/app', timeoutMs: 5000,
})
const head = stdout.trim()
```

- **An end that is no answer is a refusal.** Any other code than 0, or a signal, throws `TextCommandError`. Its `message` has the last words of the command, its `result` all of them.
- **A command that is stopped is refused too,** by `timeoutMs` or by the size of its output: `TextCommandLimitError`, with the `code` and `reason` of `runNativeCommand` and everything the command said until then in `result`.
- **`exitCodes` names what is an answer:** `[0, 1]` for `grep`, or `'any'` when you decide yourself.
- **The output stays as it was written.** Nothing is trimmed. More than 1 MiB on both channels together is refused; `maxOutputBytes` sets another bound.
- **`stdin` takes a string** as well as bytes or a stream.

Every other option is the one of `runNativeCommand`, with the same defaults: an environment that is not declared does not reach the command.

### Managed in-process sidecar subprocess (`managedSubprocessResource`)

`managedSubprocessResource` composes `streamNativeCommand` into a `ManagedResource` for `createApplication` while keeping `stitchkit/application` browser-safe ([ADR 0156](../decisions/0156-a-schema-a-browser-cannot-import-is-not-a-contract.md), [ADR 0350](../decisions/0350-managed-subprocess-resource-supervisor.md)):

- Enforces `group: 'own'`, `ownerLoss: 'terminate'` (an abrupt `SIGKILL` of the parent kills the child process group with zero orphans), `descendants: 'terminate-after-leader'`, and `envPolicy: 'declared-only'` by default.
- Actively drains both `stdout` and `stderr` concurrently from spawn (cancelling both streams immediately when `onOutput` is absent, or delivering raw `Uint8Array` chunks with isolated error handling when present) so multi-megabyte log streams never stall on the 1 MiB pipe buffer.
- Gates `start().ready` (and therefore downstream `dependsOn` resources and `activate()`) on an optional sequential `readiness.probe` (for example connecting to a Unix domain socket), reporting `degraded` until ready and `healthy` once ready.
- Restarts unexpected exits under exponential `backoff` (`createBackoff`), resets backoff and `consecutiveFailures` only after `crashLoop.stableAfterMs`, and opens the crash-loop breaker (`state: 'failed'`, `breakerOpen: true`, `health: 'unhealthy'`, rejecting `completion` with `ManagedSubprocessError('CRASH_LOOP_OPEN')`) when either the monotonic `windowMs` count or `consecutiveFailures` exceeds `maxRestarts`.
- Publishes lifecycle state to an optional `ActivityProjection` (directly with `MANAGED_SUBPROCESS_ACTIVITY_STAGES` or via `{ projection, stages }`), keeps the running sidecar alive during `stopAdmission` while dependants drain, and clamps `close(context)` grace to `context.deadlineAt` before escalating to process-group `SIGKILL`.
- Reports `pid` from `onLeaderStarted` (the package owner-loss guard / group-leader PID under `ownerLoss: 'terminate'`).

```ts
import { createActivityProjection, createApplication } from 'stitchkit/application'
import {
  MANAGED_SUBPROCESS_ACTIVITY_STAGES,
  managedSubprocessResource,
} from 'stitchkit/process'

const activity = createActivityProjection({
  id: 'worker-sidecar',
  stages: MANAGED_SUBPROCESS_ACTIVITY_STAGES,
})

const sidecar = managedSubprocessResource({
  id: 'worker',
  command: { executable: '/usr/local/bin/worker-daemon', args: ['--socket', '/tmp/worker.sock'] },
  readiness: {
    timeoutMs: 10_000,
    intervalMs: 100,
    probe: async ({ signal }) => probeSocket('/tmp/worker.sock', signal),
  },
  activity,
})

const app = createApplication({ id: 'desktop-head', resources: [sidecar] })
await app.start()
```

### A command that ends with its owner

`ownerLoss: 'terminate'` binds the command group to this JavaScript process even when it cannot run
cleanup. A package-owned guard becomes the process-group leader, starts the requested executable in
that group and holds one end of a private inherited kernel channel. The caller holds the other end.
`SIGKILL`, a crash or any abrupt caller exit closes that end; EOF makes the guard KILL its own group.
There is no liveness polling and no later PID lookup. Because the guard is still the group leader
when it signals, its PGID cannot have been reused by a neighbour. The option is available on Linux
and Darwin under Bun and Node, requires `group: 'own'`, and other platforms refuse it with
`COMMAND_UNAVAILABLE`. It adds one short-lived process and one descriptor per guarded command, so it
is opt-in. `onLeaderStarted({ pid, commandPid })` reports the guard, which leads the group, and the
command itself. To hold a command with `SIGSTOP`, signal `commandPid` and not the group: a guard that
is stopped does not see that its owner is gone, and both stay. Output, stdin,
exit status, deadlines, cancellation and `onLeaderSettled` retain the requested command's behaviour.

An unbundled application already launches the package's own guard module. A single-file bundle or
compiled executable (`bun build --compile`, including `--bytecode`) whose application entry owns
argv routing must load the narrow bootstrap before its dispatcher and skip dispatch when it claims
a private package invocation. This is especially relevant when the full command runner stays behind
a dynamic import:

```ts
import { bootstrapPackageProcess } from 'stitchkit/process/bootstrap'

if (!bootstrapPackageProcess()) {
  await dispatch(process.argv.slice(2)) // may lazy-import `stitchkit/process`
}
```

The bootstrap carries the package-owned invocations into the bundle or compiled executable: the
owner-loss guard, the process root of [work launched in its own boundary](#work-in-its-own-boundary), and a
[command without the rights of its service](local-service.md#start-code-that-is-not-yours).
In a `bun build --compile` binary, StitchKit self-invokes `process.execPath` without duplicating
the virtual bundle entry in argv. The intermediate guard or root never runs with the environment of the
command, compiled or not: it has a few variables of the process that starts it, such as `PATH` and
`TMPDIR`, and the command alone gets its own. So `BUN_OPTIONS`, `NODE_OPTIONS`, `LD_PRELOAD` or
`BUN_BE_BUN` in `env` act on the command and on nothing before it. `bootstrapPackageProcess()` returns
`false` for application argv and `true` only for a private invocation the package serves, so the
application does not read a flag or filename. The built file is self-contained; no installed
`node_modules` is needed beside it.

#### The guard of a built entry

Keep the package installed where you can, in a `node_modules` above the built file, as a server of
a workspace has it anyway. The guard is then the small native program of the package. Without it, each command
with `ownerLoss: 'terminate'` starts the whole built file a second time, which costs a large one seconds of a
slow processor and its memory. The host says so once, as a process warning with the code
`STITCHKIT_OWNER_LOSS_GUARD_MISSING`. If the package is elsewhere, name the program yourself before the first
command:

```sh
STITCHKIT_OWNER_LOSS_GUARD=/opt/stitchkit/native-guard/bin/owner-loss-guard-linux-x64
```

A Mac has its own two, `owner-loss-guard-darwin-arm64` and `owner-loss-guard-darwin-x64`, and the same warning.

A program compiled into one file has no package beside it and is its own guard: every such command starts the
whole program once more, with the memory of a Bun. `buildBunProgram({ guard: true })` puts the small guard beside
it, as `<program>-guard`, and it is used from there ([guide](local-service.md#give-it-a-small-guard)).

#### Verifying a built entry

Integration tests that check a built bundle or compiled executable for `bootstrapPackageProcess()`
should call `probeBootstrapPackageProcess` from `stitchkit/testing` instead of passing private
guard flags, control file descriptors or carried environment variables by hand:

```ts
import { probeBootstrapPackageProcess } from 'stitchkit/testing'

const ok = await probeBootstrapPackageProcess({
  entry: 'dist/index.js',
  executable: '/bin/echo',
  args: ['ready'],
})
// ok.outcome === 'started', ok.exitCode === 0, ok.stdout === 'ready\n'

const missing = await probeBootstrapPackageProcess({
  entry: 'dist/index.js',
  executable: '/nonexistent-command',
})
// missing.outcome === 'unavailable', missing.exitCode === 127
```

Pass `kind: 'compiled'` when `entry` is a `bun build --compile` binary. If the built entry skips
`bootstrapPackageProcess()`, the probe returns `outcome: 'ignored'` rather than `'started'` or
`'unavailable'`.

### Stopping a command: the `stop` policy

A caller abort, the `timeoutMs` deadline, an exceeded output budget and a failing sink all stop the
command the same way, by its `stop` policy:

| field | meaning |
|---|---|
| `target` | `'group'`: `signal` goes to every member of the group. `'leader'`: `signal` goes to the leader alone; the leader's exit ends the grace at once. Required. |
| `signal` | `SIGTERM` (default), `SIGINT`, `SIGHUP`, `SIGQUIT`, `SIGUSR1` or `SIGUSR2`. KILL is not a stop signal: it is what the grace ends in. |
| `graceMs` | How long the leader (or the group) has to leave before the whole group gets KILL. 0 to 3 600 000 (one hour). Required. |
| `killOn` | Optional `AbortSignal`. Its abort stops the command with KILL to the whole group at once, also in the middle of a grace. |

Omitting `stop` means `{ target: 'group', signal: 'SIGTERM', graceMs: 100 }`; a command in the
caller's group (`group: 'caller'`) stops its leader alone, so its default is `target: 'leader'`
and a group target is refused (see [Terminal commands](#terminal-commands-inherited-stdio-and-the-callers-group)).

```ts
// Cooperative cancellation: the leader rolls its work back, its helpers are not asked.
await runNativeCommand({
  executable: '/usr/local/bin/migrate', args: ['apply'], signal: request.signal,
  stop: { target: 'leader', signal: 'SIGINT', graceMs: 15 * 60_000, killOn: shutdown.signal },
})
```

With `target: 'leader'` the rest of the group never receives the cooperative signal: they are
processes the leader started, and the leader decides what happens to them. Whatever is left in the
group when the leader exits, or when the grace ends, gets KILL, including a helper with its stdio
closed that no pipe would have revealed. A leader that has already exited is never signalled again.

The output pipes stay open until the stop sequence ends. Output a stopping command writes is read and
dropped, never passed to `onOutput` and never captured, so a leader that writes while it shuts down
does not meet a broken pipe. The result rejects with the abort reason once the group is gone and the
pipes are closed, so it can take `graceMs` plus `cleanupTimeoutMs` after the abort.

The grace is a timer inside the process that runs the command. Without `ownerLoss`, if that process
exits first, the timer is gone and the group, which is detached into its own session, keeps running.
Abort `killOn` in your shutdown path so a deliberate shutdown kills the group before exit. For an
abrupt-exit guarantee, choose `ownerLoss: 'terminate'`; for all groups in a service, let the service
supervisor own the wider boundary. Under systemd, keep `KillMode=control-group` (the default) so the
stop of the unit reaches every process in its cgroup, whatever its process group; launchd only kills
the job's own process group, which an unguarded detached command's group is not.

### Stopping a group and its descendants

A deadline, a cancellation and the loss of the owner under `ownerLoss: 'terminate'` end the whole
session of the command, not only its group. A compiler driver, or a shell with job control, gives
each process it starts a group of its own: those end too, by the same `stop` policy. A daemon that
called `setsid` is left alone, and `detached: true` of Node and Bun does the same. In a bundle built
without the [native addon](#public-native-packaging) one member can be missed on macOS: one
with a group of its own whose parent had ended before the stop began.

A process that the kernel does not let finish exiting, shown as `E` by `ps` on macOS, is not ended by
any signal. It is waited for until `cleanupTimeoutMs`. Then the command ends with `COMMAND_CLEANUP`,
the message names the process, or the group of the command, with its state, and the first failure is
in the `AggregateError` cause. After a leader that ended by itself nobody looks for such a process,
and the result of the command stands.

A group is signalled only while the kernel still reports members. `ESRCH` from the first signal,
or from the existence probe that follows it during the grace, means no member is left: no KILL
is sent afterwards, because a numeric group id that has vanished can already belong to an
unrelated group. A group that is still visible after the grace period receives KILL.

`descendants` declares what happens to processes the leader left running in its group once it has
exited successfully:

| `descendants` | After the leader exits |
|---|---|
| `'terminate-after-leader'` (the default) | The group is stopped right after `onLeaderSettled` returns and before the pipes drain: with `target: 'group'` by the same signal, grace, KILL sequence as cancellation; with `target: 'leader'` by KILL at once, since the leader has already exited. A descendant that had already left the group with `setsid` when the leader exited stays out of reach. |
| `'leave'` | Nothing. A helper started with its stdio detached keeps running. One that inherited stdout or stderr keeps the pipes open, and the command then waits for it until its deadline or abort. |

Omitting the option means `'terminate-after-leader'`: a command does not leak the helpers it
started. The result's `descendantsStopped` is `true` when the group still had members after the
leader exited and they were stopped, so a helper that was ended this way is visible to the caller
rather than only missing afterwards; under `'leave'` it is always `false`.

A real daemon detaches into its own session (`setsid`, as `daemon(3)` does), is no member of the
group and is unaffected, provided it has left the group **before the leader exits**. Leaving is
the daemon's own system call, and the group is stopped as soon as the leader's exit is observed,
so a helper started in the background races the leader:

| launched by the leader as | after the leader exits |
|---|---|
| `setsid -f helper` | usually survives: `setsid -f` forks and returns at once, and the child calls `setsid()` a moment later, so a leader that exits immediately can still catch it in the group (13 of 300 launches under CPU load) |
| `setsid helper &`, `(setsid helper &)`, `nohup helper &` | stopped: the leader usually exits before the background job has left the group |
| a launch the leader waits on until the helper reports it has left the group | survives |
| any of these under `descendants: 'leave'` | survives |

Start a daemon so that the leader waits for the session to exist before it returns: the helper
writes its pid, or prints a line, only after its own `setsid()`, and the leader waits for that.
Or declare `'leave'`. Declare `'leave'` only for a helper that has to outlive the command while
staying in its group:

```ts
await runNativeCommand({
  executable: '/usr/local/bin/start-helper', timeoutMs: 60_000,
  // the helper started here outlives this command on purpose
  descendants: 'leave',
})
```

A command in the caller's group (`group: 'caller'`) has no group of its own: `descendants` is
refused there and nothing is stopped after its leader exits. A command whose group this package did not create (a structural
launcher supplied by a host) has no group to stop, and `descendants` has nothing to act on there.


## Work in its own boundary

A machine that runs many launchers ends up with one service holding a hundred processes and no
answer to "who started this one". `stitchkit/service-host/work` launches a command in a boundary
of its own and declares who owns it:

```ts
import { inheritedWork, launchWork } from 'stitchkit/service-host/work'

const launch = await launchWork({
  owner: {
    launcher: 'session-host', // your launcher's own name
    id: session.id,           // unique among your live work on this machine
    label: session.title,
    project: session.project, // or null
    agent: session.agent,     // { harness, model, address } or null
    parent: await inheritedWork(), // the work this process itself runs in, or null
  },
  placement: { kind: 'transient-scope', manager: 'system', slice: 'caller' },
  command: { executable, args, env, stdio: 'inherit', signal: shutdown.signal },
})

launch.unit   // { manager: 'system', name: 'session-host-<id>.scope' }
launch.root   // { pid, instance } — the process the work started as
await launch.stop() // ends the whole boundary
```

The owner record is yours to keep and to serve to whoever asks; the package gives its schema
(`WorkOwnerSchema`), the launch and the check. Every field of the record is answered: `project`,
`agent` and `parent` take `null` as a declared "none", and a missing field is refused.

### The variable names, the boundary proves

The launched command and everything it starts inherit one variable, `STITCHKIT_WORK_ORIGIN`: a
small JSON value with the work's reference (`launcher`, `id`) and its boundary. A process that
leaves the boundary keeps the variable, and anyone can set it, so it is only a claim.
`checkWorkMembership({ pid, boundary })` asks the boundary itself:

| answer | meaning |
|---|---|
| `{ state: 'member', via }` | the process is in the boundary; `via` names the evidence (`cgroup`, `root`, `process-group`, `ancestry`) |
| `{ state: 'outside', observed }` | it is not, with the control group or the group and parent chain that was seen instead |
| `{ state: 'gone' }` | there is no such process |
| `{ state: 'unavailable', reason, cause }` | the boundary could not be asked; never read this as `outside` |

`readWorkOrigin()` parses the variable of the current process (`null` when absent; a value that
does not parse throws `WorkLaunchError` with reason `origin-unreadable`). `inheritedWork()` returns
the reference only when the current process is proven to be inside the boundary the variable
names — that is what a nested launcher declares as `parent`.

To find the owner of an arbitrary process on Linux, read its control group, take the `*.scope`
component and compare it with `workUnitName(record)` of each launcher's records. The unit name is
`<launcher>-<id>.scope`; it is computed one way and never parsed back, because two different
owners can spell the same name.

### Placement

Placement is always written out; a host that cannot make the boundary you asked for throws
`WorkLaunchError` with a `reason`, and nothing is started as a plain child instead.

| placement | boundary | holds |
|---|---|---|
| `{ kind: 'transient-scope', manager, slice, limits? }` | a transient systemd scope (Linux, systemd 236 or newer, cgroup v2) | every descendant, including one that called `setsid` |
| `{ kind: 'process-root' }` | a recorded root process (Linux and macOS) | the root, the process group it leads, and processes whose parent chain reaches the live root |

For a scope:

- `manager` is `'system'` or `'user'`. The user manager is reached through `XDG_RUNTIME_DIR`, or
  through `/run/user/<uid>` when that directory is the caller's own; otherwise the launch refuses
  with `user-manager-unreachable`. The system manager takes scopes from root only: a non-root
  caller is refused with `manager-unauthorized` before anything starts, because the system
  manager may let it start a unit and then deny stopping it (polkit asks for interactive
  authentication), which would leave work its launcher cannot end. Such a caller uses `'user'`.
- `slice: 'caller'` keeps the caller's own slice, and so the resource limits that slice carries; a
  caller with no slice under that manager is refused with `slice-unresolvable`. Any other value
  names a slice in full (`'build.slice'`).
- `limits` become properties of the unit: `memoryMaxMb`, `memorySwapMaxMb`, `cpuQuotaPercent`,
  `cpuWeight` and `runtimeMaxSeconds`.
- The command's arguments arrive as written. `systemd-run` would otherwise expand `${VAR}` and `$$`
  in them, so the scope is started with `--expand-environment=no`. systemd before version 254 passes
  them as written and does not know the option, so there it is left out.
- A launcher id that is still running refuses a second launch with `unit-exists`. The name is free
  again once the scope has emptied and the manager has collected it.
- A scope is not part of its launcher's service: restarting the launcher's service leaves its
  scopes running. Stop them with `launch.stop()` — or `systemctl stop <unit>` — when they must not
  outlive it.

`probeWorkBoundary(placement)` answers `{ state: 'available' }` or `{ state: 'unavailable',
reason, cause }` without launching anything.

A process root has one stated limit: a descendant that left the group with `setsid` **and** lost
its parent is `outside`. A scope would still hold it. Use a process root where there is no
transient scope — macOS, or a Linux host without systemd — and name it yourself: the package never
substitutes one boundary for the other. The root is a package-owned entry that measures its own
process instance, writes it into the variable and replaces itself with your command through
`process.execve`, so the root pid is your command's pid; the runtime must provide `process.execve`.
A single-file bundle or compiled executable (`bun build --compile`) carries that entry through
[`bootstrapPackageProcess()`](#commands).

### When another program does the spawning

A terminal multiplexer, a remote shell or another supervisor starts the command itself. Hand it
the wrapped command instead:

```ts
import { workCommand } from 'stitchkit/service-host/work'

const placed = await workCommand({ owner, placement, executable, args, env })
// placed.executable, placed.args, placed.env — run exactly these
```

`env` is written out (`{}` for none). For a scope the result extends it with `STITCHKIT_WORK_ORIGIN`,
and for the user manager with `XDG_RUNTIME_DIR`. A process root starts as this program first, so there
the variables of the command stand under other names: change them in the input, not in `placed.env`.
What the spawner adds, such as `TERM`, reaches the command. A bare executable name is found on the `PATH` the command
is given.

### What the launch's own signal stops

`command` takes the options of `runNativeCommand` except `group`, `ownerLoss` and
`onLeaderStarted`. Its `signal`, `timeoutMs` and `stop` policy act on the root's process group, as
they do for any command; `launch.stop()` ends the whole boundary — for a scope, through the
manager, which also ends processes that left the group. `launch.result` settles like
`runNativeCommand`.

## A contract operation in a process of its own

A handler that reads gigabytes holds the server's event loop while it reads, and every cheap
operation on that server waits behind it. `createOperationProcesses` runs such an operation in a
child process, one per call, on top of `runNativeCommand` and `streamNativeCommand`. What it
returns are ordinary contract handlers, so the operation is routed, gated and validated like any
other:

```ts
import { createOperationProcesses, runOperationProcess } from 'stitchkit/process'

// server
const processes = createOperationProcesses({
  command: { executable: process.execPath, args: [cliPath, '__operation'], envPolicy: 'ambient' },
  maxConcurrent: 2,              // a third call is refused, not queued
  maxResponseBytes: 8 * 1024 * 1024,
  timeoutMs: 60_000,
})
const service = implement(searchContract, {
  search: processes.unary(searchContract, 'search'),
  follow: processes.stream(searchContract, 'follow'),
  count: ({ input }) => countCheaply(input),   // stays in process
})

// the child: the same contract, the real handlers
if (process.argv[2] === '__operation') {
  process.exitCode = await runOperationProcess([implement(searchContract, realHandlers)])
}
```

- **The contract's schemas hold at the server.** The server validates the input before it starts
  a process — a bad call never costs one — and validates the answer against the output schema
  after; a stream item is validated against `stream.item` on its way out. The child receives the
  input the server already parsed and does not parse it again.
- **The call and the answer cross as JSON.** A schema whose parsed value JSON cannot carry — a
  `Date`, a `Map`, a `bigint` — cannot be an input or an output of such an operation: the value
  arrives as its JSON form and the output check refuses it. A call may weigh up to 64 MiB; bytes
  an operation works on belong in a file it is told the path of.
- **The call's end is the process's end.** The caller's abort (`ctx.signal`) stops the process
  group under the command's `stop` policy. A unary call also ends at `timeoutMs` with
  `REQUEST_TIMEOUT`. A stream's deadline is the contract's own `stream.lifetimeMs`: when it
  passes, the stream ends with `STREAM_LIFETIME_EXCEEDED` and the process is stopped; without it
  a stream lives until it ends or its reader leaves.
- **The answer is bounded.** `maxResponseBytes` bounds the whole answer of a unary operation and
  each item of a stream; more is `OPERATION_RESPONSE_TOO_LARGE`. Only stdout counts: what the
  child writes to stderr does not spend the answer's budget.
- **The count is bounded.** A call beyond `maxConcurrent` is refused with `503 OPERATION_BUSY`
  (`retryable: true`) at once. There is no queue: a queue without a bound is the same memory the
  process boundary was meant to protect. A call that cannot start gives its slot back.
- **A stream delivers as it produces.** `processes.stream` yields each item when the child
  writes it.

A refusal the child's handler throws arrives as that same `AppError` — code, status, details,
hint and retryability — for a unary call and in the middle of a stream alike. A process that
dies, writes something that is not an answer, or cannot start is `OPERATION_PROCESS_FAILED`; the
last 16 KiB of its stderr stay in the error's cause for the log and never reach the caller.
`processes.active` reports the calls running now. The child reads one call from stdin and writes
its answer to stdout, so its handlers must not print there.

## Replacing hand-written wrappers

An atomic-file wrapper becomes one `writeFileAtomic` call with the chosen options. A bounded
regular-file read becomes `files.read`; JSON and schema parsing, receipt conflicts, journal rotation
and application locks stay with the application. A spawn, drain, capture and cancellation wrapper
becomes `runNativeCommand`; shell policy, command admission, logging, redaction, the bytes-to-text
decoder and the operator sink stay with the application. Long signal-only commands stay streaming;
bounded tar or capture commands get their own explicit limits.

A child the caller holds until it exits is the same call. A host that forwards its own SIGTERM
passes an abort signal and `stop: { target: 'leader', signal: 'SIGTERM', graceMs }`. It records the
pid in `onLeaderStarted({ pid })`, which runs once right after the leader exists (a throw stops the
command with that error), and the leader's exit code and signal in `onLeaderSettled`: `'exit'`
when the leader ended on its own, `'stopped'` with the same fields when the guardian stopped it.
It reads stderr through `onOutput` or `capture` with `maxOutputBytes`. `drainTimeoutMs` bounds how
long the output pipes may stay open after the leader exited: a holder that left the group with
`setsid` keeps them open, and without the option the command waits for it until `timeoutMs` or
the signal; with it the command ends with `COMMAND_CLEANUP` (a holder inside the group is already
stopped by `descendants`). A worker whose whole group must stop on abort is the default
`target: 'group'`. Add `ownerLoss: 'terminate'` when the worker must also die after an abrupt host
loss; in that mode `pid` of `onLeaderStarted` is the package guard that leads the same group, and
`commandPid` the command itself. A command
that uses the caller's terminal is the next section. Importing one leaf does not make
installing the whole npm package smaller; choose a dependency after measuring packed size and its
dependency closure.

## Terminal commands: inherited stdio and the caller's group

An operator CLI that re-runs itself, or any command that prompts or prints in colour, needs the
caller's terminal itself rather than pipes. Two options give it that:

```ts
const { exitCode } = await runNativeCommand({
  executable: process.execPath, args: [cliPath, ...argv], envPolicy: 'ambient',
  signal: shutdown.signal,
  stdio: 'inherit',   // the command's stdin, stdout and stderr are the caller's: a TTY stays a TTY
  group: 'caller',    // it joins the caller's process group, so a Ctrl-C at the terminal reaches it
})
process.exitCode = exitCode ?? 1
```

`stdio: 'inherit'` hands the caller's three descriptors to the command; its bytes never pass
through this package, so `capture`, `onOutput`, `stdin`, `maxOutputBytes` and `drainTimeoutMs` are
refused by name with it, and the result's buffers stay empty.

`group: 'caller'` keeps the command in the caller's process group instead of a group of its own.
That is what an interactive command needs: the terminal sends Ctrl-C to its foreground group,
and a command in a group of its own is a background group there, which the kernel stops
(`SIGTTIN`) as soon as it reads the terminal. In the caller's group the command has no group of
its own, so:

- a stop signals the leader alone: `stop.target` is `'leader'` (the default here is
  `{ target: 'leader', signal: 'SIGTERM', graceMs: 100 }`), and `target: 'group'` is refused,
  because a group signal would reach the caller;
- `descendants` does not apply and is refused: what the leader leaves behind belongs to the
  caller's group, and `descendantsStopped` is always `false`;
- `ownerLoss` is refused: an owner-loss guard must lead a group that belongs only to the command;
- a Ctrl-C reaches the caller too; handle `SIGINT` in the caller when it must outlive the command.

The two options are independent: `stdio: 'inherit'` alone keeps colour and `isatty` for a command
that never reads the terminal, and `group: 'caller'` alone forwards Ctrl-C to a piped command.

## Resource-scoped launchers and shared owners

`onLeaderSettled(event, signal)` observes leader exit before inherited stdout/stderr pipes
close. A resource owner can stop its external scope there, allowing pipe drain to complete.
The callback runs once, with one of three events:

| `event.kind` | when | carries |
|---|---|---|
| `'exit'` | the leader ended on its own | `exitCode`, `signal` as the kernel reported them |
| `'stopped'` | the command was stopped (caller abort, `timeoutMs`, output budget, failing sink) and the leader's exit after the stop signals was observed | the stop's `cause`, and the leader's `exitCode` and `signal` (for example `SIGTERM`, or `SIGKILL` once the grace ended) |
| `'error'` | no exit of the leader was observed: it could not start, or its exit did not arrive within `cleanupTimeoutMs` | the `cause` |

A leader that ended on its own settles before the pipes drain; a stopped one settles after the
stop sequence, once its exit is known. A stop that comes after the leader already exited (a
deadline while a helper holds the pipe) does not change its `'exit'` event. Unavailable
executables, output sink failure and caller cancellation settle through the same owner. Synchronous native launch
failures such as `E2BIG` also return a rejected result after this bounded settlement;
schema-invalid and already-aborted inputs refuse before native ownership and do not invoke
the hook. A failing hook preserves both the initial launch error and cleanup cause.
`cleanupTimeoutMs` bounds
the callback after settlement starts; it never becomes a deadline for signal-only execution.
Honor the settlement signal; arbitrary user promises cannot be forcibly cancelled.

```ts
await runNativeCommand({
  executable: launcher,
  args,
  signal: scope.signal,
  onOutput: (bytes, channel, signal) => scope.write(bytes, channel, signal),
  onLeaderSettled: (event, signal) => scope.settle(event, signal),
});
```

`observeProcessInstance(pid)` returns `observed` with a `ProcessInstance`, or `unavailable`
with its cause. `probeProcessOwner(pid, recorded)` compares that evidence on the machine the
caller established: `matched`, `different-boot`, `reused-pid`, `pid-gone`, `legacy` or
`unavailable`. Missing/partial/denied evidence is not death. Supervisor tree fencing remains
the caller's job; a PID lifetime is not proof that its whole workload stopped.

`isProcessRunning(pid)` answers about a number without a record: whether any process with it runs now,
also one of another account. Use it instead of `process.kill(pid, 0)`, which succeeds for a process that
has exited and waits for its parent, and throws `EPERM` for a live one of another account.

Exclusive acquisition checks cancellation again before invoking the protected callback;
an aborted acquisition releases its newly owned lock without starting the callback.
Existing lock and reclaim-guard records are opened with nonblocking/no-follow flags,
must be regular files with one link, and are capped at 16 KiB. Descriptor metadata must
remain stable during the read. Unsafe records are not evidence of absence or permission
to reclaim. This bounds local record reads; it does not make a hung remote-filesystem
syscall interruptible or provide a snapshot against a hostile writer.

An exclusive lock applies exact requested permissions through its creating descriptor,
independent of umask. Default `0600` stays private. Shared `0640` requires a common group and
traversable directories; another UID also needs directory write permission to reclaim a
proven-dead owner's file.

The lock is published with its owner already recorded: the owner record is written to a
private temporary file in the lock's directory, then hard-linked to the lock name. `link`
fails with `EEXIST` for every caller but one, and the name never exists without a complete
record, so a holder that stalls or dies before publishing leaves no lock and cannot be
displaced. The directory must therefore be on a filesystem that supports hard links. A crash
between the temporary write and the link can leave a `.lock-*.tmp` file behind; it is not a
lock and nothing waits on it.

`ownerlessGraceMs` defaults to `null`: a lock file with no readable owner is never taken
because of its age. This library does not produce such a file; only a writer that creates the name
before its owner record can leave one (for example an empty file from a crashed process).
`ownerlessGraceMs: <ms>` opts in to reclaiming an empty lock file older than that, and also governs
abandoned empty reclaim guards.
When unset, an empty reclaim guard left by an older writer is taken after 5 000 ms so recovery
is never disabled for good; `null` refuses that too.
Stale reclaim guards use the same lock owner and a child guard for the inode check and
unlink. Recovery depth is capped at 16; a deeper stale chain refuses recovery with a depth diagnosis retained as the cause of
the bounded `LOCK_TIMEOUT`. Live owners, unknown process-lifetime evidence and unsafe records are never
reclaimed. Concurrent writers cannot bypass a guard while a prior unlink is paused.

A record that names this very process is held only while a descriptor of this process is open
on the lock: the holder keeps the one it created the lock with until it releases. A process image
replaced in place — `execve`, which is how `bun --watch` restarts — keeps its PID and kernel start
time, so its record still matches, but not that descriptor, and the new image takes the lock over
at once instead of waiting for the PID to change. Worker threads and a second copy of the package
in the same process share the descriptor table, so a hold any of them takes is never displaced.
The check counts only when `/dev/fd` lists the descriptor it opens itself; a listing it cannot
prove complete means "unknown", which never reclaims. A replaced image of another process is
still judged alive.

## Libraries with a Zod-only runtime

Public leaves keep optional peers out of their import closure. Installing `stitchkit` still
installs the complete package and ky; selective imports alone do not avoid that installation.
A library can use StitchKit as a build dependency, bundle its selected public native imports,
keep Zod external, and publish the resulting implementation with its library artifact.

```ts
// The library's build entry; all mechanisms remain owned by StitchKit.
export { canonicalJson } from 'stitchkit/primitives';
export { writeFileAtomic, withExclusiveLock } from 'stitchkit/files';
export { observeProcessInstance, probeProcessOwner, runNativeCommand } from 'stitchkit/process';
```

Bundle for Node-compatible execution with Zod external. Publish declarations from the same
version: carry their reachable relative `.d.ts` closure, rather than emitting references to
`stitchkit` that force clients to install it for types. A library exposing its own DTOs may
instead emit declarations for only that DTO contract. Keep the library's manifest at runtime
`dependencies: {}` and `peerDependencies: { zod: ... }` when that is its declared promise.

The packaged Darwin loader computes its addon path at run time from its own file
(`module.filename`), so a bundler never follows it: bundling `stitchkit/server`,
`stitchkit/files` or `stitchkit/process` yields the same single JS file on every operating
system, with no `.node` output, `bun build --outfile` works, and no path of the build machine
becomes a literal of the artifact. A bundle has no installed package beside it, so without the
packaging plugin it never loads the addon: the first call that needs it reports the Darwin backend
`unavailable` with stage `packaging`, and the message names `createNativePackaging`. An artifact
that must carry the Darwin addon uses the packaging plugin of the next section; it is the only way
a static loader enters a bundle.

Only these calls load the addon, and only on macOS: process identity (`observeProcessInstance`
and `probeProcessOwner`), `isProcessRunning`, which asks `ps` when there is no addon, every exclusive lock (`withExclusiveLock` and what is built on it, such
as the file state store and the diagnostic journal, and the startup lock of `createServer({ unix })`), the contained file operations of the Agent
coding tools and `--output-dir` downloads of `stitchkit/cli`. Without the addon a download refuses, and a lock still works, but it cannot record or check its owner's
identity, so a lock held by a crashed owner is not reclaimed. The managed file boundary
(`createManagedFileBoundary` and the transfer tools built on it), atomic writes and the chunk
spool never load it, on any operating system. The package is free of import side effects
(`sideEffects: false`), so a bundle that imports only those parts carries no Darwin loader at all.

Check an artifact by its loader, never by whether it holds `.node` bytes: Bun can copy the addon
into a compiled executable even without the plugin, and the unpackaged loader does not use it.
`inspectNativeArtifact(bytes)` from `stitchkit/files/packaging` reads the marker every generated
loader carries and answers `packaged` (the plugin's static loader is inside), `unpackaged` (the
default loader is inside, and every call above refuses on macOS) or `no-loader` (nothing in the
artifact loads the addon). It reads both latin1 and UTF-16LE, because Bun stores source text with
non-ASCII characters as UTF-16, and it does not mistake the `STITCHKIT_NATIVE_NOT_PACKAGED` error
code, which every bundle with a lock carries, for a loader. Artifacts built by 0.107.0 or earlier
carry no marker and read `no-loader`.

```ts
import { inspectNativeArtifact } from 'stitchkit/files/packaging'

const loader = inspectNativeArtifact(await Bun.file('dist/cli').bytes())
if (loader === 'unpackaged') throw new Error('dist/cli was built without native packaging')
```

```sh
bun build src/native.ts --target=bun --minify --outfile=dist/native.js
```

That plain build serves Linux and the parts that never load the addon. A library whose consumers
take locks or read process identity on macOS builds each native entry with the companion plugin of
the next section (one entry per build, `naming.entry` equal to `entryPath`) and ships the addon it
writes beside the entries.

Qualify the complete output outside its build tree and installed dependency graph. Test process
identity, live-owner refusal, dead-owner recovery and contained file operations in artifacts built
with the packaging plugin, and check that an unpackaged build reports the backend `unavailable`
with stage `packaging` rather than certifying a dead owner. Bun and Node package imports retain the same
lazy loader; importing a portable leaf does not load a Darwin addon on another OS. Test
declarations too, and check that importing an unbundled StitchKit leaf fails in a deliberately
isolated library distribution. A separate schema-only entry must not import the native entry.

If the Darwin backend cannot load, `observeProcessInstance` still returns `unavailable`.
Its backend `Error` preserves the original `cause`; JSON serialization carries only the stable
`DARWIN_BACKEND_UNAVAILABLE` code, architecture, safe message and failure stage
(`architecture`, `packaging`, `resolve`, `load` or `surface`), plus a recognized native error code
when present: `packaging` is a bundle built without the packaging plugin, with native code
`STITCHKIT_NATIVE_NOT_PACKAGED`.
It excludes stack, paths and nested cause. This backend diagnosis does not reclassify kernel
failures or turn unavailable identity into proof that an owner is dead. If a runtime provides
no recognized native error code, the stage stays `load`; the loader never infers errno from text.

This delivery removes a runtime kernel installation; it does not remove the build-time
StitchKit installation or create an independent lightweight npm package.

## Public native packaging

Custom archives and installers use `stitchkit/files/packaging` at **build time**.
`createNativePackaging` resolves the installed version and target addon, reads the addon once and
checks it against the size and SHA256 that StitchKit published in its `native-assets.json` when the
package was built. A ready asset carries those verified `bytes` with the published `size` and
`sha256`; its Bun-compatible plugin integrates the same bytes with the same lazy native loader.
Each call reads and hashes the selected addons, so call it once per build and reuse the result.
The leaf is evolving. It requires no optional peer or Bun ambient declarations for Node imports.
Calling it must happen in a process that runs it from its installed package: it locates the
package's `native-assets.json` beside its own file and throws `Native packaging must run from its
installed StitchKit package` anywhere else, such as inside an application's runtime artifact.
Importing the leaf is side-effect free (it loads no addon and reads no file), so a module that
both builds and is bundled may import it; only the call has to stay in the build step.

```ts
import { createNativePackaging } from 'stitchkit/files/packaging'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const native = createNativePackaging({
  platform: 'darwin', architecture: 'arm64', delivery: 'companion',
  entryPath: 'app/native.js', assetPath: 'addons/owner.node',
})
if (native.state !== 'ready') throw new Error(native.code)
const result = await Bun.build({
  entrypoints: ['src/native.ts'], target: 'node', format: 'esm',
  outdir: 'dist', naming: { entry: 'app/native.js' }, splitting: false,
  plugins: [native.plugin],
})
if (!result.success) throw new AggregateError(result.logs, 'Build failed')
// Preserve every result.outputs file under dist, then write the verified companion bytes.
for (const asset of native.assets) {
  const destination = join('dist', asset.outputPath)
  mkdirSync(dirname(destination), { recursive: true })
  writeFileSync(destination, asset.bytes)
}
```

In companion delivery, `entryPath` and `assetPath` are relative paths inside the application's output root, without
absolute paths, traversal or overlapping file/directory paths. `assetPath` may contain `[hash]`,
which becomes the first 16 hex digits of that addon's published SHA256: the digest is known before
the build, so `addons/darwin-arm64-[hash].node` gives two installed versions of the package
different companion names, and the loader requires exactly that name. It is the only template an
addon path accepts. `entryPath` is fixed, without
Bun naming templates such as `[dir]` or `[name]`. Companion JS builds require one entry, no splitting,
and `naming.entry` exactly matching `entryPath`; the plugin rejects a mismatching layout.
Choose any application layout; the framework does not prescribe an app directory or installer.
The plugin packages the loader of the installation it was created from. A build whose entry
imports another `stitchkit` installation — another version, or the same version under another
path, as when a build tool carries its own copy — fails with an error naming both versions and
roots: that installation's loader would refuse the addon at run time, so the artifact is never
written. Call `createNativePackaging` from the `stitchkit` the entry imports.
Keep every bundler output and write `asset.bytes`; never read the addon from `node_modules` a
second time. An installed addon whose size or SHA256 differs from the published manifest refuses
with `mismatch` / `NATIVE_ASSET_DIGEST_MISMATCH`, so a file substituted after installation never
reaches an artifact. Archive the complete output directory with an integrity manifest that records
`asset.sha256`, unpack to a clean directory, verify the same hashes there, and run offline without
the build tree or `node_modules`. The published digest ties the bytes to the package StitchKit
built; the package itself is only as trusted as its tarball (the lockfile integrity of the install).
Signature and trust policy remain application-owned.

One JS artifact can run on both Darwin architectures; change only the packaging inputs:

```ts
const native = createNativePackaging({
  platform: 'darwin', architecture: ['arm64', 'x64'], delivery: 'companion',
  entryPath: 'app/native.js',
  assetPath: { arm64: 'addons/arm.node', x64: 'addons/intel.node' },
})
```

Use the same single plugin and write loop above. A single-target loader deliberately refuses the
other architecture; two competing plugins cannot produce a universal loader. The array form
requires exactly one distinct output path per declared target. A ready result carries the target
array and both verified assets with their published digests; `NativePackagingOptions<true>` /
`NativePackagingResult<true>` describe this form when explicitly annotating variables.
The loader selects only `process.arch`: a missing or wrong-architecture selected addon refuses,
even when the other valid addon is present. Linux runtime imports remain lazy and use Linux
process primitives without loading Darwin assets. Qualify the exact same JS bytes on real
Darwin arm64 and x64 machines, with both companions preserved through archive delivery.
Build-machine architecture and cross-build success cannot establish universal native support.

For a standalone executable use `delivery: 'embedded'` and its plugin in `Bun.build` with
`compile`. An executable carries the addon inside itself, so this form names no `entryPath` or
`assetPath`; passing one is a type error and a schema refusal, never silently ignored:

```ts
const native = createNativePackaging({
  platform: 'darwin', architecture: 'arm64', delivery: 'embedded',
})
if (native.state !== 'ready') throw new Error(native.code)
const result = await Bun.build({
  entrypoints: ['src/cli.ts'], minify: true,
  compile: { target: 'bun-darwin-arm64', outfile: 'dist/cli' },
  plugins: [native.plugin],
})
if (!result.success) throw new AggregateError(result.logs, 'Build failed')
```

Bun embeds the selected addon from the verified bytes the plugin holds, not from a second read of
the file, and the executable loads it from `/$bunfs/root/darwin-arm64-<hash>.node`. Its `assets`
(`NativePackagingEmbeddedAsset`: `bytes`, `size`, `sha256`) identify those bytes and their
published digest for qualification; there is nothing to write beside the executable.
Cross-builds must select the requested architecture explicitly; the artifact must run on that target.
The installed package must contain that target's addon. No automatic fallback/downgrade occurs.

`platform` is the closed set of platforms with native addons, today `'darwin'`: another name is a
type error and a schema refusal that throws, so pass the literal (or narrow `process.platform`
with `=== 'darwin'`) rather than a free string. The API returns `unsupported` /
`NATIVE_TARGET_UNSUPPORTED` for an unsupported architecture, `missing` / `NATIVE_ASSET_MISSING` for
an addon the package does not publish or whose file is gone, and `mismatch` /
`NATIVE_ASSET_DIGEST_MISMATCH` for an addon whose bytes differ from the published size or SHA256.
A `mismatch` names the first differing `architecture` and carries `expected` (the published
`{ size, sha256 }`) and `actual` (the installed file's size and the SHA256 of the bytes read), so
a build log can tell a truncated copy from a substituted one:

```ts
if (native.state === 'mismatch')
  throw new Error(
    `${native.architecture} addon: expected ${native.expected.size} bytes ` +
      `${native.expected.sha256}, found ${native.actual.size} bytes ${native.actual.sha256}`,
  )
```

Portable libraries
and Linux builds use their normal build, without a Darwin plugin; merely importing the build leaf
loads no addon.
Malformed inputs, a manifest whose `formatVersion` is not 2 and other IO errors throw before packaging.
A missing or corrupt companion at runtime yields the native `unavailable` result with the safe
stage and code from the observer; it never certifies a dead owner. Preserve the raw cause internally.
The plugin does not parse consumer JS or establish a second runtime native implementation.

## A client as one self-contained file

A package that owns a server usually ships a typed client for it, and the client's consumers
must not inherit the server's dependencies. `buildClientArtifact` (`stitchkit/files/packaging`)
bundles one entry module into a single file and publishes its SHA-256 beside it:

```ts
import { buildClientArtifact } from 'stitchkit/files/packaging'

const artifact = await buildClientArtifact({
  entry: 'src/api-client.ts',
  outFile: 'dist/api-client.js',              // + dist/api-client.js.sha256
  forbiddenModules: ['chalk', '@acme/terminal-ui', 'src/terminal/', /providers\//],
})
// artifact.file, artifact.sha256, artifact.bytes, artifact.modules
```

- **`forbiddenModules`** refuses a bundle whose module graph reaches a listed module with a
  `ForbiddenModuleError` naming the module and what imports it. A bare or scoped name
  (`'chalk'`, `'@scope/pkg'`, `'node:child_process'`) is a package or a platform module: it is
  matched by the specifier that imports it, so a linked or workspace package is caught wherever
  it really lives and a platform module is caught although it is never bundled, and by its
  installed path. A package subpath such as `@scope/pkg/http` also covers relative imports
  of `http.js` or files under `http/` in that package. It allows `http-extra.js`. A string
  with a slash can also match a fragment of the project's own source path. A `RegExp`
  is tested against each bundled module's absolute path. Nothing is left at `outFile`
  when the build is refused.
- **`runtime`** is the platform the file is built for — `node` by default, which Bun also runs,
  or `bun` or `browser`; a module the platform does not have fails the build.

The build runs Bun as a bounded command: `timeoutMs` (default 120 s) is its deadline, `signal`
cancels, and `executables.bun` names the Bun binary when it is not `bun` on `PATH`.

The file is for a consumer that copies it. A client published to a registry — with types,
several entries and peers the consumer already has — is the next section.

## A typed client as an npm package

`buildClientPackage` (`stitchkit/files/packaging`) builds a typed client into an npm archive and
returns it only after the archive was installed and used the way a consumer uses it:

```ts
import { buildClientPackage } from 'stitchkit/files/packaging'

const client = await buildClientPackage({
  name: '@acme/api-client',
  version: '1.4.0',
  entries: { '.': 'src/client/index.ts', './monitoring': 'src/client/monitoring.ts' },
  tsconfig: 'tsconfig.json',
  peerDependencies: { stitchkit: '^0.133.0', zod: '^4.6.0' },
  outDir: 'dist',                              // dist/acme-api-client-1.4.0.tgz
})
// client.tarball, client.sha256, client.files, client.exports, client.sharedExports, client.proof
```

Publishing the archive, and its provenance, stay with your release.

The archive appears in `outDir` whole and proven, so no folder of your own is needed around the build.
`checkClientPackage` takes the same options without `outDir`, does the same work and leaves no archive. Use it
in the checks of the project, to know whether the client can be published.

### One module graph for every entry

All `entries` are built in one pass, so a module two of them import is emitted once, as a shared
chunk. A schema or an error class exported from `.` and from `./monitoring` is then one object:
`===` and `instanceof` hold across the entries, in Node and in Bun. Two separate builds of the
same entries give two copies, and both comparisons are false.

The proof checks it on the installed package: every name more than one subpath exports must be
the same value in all of them, and `client.sharedExports` lists the names proven. A name two
entries export as different values on purpose goes into `proof.distinctExports`; any other is
refused as `shared-export-split`, with the names in `details.names`.

### Peers and dependencies stay outside

Each package in `peerDependencies` and `dependencies` is left out of the output and written to
the archive's `package.json` under the same key. Both must be installed where the client is
built: the proof installs them from there, and refuses with `peer-range` when an installed
version is outside the range you declared. Pass `proof.allowPrerelease` with distinct declared
package names to check an installed strict SemVer 2.0.0 prerelease by its `major.minor.patch` base
release when the declared range has no prerelease comparator on that same tuple; `undefined` or `[]`
keeps strict matching for every package (unlike `proof.browserEntries`, which requires a nonempty
array), while unknown names, duplicates, non-strings and non-arrays
throw `TypeError` before any tool runs or any earlier archive is removed (the list is snapshotted on
entry). Base-release matching intentionally differs from `node-semver` `{ includePrerelease: true }`:
`0.145.2-dev.1` matches `^0.145.2`, `~0.145.2`, `0.145.2` and `>=0.145.2`, while `0.146.0-dev.1`
fails `<0.146.0` and `^0.145.0`, `0.145.2-dev.1` fails `<0.145.2`, and `0.145.2-dev.1` still fails
`^0.143.0` because pre-1.0 caret ranges do not cross a minor version. Range evaluation delegates to
`Bun.semver.satisfies`; non-semver specifiers without a prerelease comparator on the same tuple
behave the same as for stable versions, while any comparator targeting that tuple disables the
base-release fallback. `client.proof.externals` records the actual installed prerelease string, and
the built archive manifest keeps your declared range.

- An import that reaches into a peer's directory by path — a workspace neighbour imported as
  `../../packages/kit/index.js` — would bundle it all the same, and is refused as
  `bundled-peer`. Import the package by its name.
- `forbiddenModules` takes the rules of `buildClientArtifact` and also reads imports left
  outside: `'stitchkit/server'` refuses a client that imports that subpath of a peer, while
  `stitchkit/contract` stays allowed.
- String rules also match **module names in declarations**, including type-only imports,
  re-exports, `import('…')`, platform modules and the literal name in a
  `/// <reference types="…" />` directive. Matching uses the whole name or a child separated
  by `/`. A ban on `pkg/http` covers `pkg/http/internal` and allows `pkg/httpx`.
  This includes generated declarations and extra `.d.ts`, `.d.mts` and `.d.cts` files in
  `files`. Relative imports keep their resolution checks in generated declarations.
  Source-path matching and regular expressions apply only to JS graphs. Each path
  test starts at index zero and leaves the caller's `RegExp.lastIndex` unchanged.
- On a forbidden declaration import, `ForbiddenModuleError.module` is the specifier,
  `importedBy` is the path in the archive and `rule` is the matching string.
  Comments and string literal types do not count as imports.

### Declarations for Bundler and NodeNext

Declarations are emitted with `tsconfig`, for the entries and what they import — nothing else of
the project is typechecked or shipped. The tsconfig's directory is the root: every entry lies
under it, and `dist/` in the archive mirrors it. A `typescript` package must be installed in the
project; the build runs its compiler with the runtime that runs the build (Bun or Node) from a
generated tsconfig inside the build's temporary directory, leaving the project tree untouched.

The compiler leaves relative specifiers in a declaration as the source wrote them, and a
consumer under `moduleResolution: NodeNext` cannot resolve an extensionless one. The build
rewrites every relative specifier to the `.js` file it stands for, whether the source wrote
`'./schema'` or `'./schema.ts'`. What a consumer could not resolve is refused:

| `reason` | The declaration names | What to do |
|---|---|---|
| `declaration-unresolved` | a relative module with no declaration in the package — a hand-written `.d.ts` beside the sources, or a `/// <reference path>` | move the types into a `.ts` module |
| `declaration-dependency` | a package that is neither a peer nor a dependency — including a tsconfig path alias such as `@/schema` | declare the package, or keep its types out of the public surface; import own modules relatively |

### Files imported by subpath, and modules built from other contents

`exportedFiles` puts files a consumer imports by name into `exports`, beside the entries:
`'./package.json'` is the archive's own manifest — a consumer reads the client's version from it —
and any other names a path in `files`:

```ts
files: { 'native-stream.json': 'config/native-stream.json' },
exportedFiles: ['./package.json', './native-stream.json'],
// consumer: import pkg from '@acme/api-client/package.json' with { type: 'json' }
```

The proof resolves each by the package name to its packed file in every runtime it imports the
entries in, imports a `.json` file as JSON (`client.exports` lists its `default`), and the strict
consumer imports it with `with { type: 'json' }` under both resolutions. A file that is in `files`
but not in `exportedFiles` is packed and not importable by name.

`replaceModules` builds a module from contents you give instead of its file. The key is a path,
resolved like an entry; the contents are in that file's own format (`.json`, `.ts`, `.tsx`, `.js`,
`.jsx`), and every import that reaches the file gets them. A client that imports the project's
`package.json` for its version otherwise ships the whole manifest, `scripts` and
`devDependencies` included:

```ts
replaceModules: { 'package.json': JSON.stringify({ version }) },
```

A replacement no bundled module imports is refused as `replacement-unused`: it would say the
package was built from something it was not. Declarations are still emitted from the files
themselves, so a replacement keeps the shape the types describe.

### What the proof runs

The archive is installed into an empty directory beside its peers. There the build:

1. compares every installed file with the one it built;
2. imports every subpath by the package name — in Node and Bun for `runtime: 'node'` (the
   default), in Bun for `'bun'` and `'browser'` — and checks `proof.exports` and shared names,
   and resolves every exported file;
3. optionally bundles and loads each selected browser entry in the same installation,
4. typechecks a strict consumer (`strict`, `skipLibCheck: false`) that re-exports every subpath,
   under `moduleResolution: bundler` and under `NodeNext`.

```ts
proof: {
  typecheck: ['src/client/consumer-proof.ts'],   // your own consumer source, both resolutions
  browserEntries: ['.', './monitoring'],        // leave a server-only ./socket out
  exports: { '.': ['createApiClient'], './monitoring': ['readSessions'] },
  types: ['@types/node'],                        // type packages the declarations need
}
```

Use `proof.browserEntries` for a mixed package. Supply a nonempty array of unique keys of
`entries`. Unknown keys, duplicates and data exports such as `./package.json` throw a
`TypeError` before tools run. Omit the option to skip this step and the `proof.browser` field.

For each selected key, Bun resolves the package name through the installed `exports` and
bundles the import with `target: 'browser'`, including installed peers. Server builtins
are refused at resolution, even when the bundler could replace one with an empty module.

Before the VM runs, `forbiddenModules` checks the inputs and imports reported by **that
browser build**, including transitive modules of installed peers and dependencies. For
example, `'peer/private'` can catch a module under `node_modules/peer/private/` reached by
a relative import. A `RegExp` sees absolute paths in the temporary installation. The
generated proof entry is excluded from path checks. On a match, `ForbiddenModuleError`
identifies the selected `subpath`, matching `rule`, `module` and, when reported, `importedBy`.
Unselected entries keep the ordinary package checks. `client.modules` still lists only
the modules bundled into the package. A separate `buildClientArtifact` pass is unnecessary
when the goal is to enforce these rules on the selected browser graphs.

Node then loads the bundle in a fresh VM context with web APIs such as `URL` and
`TextEncoder` and without `process`, `Buffer`, `require` or `Bun`. Its exported names
must match the installed module. This step requires Node even for `runtime: 'bun'` or
`'browser'`. It checks module initialization only. There is no DOM, real browser or security
isolation. Use trusted code and test application behavior separately.

The example returns `client.proof.browser` with `entries: ['.', './monitoring']`,
`target: 'browser'` and `execution: 'node:vm'`. The ordinary `proof.runtimes` and
`proof.resolutions` still cover the whole package. A failed bundle or import names `details.subpath`
and `details.stage`, either `browser-bundle` (reason `build`) or `browser-execution` (reason
`install`). As in the other build steps, a missing executable, timeout or cancellation
propagates the underlying command error.

A `proof.typecheck` file imports the package by name and nothing relative. Give it a negative
assertion — a `// @ts-expect-error` over a value the types must reject — so a type that silently
became `any` fails the proof. The consumer typecheck loads the `ES2023` and `DOM` libraries and
only the type packages in `proof.types`, installed from the project.

Peers are installed from the project's own `node_modules`; what they depend on in turn comes
from the package manager's cache or registry.

### Refusals

A refusal is a `ClientPackageError`: switch on `reason`, read `details`. A forbidden module is a
`ForbiddenModuleError`, as for the file. No archive is left in `outDir` after either.

| `reason` | When | `details` |
|---|---|---|
| `build` | the bundler failed | `output` |
| `replacement-unused` | a module in `replaceModules` is imported by no bundled module | `module` |
| `declarations` | the compiler reported an error in the client's graph | `output` |
| `declaration-unresolved`, `declaration-dependency` | see above | `file`, `specifier`, `package` |
| `bundled-peer` | code of a peer or dependency is in the package | `package`, `module` |
| `manifest-owned-field` | `manifest` sets a field the build writes | `field` |
| `install` | a peer is not installed for the build, or packing, installing or importing the archive failed | `package` or `output`, `runtime` |
| `peer-range` | an installed peer or dependency is outside its declared range (or a prerelease not admitted directly or via `proof.allowPrerelease`) | `package`, `range`, `installed` |
| `missing-export` | a subpath lacks a name from `proof.exports`, or an exported file does not resolve to its packed path | `subpath`, `names`, `runtime` |
| `shared-export-split` | several subpaths export one name as different values | `names`, `runtime` |
| `typecheck` | the strict consumer did not typecheck | `resolution`, `output` |

`manifest` adds descriptive `package.json` fields (`description`, `license`, `repository`, …);
`name`, `version`, `type`, `exports`, `files` and the dependency maps come from the build and are
refused there. `files` maps a path inside the package to a source file, for a README or a
licence. Each tool runs as a bounded command under `timeoutMs` (default 120 s per step) and
`signal`; `executables` names `bun`, `node` or `tsc` when the default is not the one to use.

## Qualification boundaries

Native command cleanup owns the child before launch subscriptions are installed. Setup
refusal still settles leader closure and teardown within the cleanup budget; failure to
prove closure reports `COMMAND_CLEANUP` with the original failure retained. Process-group
signaling requires evidence from the actual detached launcher, not a structural PID field.
The built-in sandbox transport carries that ownership across the package's split entrypoints.
Internal finite deadlines and Darwin retry admission use monotonic elapsed time.

Linux UID-refusal qualification is a separate privileged installed-package proof in Bun
and real Node; an unsupported platform or insufficient UID reports an explicit skip.
A generic native-owner marker does not certify the privileged case. Real Darwin CI remains
the qualification for native Darwin behavior.

Local filesystem tests do not attest delayed NFS visibility, shared-volume microVM or gVisor
ownership, actual PGID reuse, power-loss durability or macOS full-sync behavior. Those
require their actual topology or failure environment. No age-only observation proves a
process dead; the lock's owner record exists before its name does.

A sandbox admission slot is released once a direct command's pipes have closed and its owner has settled.
A `COMMAND_CLEANUP` outcome means the death of its group was not proven, so the slot stays
occupied, `stop` keeps rejecting with the cleanup error, and the sandbox session is recreated to
recover.
