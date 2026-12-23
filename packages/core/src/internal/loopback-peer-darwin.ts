/**
 * The sockets of processes on macOS, read with libproc: `lsof` reads the same data and takes some
 * 300 ms, longer than the call it would explain.
 *
 * The numbers are those of `<sys/proc_info.h>`. The system says how much it wrote, and a size that
 * is not the expected one gives no answer instead of a wrong one.
 */

import { DARWIN_PATH_BYTES, type Ffi, SYSTEM_LIBRARY } from './bun-ffi';
import type { ClientEnd, ProcessTable } from './loopback-peer-search';

const PROC_ALL_PIDS = 1;
const PROC_PIDLISTFDS = 1;
const PROC_PIDVNODEPATHINFO = 9;
const PROC_PIDT_SHORTBSDINFO = 13;
const PROC_PIDFDSOCKETINFO = 3;
const PROX_FDTYPE_SOCKET = 2;
const SOCKINFO_TCP = 2;
const INI_IPV4 = 1;

/** `struct proc_fdinfo`: the descriptor and its type. */
const DESCRIPTOR_BYTES = 8;
const MAX_DESCRIPTORS = 16_384;
const MAX_PROCESSES = 16_384;
/** `struct socket_fdinfo`; ports are in network byte order, an IPv4 address is the last word. */
const SOCKET = {
  size: 792,
  kind: 256,
  remotePort: 264,
  localPort: 268,
  version: 288,
  localAddress: 312,
};
/** `struct proc_vnodepathinfo`: the working directory, then the root directory. */
const PATHS = { size: 2352, workingDirectory: 152, length: 1024 };
/** `struct proc_bsdshortinfo`. */
const PROCESS = { size: 64, parent: 4 };
const NAME_BYTES = 256;

function open(ffi: Ffi) {
  const { i32, u32, u64, ptr } = ffi.FFIType;
  return ffi.dlopen(SYSTEM_LIBRARY, {
    proc_listpids: { args: [u32, u32, ptr, i32], returns: i32 },
    proc_pidinfo: { args: [i32, i32, u64, ptr, i32], returns: i32 },
    proc_pidfdinfo: { args: [i32, i32, i32, ptr, i32], returns: i32 },
    proc_pidpath: { args: [i32, ptr, u32], returns: i32 },
    proc_name: { args: [i32, ptr, u32], returns: i32 },
  }).symbols;
}
let library: ReturnType<typeof open> | undefined;

/** The text of a C string in a buffer. */
function textOf(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
}

/** Exported for its test: whether these bytes describe the client's end of the connection. */
export function isClientSocket(socket: DataView, client: ClientEnd): boolean {
  if (socket.getInt32(SOCKET.kind, true) !== SOCKINFO_TCP) return false;
  if (socket.getUint16(SOCKET.localPort) !== client.port) return false;
  if (socket.getUint16(SOCKET.remotePort) !== client.serverPort) return false;
  const isV4 = (socket.getUint8(SOCKET.version) & INI_IPV4) !== 0;
  if (isV4 !== (client.address.length === 4)) return false;
  const start = SOCKET.localAddress + 16 - client.address.length;
  return client.address.every((byte, at) => socket.getUint8(start + at) === byte);
}

export function darwinTable(ffi: Ffi, client: ClientEnd): ProcessTable {
  library ??= open(ffi);
  const system = library;
  const { ptr } = ffi;
  const descriptors = new DataView(new ArrayBuffer(DESCRIPTOR_BYTES * MAX_DESCRIPTORS));
  const socket = new DataView(new ArrayBuffer(SOCKET.size));
  /** One structure about a process, or `undefined` when the system does not give it. */
  const info = (pid: number, kind: number, size: number) => {
    const bytes = new Uint8Array(size);
    return system.proc_pidinfo(pid, kind, 0, ptr(bytes), size) === size
      ? bytes
      : undefined;
  };
  return {
    processes() {
      const pids = new Int32Array(MAX_PROCESSES);
      const bytes = system.proc_listpids(PROC_ALL_PIDS, 0, ptr(pids), pids.byteLength);
      return [...pids.subarray(0, Math.max(0, bytes) / pids.BYTES_PER_ELEMENT)].filter(
        (pid) => pid > 0,
      );
    },
    holds(pid) {
      const bytes = system.proc_pidinfo(
        pid,
        PROC_PIDLISTFDS,
        0,
        ptr(descriptors),
        descriptors.byteLength,
      );
      for (let at = 0; at + DESCRIPTOR_BYTES <= bytes; at += DESCRIPTOR_BYTES) {
        if (descriptors.getUint32(at + 4, true) !== PROX_FDTYPE_SOCKET) continue;
        const written = system.proc_pidfdinfo(
          pid,
          descriptors.getInt32(at, true),
          PROC_PIDFDSOCKETINFO,
          ptr(socket),
          SOCKET.size,
        );
        if (written === SOCKET.size && isClientSocket(socket, client)) return true;
      }
      return false;
    },
    parentOf(pid) {
      const bytes = info(pid, PROC_PIDT_SHORTBSDINFO, PROCESS.size);
      const parent = bytes && new DataView(bytes.buffer).getUint32(PROCESS.parent, true);
      return parent || undefined;
    },
    describe(pid) {
      const path = new Uint8Array(DARWIN_PATH_BYTES);
      const length = system.proc_pidpath(pid, ptr(path), path.byteLength);
      const name = new Uint8Array(NAME_BYTES);
      system.proc_name(pid, ptr(name), name.byteLength);
      const paths = info(pid, PROC_PIDVNODEPATHINFO, PATHS.size);
      const directory = paths?.subarray(
        PATHS.workingDirectory,
        PATHS.workingDirectory + PATHS.length,
      );
      return {
        executable: length > 0 ? textOf(path) : null,
        name: textOf(name) || null,
        workingDirectory: (directory && textOf(directory)) || null,
      };
    },
  };
}
