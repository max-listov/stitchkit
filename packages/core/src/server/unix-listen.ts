/**
 * How a server binds a Unix socket: the options it refuses, a stale file left by a killed process,
 * the birth with an exact mode, and the file it removes when it stops. One owner for
 * `createServer` on Bun and `serveNode`.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { errnoOf } from '../internal/errno';
import {
  assertPrivateUnixSocketDirectory,
  assertUnixSocketMode,
  bindUnixSocket,
  type OwnedUnixSocket,
  publishStagedUnixSocket,
  unlinkUnixSocketIfMatching,
  unlinkUnixSocketIfOwned,
} from '../internal/unix-socket';
import { withUnixSocketLockSync } from '../internal/unix-socket-lock';
import { assertUnixSocketPathLength } from '../internal/unix-socket-target';

/**
 * Unix domain socket listener. The plain-string form binds the path under the
 * process umask; the object form binds it with exactly `mode` from birth
 * (`bindUnixSocket` from `stitchkit/files`) — `mode: 0o600` is the right choice
 * when access to the socket IS the credential (a local daemon whose only auth
 * is filesystem permission).
 */
export type UnixListenConfig = string | { path: string; mode?: number };

/**
 * The Unix socket of `serveNode`, which knows its callers. `allowedUids` names the users whose
 * programs may connect; everybody else is hung up on before a byte is read. To let another user in,
 * the rights of the file have to allow it too: `mode: 0o666` in a directory they may enter.
 */
export type NodeUnixListenConfig =
  | string
  | { path: string; mode?: number; allowedUids?: readonly number[] };

/** Where the socket goes; without a `mode` it is born with the rights of the process umask. */
export interface UnixListenTarget {
  readonly path: string;
  readonly mode: number | undefined;
}

/** The listener's options that decide whether a Unix socket can be bound at all. */
interface ListenOptions {
  readonly unix?: UnixListenConfig;
  readonly port?: number;
  readonly hostname?: string;
  readonly socket?: unknown;
}

/**
 * The socket a configuration asks for, or `undefined` for TCP. Refuses every option that would
 * silently turn the listener into TCP or open its directory to others.
 */
export function unixListenTarget(
  caller: string,
  options: ListenOptions,
): UnixListenTarget | undefined {
  const { unix } = options;
  if (unix === undefined) return undefined;
  const target =
    typeof unix === 'string'
      ? { path: unix, mode: undefined }
      : { path: unix.path, mode: unix.mode };
  // Bun silently starts a TCP server on the default port for `unix: ''` —
  // the exact inversion of what a socket-as-credential daemon intends.
  if (target.path.length === 0) {
    throw new Error(`[stitchkit] ${caller}: \`unix\` must be a non-empty socket path`);
  }
  assertUnixSocketPathLength(target.path, caller);
  if (target.mode !== undefined) assertUnixSocketMode(target.mode, caller);
  // Checked on the raw config: `port` has a default further down, and Bun
  // itself silently ignores `port` next to `unix` instead of erroring.
  if (options.port !== undefined || options.hostname !== undefined) {
    throw new Error(
      `[stitchkit] ${caller}: \`unix\` is mutually exclusive with \`port\`/\`hostname\``,
    );
  }
  if (options.socket) {
    throw new Error(
      `[stitchkit] ${caller}: the Socket.IO lifecycle cannot listen on a unix socket — socket.io clients dial TCP only`,
    );
  }
  assertPrivateUnixSocketDirectory(target.path, caller);
  return target;
}

const PROBE_TIMEOUT_MS = 2_000;
const PROBE_SCRIPT = [
  'const socket = require("node:net").connect(process.env.STITCHKIT_UNIX_PROBE);',
  'const answer = (text, code) => process.stdout.write(text, () => process.exit(code));',
  'socket.on("connect", () => answer("alive", 0));',
  'socket.on("error", (error) => {',
  '  const code = typeof error.code === "string" ? error.code : "UNKNOWN";',
  '  const stale = code === "ECONNREFUSED" || code === "ENOENT";',
  '  answer((stale ? "stale:" : "error:") + code, stale ? 10 : 20);',
  '});',
].join('\n');

/**
 * Reclaim a stale socket file left behind by a killed process, refusing every
 * ambiguous case: a non-socket at the path, a socket owned by another user, a
 * path a live listener still answers, a probe timeout, and any connect failure
 * other than `ECONNREFUSED` or `ENOENT`.
 *
 * Called under `withUnixSocketLockSync`, and unlinks only the exact `(dev, ino)`
 * observed before the probe. Spawns `process.execPath` with `BUN_BE_BUN=1` so
 * the probe works in compiled standalone binaries without `bun` on `PATH`.
 */
function reclaimStaleUnixSocket(caller: string, path: string): void {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return;
  if (!stats.isSocket()) {
    throw new Error(
      `[stitchkit] ${caller}: "${path}" exists and is not a socket — refusing to remove it; remove it manually if it is debris`,
    );
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    throw new Error(
      `[stitchkit] ${caller}: unix socket "${path}" is owned by another user — refusing to reclaim it`,
    );
  }
  const probe = spawnSync(
    process.execPath,
    [...(process.versions.bun ? ['--config=/dev/null'] : []), '-e', PROBE_SCRIPT],
    {
      env: { BUN_BE_BUN: '1', STITCHKIT_UNIX_PROBE: path },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: PROBE_TIMEOUT_MS,
      encoding: 'utf8',
    },
  );
  if (probe.error && errnoOf(probe.error) === 'ETIMEDOUT') {
    // Ambiguous — a jammed-but-live listener looks identical to a dead one.
    throw new Error(
      `[stitchkit] ${caller}: liveness probe for unix socket "${path}" timed out — refusing to reclaim; remove the file manually if the previous process is dead`,
    );
  }
  const answer = (probe.stdout ?? '').trim();
  if (probe.status === 0 && answer === 'alive') {
    throw new Error(
      `[stitchkit] ${caller}: unix socket "${path}" is already in use by a live listener`,
    );
  }
  if (probe.status === 10 && answer === 'stale:ENOENT') return;
  if (probe.status === 10 && answer === 'stale:ECONNREFUSED') {
    unlinkUnixSocketIfMatching(path, { dev: stats.dev, ino: stats.ino });
    return;
  }
  if (probe.status === 20 && answer.startsWith('error:')) {
    const code = answer.slice('error:'.length);
    if (code === 'EACCES') {
      throw new Error(
        `[stitchkit] ${caller}: unix socket "${path}" is already in use (connect permission denied)`,
      );
    }
    throw new Error(
      `[stitchkit] ${caller}: failed to probe unix socket "${path}" (${code}) — refusing to remove it`,
    );
  }
  throw new Error(
    `[stitchkit] ${caller}: liveness probe for unix socket "${path}" failed unexpectedly (exit ${String(probe.status)}, signal ${String(probe.signal)}) — refusing to remove it`,
  );
}

/**
 * Binds `target` with `listen` and returns the listener with the file it owns; with a `mode`, the
 * socket is born with exactly it. `listen` binds synchronously; `stop` ends a listener whose
 * birth was refused.
 */
export function listenOnUnixSocket<T>(input: {
  caller: string;
  target: UnixListenTarget;
  listen: (path: string) => T;
  stop: (server: T) => void;
}): { readonly server: T; readonly owned: OwnedUnixSocket } {
  const { caller, target, listen, stop } = input;
  return withUnixSocketLockSync(target.path, () => {
    // The probe child runs before any umask is narrowed, so it inherits the normal one.
    reclaimStaleUnixSocket(caller, target.path);
    const bindStaged = (path: string) => publishStagedUnixSocket(path, listen, stop);
    if (target.mode === undefined) return bindStaged(target.path);
    let started: { readonly server: T; readonly owned: OwnedUnixSocket } | undefined;
    try {
      return bindUnixSocket({ path: target.path, mode: target.mode }, (path) => {
        started = bindStaged(path);
        return started;
      });
    } catch (error) {
      // A refused birth leaves a started listener behind; it must not outlive the refusal.
      if (started) stop(started.server);
      throw error;
    }
  });
}

/** Removes the socket file once, and only while it is still the one this server made. */
export function createUnixSocketCleanup(): {
  track(owned: OwnedUnixSocket): void;
  clean(): void;
} {
  let owned: OwnedUnixSocket | undefined;
  let cleaned = false;
  return {
    track(next) {
      owned = next;
    },
    clean() {
      if (!owned || cleaned) return;
      unlinkUnixSocketIfOwned(owned);
      cleaned = true;
    },
  };
}
