/** Tells of edits in the directories of the sources. */
import { type FSWatcher, watch } from 'node:fs';
import { dirname } from 'node:path';

/** An editor writes a file in several steps, and an agent writes several files. */
const SETTLE_MS = 150;

export interface SourceWatch {
  /** Also looks at the directories of these files, for new ones in them too. */
  add(paths: readonly string[]): void;
  close(): void;
}

export function watchSources(onEdit: () => void): SourceWatch {
  const watchers = new Map<string, FSWatcher>();
  let settle: ReturnType<typeof setTimeout> | undefined;
  return {
    add(paths) {
      for (const directory of new Set(paths.map((path) => dirname(path)))) {
        if (watchers.has(directory)) continue;
        const watcher = watch(directory, () => {
          clearTimeout(settle);
          settle = setTimeout(onEdit, SETTLE_MS);
        });
        watchers.set(directory, watcher);
      }
    },
    close() {
      clearTimeout(settle);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
