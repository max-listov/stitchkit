/**
 * `bun:ffi` where it exists, and what its callers share. No public type may come from here: the
 * declarations of a Node project cannot resolve a module of Bun.
 */

/** The C library of macOS, with libproc in it. */
export const SYSTEM_LIBRARY = '/usr/lib/libSystem.B.dylib';
/** `PROC_PIDPATHINFO_MAXSIZE` of `<libproc.h>`. */
export const DARWIN_PATH_BYTES = 4 * 1024;

export type Ffi = typeof import('bun:ffi');

/** Asked at run time and not imported: a bundler for Node must not look for a Bun module. */
export function bunFfi(): Ffi | undefined {
  if (!process.versions.bun) return undefined;
  // Boundary cast: `getBuiltinModule` is typed for Node's own modules, and Bun answers its own.
  // biome-ignore lint/plugin/no-type-assertions: Bun answers its own module here, see above.
  return process.getBuiltinModule('bun:ffi') as Ffi | undefined;
}
