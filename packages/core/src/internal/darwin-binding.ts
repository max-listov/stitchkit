/** One lazy Node-API boundary for the packaged Darwin operating-system primitives. */
import loadDarwinAddon from '#stitchkit-darwin-native';
import { DarwinBackendError, darwinLoadStage } from './darwin-binding-error';

export interface DarwinEntry {
  name: string;
  mode: number;
  size: number;
}

/** One process as the kernel lists it. */
export interface DarwinProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly sid?: number;
  readonly leadsSession: boolean;
  readonly state: string;
  readonly started: string;
}

export interface DarwinBinding {
  processIdentity(pid: number): unknown;
  openDirectoryAt(directory: number, name: string, searchOnly: boolean): number;
  reopenDirectory(directory: number, searchOnly: boolean): number;
  changeDirectory(directory: number): void;
  openFileAt(directory: number, name: string): number;
  createFileAt(directory: number, name: string, mode: number): number;
  createDirectoryAt(directory: number, name: string, mode: number): boolean;
  statAt(directory: number, name: string): Omit<DarwinEntry, 'name'> | null;
  listAt(
    directory: number,
    maxEntries?: number,
    progress?: (entry: boolean) => void,
  ): readonly DarwinEntry[];
  renameAt(directory: number, source: string, target: string): void;
  unlinkAt(directory: number, name: string): void;
  renameSwapAt?(
    fromDirectory: number,
    fromName: string,
    toDirectory: number,
    toName: string,
  ): void;
  responsiblePid?(pid: number): number;
  processPath?(pid: number): string;
  processTable?(): DarwinProcess[];
  /** The state letter of one process, `Z` for a zombie; `null` when there is none. */
  processState?(pid: number): string | null;
}

export type DarwinServiceHostMethodName =
  | 'renameSwapAt'
  | 'responsiblePid'
  | 'processPath';

/**
 * Retrieve an optional macOS service-host method from a loaded Darwin binding,
 * throwing a structured `EOPNOTSUPP` error if the packaged native addon predates
 * the method.
 */
export function requireDarwinServiceHostMethod<K extends DarwinServiceHostMethodName>(
  binding: DarwinBinding,
  name: K,
): NonNullable<DarwinBinding[K]> {
  const fn = binding[name];
  if (typeof fn !== 'function') {
    throw Object.assign(new Error(`Darwin native helper missing method: ${name}`), {
      code: 'EOPNOTSUPP',
    });
  }
  return fn;
}

export function hasFunctions(value: unknown, names: readonly string[]): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    names.every((name) => typeof Reflect.get(value, name) === 'function')
  );
}

let darwinBinding: DarwinBinding | undefined;

export function loadDarwinBinding(): DarwinBinding {
  if (darwinBinding) return darwinBinding;
  if (process.arch !== 'arm64' && process.arch !== 'x64') {
    throw new DarwinBackendError('architecture');
  }
  let loaded: unknown;
  try {
    loaded = loadDarwinAddon();
  } catch (cause) {
    throw new DarwinBackendError(darwinLoadStage(cause), cause);
  }
  const methods = [
    'openDirectoryAt',
    'reopenDirectory',
    'changeDirectory',
    'openFileAt',
    'createFileAt',
    'createDirectoryAt',
    'statAt',
    'listAt',
    'renameAt',
    'unlinkAt',
    'processIdentity',
  ];
  if (!hasFunctions(loaded, methods)) {
    throw new DarwinBackendError('surface');
  }
  // Native Node-API is an untyped external boundary; every callable was checked above.
  // biome-ignore lint/plugin/no-type-assertions: every callable of the native add-on was checked above.
  darwinBinding = loaded as DarwinBinding;
  return darwinBinding;
}
