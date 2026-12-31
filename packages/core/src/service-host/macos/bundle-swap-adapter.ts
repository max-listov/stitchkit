/** How two bundles change places on this Mac, and what macOS is told about it. */
import { constants as fsConstants } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import {
  loadDarwinBinding,
  requireDarwinServiceHostMethod,
} from '../../internal/darwin-binding';
import { forgetRegistration, registerBundle } from './launch-services';

/** Injectable filesystem swap and LaunchServices host adapter for {@link replaceAppBundle}. */
export interface MacosBundleSwapAdapter {
  swapDirectories(fromDirPath: string, toDirPath: string): Promise<void>;
  /** Optional directory rename hook (defaults to `node:fs/promises` `rename`). */
  renameDirectory?: (fromDirPath: string, toDirPath: string) => Promise<void>;
  registerBundle(appPath: string): Promise<void>;
  forgetRegistration(appPath: string): Promise<void>;
}

const swapAt = () => requireDarwinServiceHostMethod(loadDarwinBinding(), 'renameSwapAt');

/**
 * Loads what the swap needs. macOS checks a native module when it is loaded for the first time, which held
 * up an installation for a quarter of a second with the old app already gone. It is also the time to learn
 * that the module is not there.
 */
export function prepareSwapDarwin(): void {
  swapAt();
}

/** Atomically exchange two directories using pinned `dirfd`s and `renameatx_np(..., RENAME_SWAP)`. */
export async function swapDirectoriesDarwin(
  fromDirPath: string,
  toDirPath: string,
): Promise<void> {
  const renameSwapAt = swapAt();
  const flags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY;
  const fromParent = await open(dirname(fromDirPath), flags);
  try {
    const toParent = await open(dirname(toDirPath), flags);
    try {
      renameSwapAt(
        fromParent.fd,
        basename(fromDirPath),
        toParent.fd,
        basename(toDirPath),
      );
    } finally {
      await toParent.close();
    }
  } finally {
    await fromParent.close();
  }
}

/**
 * Build the default swap and LaunchServices adapter backed by Darwin N-API `renameSwapAt`
 * and `lsregister` (honoring `STITCHKIT_DISABLE_HOST_LSREGISTER` when not overridden).
 */
export function createDefaultMacosBundleSwapAdapter(
  overrides?: Partial<MacosBundleSwapAdapter>,
): MacosBundleSwapAdapter {
  return {
    swapDirectories: overrides?.swapDirectories ?? swapDirectoriesDarwin,
    renameDirectory: overrides?.renameDirectory ?? rename,
    registerBundle:
      overrides?.registerBundle ?? ((appPath) => registerBundle({ bundlePath: appPath })),
    forgetRegistration:
      overrides?.forgetRegistration ??
      (async (appPath) => {
        await forgetRegistration({ bundlePath: appPath });
      }),
  };
}

/** Forgets a bundle; best effort, so it never masks the error of an installation or of its way back. */
export async function safeForget(
  adapter: MacosBundleSwapAdapter,
  appPath: string,
): Promise<void> {
  try {
    await adapter.forgetRegistration(appPath);
  } catch {
    // The caller has the error that matters.
  }
}

/** Registers a bundle, best effort as {@link safeForget}. */
export async function safeRegister(
  adapter: MacosBundleSwapAdapter,
  appPath: string,
): Promise<void> {
  try {
    await adapter.registerBundle(appPath);
  } catch {
    // The caller has the error that matters.
  }
}
