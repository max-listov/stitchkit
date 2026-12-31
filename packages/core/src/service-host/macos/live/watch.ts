/** Tells of edits in the directories of the sources. */
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { type OpenedWatch, watching } from '../../../files/watching';

/** An editor writes a file in several steps, and an agent writes several files. */
const SETTLE_MS = 150;

export interface SourceWatch {
  /** Also looks at the directories of these files, for new ones in them too. */
  add(paths: readonly string[]): void;
  close(): void;
}

export function watchSources(onEdit: () => void): SourceWatch {
  const watches = new Map<string, OpenedWatch>();
  const files = new Set<string>();
  let settle: ReturnType<typeof setTimeout> | undefined;
  const edited = () => {
    clearTimeout(settle);
    settle = setTimeout(onEdit, SETTLE_MS);
  };
  const isNewer = (path: string, since: number) =>
    (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= since;
  // A build is long, so it is begun again only for a file that was really written meanwhile.
  const forget = watching.onMissed((since) => {
    if ([...files, ...watches.keys()].some((path) => isNewer(path, since))) edited();
  });
  return {
    add(paths) {
      for (const path of paths) {
        files.add(path);
        const directory = dirname(path);
        if (watches.has(directory)) continue;
        watches.set(directory, watching.open(directory, edited));
      }
    },
    close() {
      clearTimeout(settle);
      forget();
      for (const watch of watches.values()) watch.close();
      watches.clear();
    },
  };
}
