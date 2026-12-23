/**
 * Who holds the other end of a Unix connection, as the kernel says it.
 *
 * The kernel keeps the process ID of the peer on the accepted socket: `LOCAL_PEERPID` on macOS,
 * `SO_PEERCRED` on Linux. The program cannot set it, unlike anything it writes into a request.
 * Reading it takes one C call, so this works on Bun, which has `bun:ffi`; on Node there is no
 * reader and the answer is `undefined`.
 */
import { readlinkSync } from 'node:fs';
import type { Socket } from 'node:net';
import { errnoOf } from './errno';

/** The process on the other end of a Unix connection, read when the connection was accepted. */
export interface UnixPeer {
  readonly pid: number;
  /**
   * The absolute path of the file it runs. `null` when the process had already ended, or when the
   * system does not show it to this user.
   */
  readonly executable: string | null;
}

/** Reads the peer of an accepted connection; `undefined` when the system does not name one. */
export type UnixPeerReader = (socket: Socket) => UnixPeer | undefined;

/** `<sys/un.h>` on macOS. */
const SOL_LOCAL = 0;
const LOCAL_PEERPID = 0x002;
/** `PROC_PIDPATHINFO_MAXSIZE` of `<libproc.h>`. */
const DARWIN_PATH_BYTES = 4 * 1024;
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

type Ffi = typeof import('bun:ffi');

/** Asked at run time and not imported: a bundler for Node must not look for a Bun module. */
function bunFfi(): Ffi | undefined {
  if (!process.versions.bun) return undefined;
  // Boundary cast: `getBuiltinModule` is typed for Node's own modules, and Bun answers its own.
  return process.getBuiltinModule('bun:ffi') as Ffi | undefined;
}

/** Bun keeps the descriptor of an accepted socket on its handle, not in its types. */
function descriptorOf(socket: Socket): number | undefined {
  const handle: unknown = Reflect.get(socket, '_handle');
  const fd: unknown =
    typeof handle === 'object' && handle ? Reflect.get(handle, 'fd') : undefined;
  return typeof fd === 'number' && fd >= 0 ? fd : undefined;
}

function darwinReader(ffi: Ffi): UnixPeerReader {
  const { FFIType, ptr } = ffi;
  const { getsockopt, proc_pidpath } = ffi.dlopen('/usr/lib/libSystem.B.dylib', {
    getsockopt: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    proc_pidpath: {
      args: [FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
  }).symbols;
  return (socket) => {
    const fd = descriptorOf(socket);
    if (fd === undefined) return undefined;
    const value = new Int32Array(1);
    const size = new Uint32Array([value.byteLength]);
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, ptr(value), ptr(size)) !== 0)
      return undefined;
    const pid = value[0] ?? 0;
    if (pid <= 0) return undefined;
    const path = new Uint8Array(DARWIN_PATH_BYTES);
    const written = proc_pidpath(pid, ptr(path), path.byteLength);
    return {
      pid,
      executable: written > 0 ? new TextDecoder().decode(path.subarray(0, written)) : null,
    };
  };
}

function linuxExecutable(pid: number): string | null {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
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
    const value = new Int32Array(UCRED_FIELDS);
    const size = new Uint32Array([value.byteLength]);
    if (read(fd, SOL_SOCKET, SO_PEERCRED, ptr(value), ptr(size)) !== 0) return undefined;
    const pid = value[0] ?? 0;
    return pid > 0 ? { pid, executable: linuxExecutable(pid) } : undefined;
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
