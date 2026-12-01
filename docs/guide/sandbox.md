---
title: Optional process sandbox
description: Linux namespace isolation, durable workspaces and a host credential gateway.
updated: 2026-11-29 12:18 +08:00
---

# Optional process sandbox

`stitchkit/agent-runtime/sandbox` is a server-only, evolving API. Existing coding
tools and agent configuration retain their current behavior. A host explicitly
creates a session and opts into `createSandboxCodingTools`; importing this
entrypoint does not redirect existing coding tools.

```ts
import { createBubblewrapSandboxBackend } from 'stitchkit/agent-runtime/sandbox';

const backend = await createBubblewrapSandboxBackend({
  stateDirectory: '/var/lib/my-app/sandboxes',
  maxConcurrentCommands: 8,
  onBrokerError: (cause) => console.error('Internal sandbox gateway error', cause),
});
const template = await backend.prewarm({
  template: 'agent-workspace',
  files: { 'hello.txt': new TextEncoder().encode('hello') },
});
const handle = await backend.create({ template: template.templateKey, network: 'deny-all' });
try {
  const result = await handle.session.run({ executable: '/usr/bin/cat', args: ['hello.txt'] });
  console.log(result.stdout);
  const state = handle.captureState(); // Persist this descriptor in the host's store.
  await handle.stop();
  const resumed = await backend.create({ template: template.templateKey, state, network: 'deny-all' });
  try { console.log(await resumed.session.readTextFile('hello.txt')); }
  finally { await resumed.delete(); }
} finally { await handle.shutdown(); }
```

`prewarm` snapshots the supplied byte files. Its content-addressed key includes
the backend name, template name and file contents. It is not a VM image or a
package installer. `stop` and `shutdown` kill live commands and retain workspace
files; `delete` removes session state and workspace, preserving reusable templates.
Reconnect requires the same backend name and template. A live owner holds an
exclusive lease: concurrent attach and deletion by an older handle fail with
`SANDBOX_BUSY`. After a host crash, an operator must verify that its processes are
gone before removing a stale lease; automatic crash recovery is not provided.
Storage is process-durable, without a power-loss/fsync guarantee.

## Coding tool integration

```ts
import { createSandboxCodingTools } from 'stitchkit/agent-runtime/sandbox';
import { mountAgent } from 'stitchkit/tools/agent';

const tools = mountAgent([], {
  access: { gate: { beforeHandle: authHook } },
  runtimeTools: createSandboxCodingTools(handle, {
    authorize: (operation) => applicationPolicy(operation),
    executables: { shell: '/usr/bin/sh' },
    requiredRestrictions: ['network-denied', 'write-contained', 'process-contained', 'secrets-hidden'],
    limits: { shellTimeoutMs: 10_000, maxShellOutputBytes: 65_536 },
  }),
});
```

The factory uses the existing coding profile, including its authorization,
path containment, UTF-8 handling, output artifacts and command limits. File tools
access the same workspace through the host's contained-file implementation;
commands run inside the namespace with `/workspace` as their root. The host-only
`handle.coding` binding never belongs in model input or persisted state.
Unsupported backends omit the binding and the factory refuses explicitly.
When the adapter's `probe()` or `prepare()` fails, the agent gets `SANDBOX_UNAVAILABLE` with a
fixed reason; the adapter's own error is the refusal's `cause`, delivered to the mount's
`hooks.onToolError`, which is where an application logs it.

Stop also kills coding commands. Both launch paths share the configured
`maxConcurrentCommands` admission limit (default 8); an occupied slot gives
`SANDBOX_BUSY` before another process starts. This counts direct commands, not
guest descendants. A direct launch retains its slot through terminal group cleanup,
including descendants that outlive the leader. Required restrictions are checked again
during preparation;
a network-policy change invalidates an outstanding prepared launch. After
reconnect, create the coding profile from the new handle; old tools remain stopped.

## Network gateway

`deny-all` isolates the network namespace, including DNS and loopback access to
host services. `{ allow: [{ origin, headers }] }` retains that isolation and
allows HTTP through a Unix-socket gateway only. Origins are exact HTTP(S) origins,
including scheme and port; no wildcard, redirect, arbitrary TCP or CONNECT tunnel
is allowed. An origin must be `https:`; plain `http:` is accepted only for a
loopback host (`localhost`, `127.0.0.0/8`, `[::1]`), because the gateway would
otherwise send the rule's headers and the guest's request in clear text. A policy
naming any other `http:` origin is refused when it is parsed. For HTTPS upstreams
the **host** establishes TLS. Guests speak HTTP
over the socket with the upstream host in `Host`, for example:

```ts
await handle.session.setNetworkPolicy({
  allow: [{ origin: 'https://api.example.com', headers: { authorization: hostCredential } }],
});
await handle.session.run({
  executable: '/usr/bin/curl',
  args: ['--unix-socket', '/run/stitchkit-network.sock', 'http://api.example.com/resource'],
});
```

The host obtains `hostCredential` from its credential store. Headers never enter
guest environment, process arguments or persisted reconnect state. Authorized
upstreams are trusted: an upstream that reflects its request headers can disclose
them in its response. This gateway cannot prevent that. Header values are fixed
for the policy; replace the policy to rotate credentials. Policy changes require
all commands to finish or stop (`SANDBOX_BUSY` otherwise). `allow-all` explicitly
shares host networking and adds no injected headers; use it only when unrestricted
egress is intended. Policies are resupplied on every reconnect and are not stored.

## Runtime boundary

The reference backend requires Linux, `/usr/bin/bwrap`, usable namespaces and a
conventional `/usr`, `/lib`, `/lib64` layout. Failure to establish isolation gives
`SANDBOX_UNAVAILABLE`; there is no host-execution fallback. Runtime directories
are read-only, the workspace is writable, environment is cleared, and host home,
state storage and other host sockets are not mounted. Each command gets ephemeral
`/tmp`; only `/workspace` persists. Runtime binaries and the configured state
directory belong to the trusted host. See the
[Bubblewrap security model](https://github.com/containers/bubblewrap#system-security).

Every Linux launch — this backend, `createProcessSandbox` and its probe — runs
Bubblewrap with `--unshare-user --disable-userns`: a sandboxed process cannot
create a nested user namespace (`unshare -U` fails with `ENOSPC`), so it cannot
regain capabilities there and remount its view of the filesystem. Software that
needs its own user namespace inside the sandbox — a nested `bwrap`, a browser's
namespace sandbox — does not run there. On a host where Bubblewrap cannot create
a user namespace, or with a setuid `bwrap`, which does not support
`--disable-userns`, `probeProcessSandbox` reports the sandbox unavailable
(`createProcessSandbox` refuses with `SANDBOX_UNAVAILABLE`) and backend commands
fail at launch; neither falls back to a sandbox without the lock.

This is namespace isolation over the host kernel, not a VM. It does not impose
memory, CPU, disk or process-count quotas. A host running mutually untrusted workloads
must supply those bounds outside the namespace (for example, a delegated cgroup and
quota-controlled storage); command admission is not a substitute. Commands default to a 30-second deadline
and 1 MiB combined output; callers can configure both. File I/O is bounded to
1 MiB. The gateway allows 16 concurrent requests, 1 MiB request/response bodies
and a 30-second deadline. Do not treat these bounds as resource containment for
arbitrary hostile workloads.

Custom backends implement `SandboxDriver` byte I/O, `spawn` and policy enforcement;
`createSandboxSession` supplies text conversion, paths and `run` once. Paths are
workspace-relative or canonical `/workspace/...` paths. Unsupported policies must
be refused explicitly by the backend.

## Long-lived process sandbox (`createProcessSandbox`)

When isolating a long-lived streaming stdio or IPC engine process (Codex, ACP, Claude SDK, or
Claude CLI) that must keep its real host workspace path and streaming pipes, use
`createProcessSandbox` and `probeProcessSandbox`. Its `wrapCommand` method matches
`AcpDriverConfig.wrapCommand`, `CodexDriverConfig.wrapCommand`, `ClaudeSdkDriverConfig.wrapCommand`,
and `ClaudeCliDriverConfig.wrapCommand` structurally:

```ts
import { createProcessSandbox, probeProcessSandbox } from 'stitchkit/agent-runtime/sandbox';
import { createCodexDriver } from 'stitchkit/agent-executor/codex';

const probe = await probeProcessSandbox();
if (!probe.available) throw new Error(probe.reason);

const sandbox = createProcessSandbox({
  profile: 'workspace-readonly', // or 'workspace-strict' for read-write workspace
  workspace: '/srv/spaces/space-a',
  writableDirs: ['/srv/profiles/codex-a'],
  denyPaths: ['/srv/state/control/api.sock'],
  unixSockets: [{ hostPath: '/srv/spaces/space-a/mcp.sock' }],
  homeDir: '/srv/profiles/codex-a',
  privateTmpDir: '/srv/tmp/space-a',
  envAllowlist: ['PATH', 'HOME', 'TMPDIR'],
  network: 'deny',
});

const driver = createCodexDriver({ wrapCommand: sandbox.wrapCommand });
```

- **Fail-closed availability:** `wrapCommand` probes the OS backend before its first wrap and
  throws `SandboxError('SANDBOX_UNAVAILABLE', ...)` if `bwrap` or `sandbox-exec` is unavailable or
  the platform is unsupported; there is no unsandboxed fallback.
- **Symlink-safe `workspace-readonly` and `denyPaths`:** `ProcessSandboxSpecSchema` resolves
  symlinks via `realpathSync` so none of `writableDirs`, `privateTmpDir`, or `homeDir` can overlap
  `workspace` through a symlink. Both Linux Bubblewrap and macOS Seatbelt resolve every path the
  same way: through symlinks, or — only for an entry that does not exist yet — through its deepest
  existing ancestor. A path that exists but cannot be resolved — a dangling symlink, a symlink loop
  (`ELOOP`), a path through a regular file (`ENOTDIR`) or an unreadable directory (`EACCES`) —
  fails closed with `SandboxError('SANDBOX_UNAVAILABLE', ...)` naming the path and the error code
  on both platforms, rather than being matched by its spelling. Linux then compares each resolved
  `denyPaths` target with every host-backed mount, including symlinked mounts, while macOS emits
  deny rules for both the lexical path and the resolved path. On Linux the mount sources resolve
  the same way when `denyPaths` are planned, because Bubblewrap follows a source when it starts:
  an explicit mount through a dangling symlink or a regular file is refused, and a default
  optional system mount (`/lib64`, `/etc/ssl`, `/etc/resolv.conf`, ...) that is absent or a
  dangling symlink at plan time is planned as the path it would bind, so a covering deny masks it
  even if it appears before start.
- **What a Linux deny guarantees, and what it refuses:** a Bubblewrap mask is a mount, and a mount
  sits on a directory entry. On a host directory that entry is replaced when the host renames a
  file over it (the usual atomic update of a token or `.env`) and does not exist for a file created
  after start, so a mask there would stop hiding the path while the sandboxed process keeps running.
  Linux therefore accepts only denies it can hold for the process's whole lifetime:
  - a deny that equals or contains a host-backed mount (`workspace`, `readOnlyPaths`,
    `writableDirs`, `privateTmpDir`, a `unixSockets` entry, a system root) replaces that mount with
    an empty `tmpfs` (directories) or `/dev/null` (files and sockets) — the host path is never
    bound, so renames and new files under it stay invisible;
  - a deny outside every mount needs no mask: nothing outside the mounts exists in the sandbox,
    including files created there later;
  - a deny strictly inside a mounted host directory — present at start or not — is refused with
    `SANDBOX_UNAVAILABLE` naming the path and the mount. Keep such secrets out of mounted trees
    (for example outside the workspace) or deny the whole mounted path.

  macOS Seatbelt matches `denyPaths` by path on every access, so a path inside the workspace stays
  denied across renames and later creation there; that placement is accepted on macOS and refused
  on Linux.
- **Platform read/write and IPC models differ:**
  - **Linux (`bwrap`):** mount-namespace allowlist — only mounted system roots, `workspace`,
    `readOnlyPaths`, `writableDirs`, `privateTmpDir`, `homeDir`, and `unixSockets` exist inside the
    sandbox; unmounted host paths are absent, and `denyPaths` equal to or above a host-backed
    mount replace it as described above, while an isolated `tmpfs` `homeDir` is not treated as
    host-backed. A `cwd` outside mounted roots (such as `driver.info()` /
    `driver.status()`) falls back to `workspace`.
  - **macOS (`sandbox-exec` Seatbelt, compiled by `buildSeatbeltProfile`):** default-deny writes
    with default-allow reads — writes are denied globally except `privateTmpDir`, `workspace`
    (`workspace-strict`), `homeDir`, `writableDirs`, and explicitly allowed `unixSockets` (with
    `workspace` denied for writes in `workspace-readonly`, and explicit socket allows ordered after
    that deny and before `denyPaths`). Reads remain permitted by default for macOS frameworks and
    binaries except paths listed in `denyPaths`, where Seatbelt denies `file-read*`, `file-write*`,
    `network-outbound` (`remote unix-socket`), and `network-bind`/`network-inbound` (`local
    unix-socket`) across both lexical and symlink-resolved ancestor paths — even when `network` is
    `'allow'` — so callers on macOS must explicitly add control sockets, sibling workspaces, and
    host secrets to `denyPaths`. Seatbelt cannot remap Unix socket paths: supplying `mountPath !==
    hostPath` fails closed with `SANDBOX_UNAVAILABLE`.
  - **macOS Seatbelt `mach-lookup` boundary:** because `buildSeatbeltProfile` begins with
    `(allow default)` and restricts filesystem writes, explicit `denyPaths`, and (under
    `network: 'deny'`) network operations without denying `mach-lookup`, user-session Mach/XPC
    services — such as the macOS Keychain (`securityd`/`secd`) and other local XPC daemons — remain
    reachable from inside the sandboxed process unless restricted separately. Linux Bubblewrap runs
    in isolated namespaces without host Mach/XPC services and does not share this surface.
