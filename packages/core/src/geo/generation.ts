import type { GeoIpReader } from './types';

/** One opened set of files, counted while lookups use it and closed once they finish. */
export interface ReaderGeneration {
  readonly reader: GeoIpReader;
  readonly revision: string;
  lookups: number;
  retired: boolean;
  closePromise?: Promise<void>;
  closeResolve?: () => void;
  closing?: boolean;
}

/** Close a retired generation once; a close failure goes to `onError`. */
export async function finishRetire(
  current: ReaderGeneration,
  onError: ((error: unknown) => void) | undefined,
): Promise<void> {
  if (current.closing) return current.closePromise ?? Promise.resolve();
  current.closing = true;
  try {
    await current.reader.close?.();
  } catch (error) {
    onError?.(error);
  } finally {
    current.closeResolve?.();
  }
}

/** Retire a generation: it closes now, or after the last in-flight lookup settles. */
export function retire(
  current: ReaderGeneration,
  onError: ((error: unknown) => void) | undefined,
): Promise<void> {
  current.retired = true;
  if (current.closePromise) return current.closePromise;
  if (current.lookups > 0) {
    current.closePromise = new Promise<void>((resolve) => {
      current.closeResolve = resolve;
    });
    return current.closePromise;
  }
  current.closePromise = finishRetire(current, onError);
  return current.closePromise;
}
