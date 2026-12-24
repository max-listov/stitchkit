/**
 * The number macOS gives a process anew each time it starts another program (`p_idversion`, the last
 * word of an audit token). A process ID alone names whatever the process has become since.
 */
import { bunFfi, SYSTEM_LIBRARY } from './bun-ffi';

const PROC_PIDUNIQIDENTIFIERINFO = 17;
/** `struct proc_uniqidentifierinfo`; the system tells it of the processes of every user. */
const IDENTIFIERS = { size: 56, version: 32 };

function open() {
  const ffi = process.platform === 'darwin' ? bunFfi() : undefined;
  if (!ffi) return undefined;
  const { i32, u64, ptr } = ffi.FFIType;
  const { proc_pidinfo } = ffi.dlopen(SYSTEM_LIBRARY, {
    proc_pidinfo: { args: [i32, i32, u64, ptr, i32], returns: i32 },
  }).symbols;
  return (pid: number): number | undefined => {
    const bytes = new Uint8Array(IDENTIFIERS.size);
    const written = proc_pidinfo(
      pid,
      PROC_PIDUNIQIDENTIFIERINFO,
      0,
      ffi.ptr(bytes),
      bytes.byteLength,
    );
    return written === IDENTIFIERS.size
      ? new DataView(bytes.buffer).getUint32(IDENTIFIERS.version, true)
      : undefined;
  };
}
let read: ReturnType<typeof open>;

/** `undefined` for a process that has ended, and where the system cannot be asked. */
export function currentPidVersion(pid: number): number | undefined {
  read ??= open();
  return read?.(pid);
}
