/**
 * Who holds the other end of a Unix connection, as the kernel says it.
 *
 * The kernel keeps the peer of the accepted socket, also one of another user: `LOCAL_PEERTOKEN` on macOS,
 * `SO_PEERCRED` on Linux. The program cannot set it, unlike anything it writes into a request.
 * Reading it takes one C call, so this works on Bun, which has `bun:ffi`; on Node there is no
 * reader and the answer is `undefined`.
 */
import { readFileSync, readlinkSync } from 'node:fs';
import type { Socket } from 'node:net';
import { bunFfi, DARWIN_PATH_BYTES, type Ffi, SYSTEM_LIBRARY } from './bun-ffi';
import { errnoOf } from './errno';
import type { UnixPeer } from './local-peer';

/** Reads the peer of an accepted connection; `undefined` when the system does not name one. */
export type UnixPeerReader = (socket: Socket) => UnixPeer | undefined;

/** `2 * MAXCOMLEN` of `<sys/param.h>` and a zero, rounded up. */
const DARWIN_NAME_BYTES = 64;
/** `<sys/un.h>` on macOS. */
const SOL_LOCAL = 0;
const LOCAL_PEERTOKEN = 0x006;
/** `audit_token_t` of `<mach/message.h>`: eight words. */
const TOKEN = { words: 8, effectiveUid: 1, pid: 5, pidVersion: 7 };
/** `<asm-generic/socket.h>`, the values of x86-64 and arm64. */
const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
/** `struct ucred`: pid, uid, gid. */
const UCRED_FIELDS = 3;
/** The C library of glibc, then of musl. */
const LINUX_LIBRARIES = [
  'libc.so.6',
  `libc.musl-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}.so.1`,
];

/** Bun keeps the descriptor of an accepted socket on its handle, not in its types. */
function descriptorOf(socket: Socket): number | undefined {
  const handle: unknown = Reflect.get(socket, '_handle');
  const fd: unknown =
    typeof handle === 'object' && handle ? Reflect.get(handle, 'fd') : undefined;
  return typeof fd === 'number' && fd >= 0 ? fd : undefined;
}

function darwinReader(ffi: Ffi): UnixPeerReader {
  const { FFIType, ptr } = ffi;
  const { getsockopt, proc_pidpath, proc_name } = ffi.dlopen(SYSTEM_LIBRARY, {
    getsockopt: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    proc_pidpath: {
      args: [FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    proc_name: {
      args: [FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
  }).symbols;
  return (socket) => {
    const fd = descriptorOf(socket);
    if (fd === undefined) return undefined;
    const token = new Uint32Array(TOKEN.words);
    const size = new Uint32Array([token.byteLength]);
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, ptr(token), ptr(size)) !== 0)
      return undefined;
    const pid = token[TOKEN.pid];
    const uid = token[TOKEN.effectiveUid];
    const pidVersion = token[TOKEN.pidVersion];
    if (size[0] !== token.byteLength || !pid || uid === undefined) return undefined;
    if (pidVersion === undefined) return undefined;
    const path = new Uint8Array(DARWIN_PATH_BYTES);
    const written = proc_pidpath(pid, ptr(path), path.byteLength);
    const name = new Uint8Array(DARWIN_NAME_BYTES);
    const named = proc_name(pid, ptr(name), name.byteLength);
    return {
      ...{ pid, uid, pidVersion },
      executable:
        written > 0 ? new TextDecoder().decode(path.subarray(0, written)) : null,
      name: named > 0 ? new TextDecoder().decode(name.subarray(0, named)) : null,
    };
  };
}

export const linuxExecutable = (pid: number): string | null =>
  shownTo(() => readlinkSync(`/proc/${pid}/exe`));

const linuxName = (pid: number): string | null =>
  shownTo(() => readFileSync(`/proc/${pid}/comm`, 'utf8').trimEnd());

function shownTo(read: () => string): string | null {
  try {
    return read();
  } catch (error) {
    const code = errnoOf(error);
    // Gone, or a process of another user.
    if (code === 'ENOENT' || code === 'ESRCH' || code === 'EACCES') return null;
    throw error;
  }
}

function linuxReader(ffi: Ffi): UnixPeerReader | undefined {
  const { FFIType, ptr } = ffi;
  const open = (library: string) =>
    ffi.dlopen(library, {
      getsockopt: {
        args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
    }).symbols;
  let getsockopt: ReturnType<typeof open>['getsockopt'] | undefined;
  for (const library of LINUX_LIBRARIES) {
    try {
      getsockopt = open(library).getsockopt;
      break;
    } catch {
      // The other C library, or none this process can load.
    }
  }
  if (!getsockopt) return undefined;
  const read = getsockopt;
  return (socket) => {
    const fd = descriptorOf(socket);
    if (fd === undefined) return undefined;
    const value = new Uint32Array(UCRED_FIELDS);
    const size = new Uint32Array([value.byteLength]);
    if (read(fd, SOL_SOCKET, SO_PEERCRED, ptr(value), ptr(size)) !== 0) return undefined;
    const [pid, uid] = value;
    if (!pid || uid === undefined) return undefined;
    return {
      ...{ pid, uid, pidVersion: null },
      executable: linuxExecutable(pid),
      name: linuxName(pid),
    };
  };
}

let reader: UnixPeerReader | null | undefined;

/** The reader of this runtime and system, or `undefined` where the peer cannot be read. */
export function unixPeerReader(): UnixPeerReader | undefined {
  if (reader === undefined) {
    const ffi = bunFfi();
    const found =
      ffi && process.platform === 'darwin'
        ? darwinReader(ffi)
        : ffi && process.platform === 'linux'
          ? linuxReader(ffi)
          : undefined;
    reader = found ?? null;
  }
  return reader ?? undefined;
}
