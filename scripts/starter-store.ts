import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseLock, record } from './bun-lock';

/**
 * Bun's isolated linker keeps every package it has installed under `node_modules/.bun` and never
 * drops one the lockfile stopped naming: an install over an older store only adds to it. The
 * starter workspace is reinstalled on every `bun install` of this repository, so each bump of
 * `stitchkit`, `next` or a DevKit preview left its previous copy behind.
 */

/** The `+<16 hex>` a store entry carries for the peer set it was linked against. */
const PEER_SET_SUFFIX = /\+[0-9a-f]{16}$/;

/** The store directory names `bun.lock` resolves: `name@resolution` with every `/` as `+`. */
export function lockedStoreNames(lock: string): Set<string> {
  const names = new Set<string>();
  for (const entry of Object.values(record(record(parseLock(lock)).packages))) {
    const id = Array.isArray(entry) ? entry[0] : undefined;
    if (typeof id === 'string') names.add(id.replaceAll('/', '+'));
  }
  return names;
}

/** Store entries no resolution in `bun.lock` names, with or without their peer-set suffix. */
export function staleStoreEntries(entries: readonly string[], lock: string): string[] {
  const locked = lockedStoreNames(lock);
  return entries
    .filter((entry) => entry !== 'node_modules')
    .filter(
      (entry) => !locked.has(entry) && !locked.has(entry.replace(PEER_SET_SUFFIX, '')),
    )
    .sort();
}

/**
 * Remove an install's `node_modules` — the root's and every workspace's — when its store holds a
 * package `bun.lock` no longer names, so the next `bun install --frozen-lockfile` links only what
 * the lockfile resolves (from Bun's global cache, without a download). Returns the stale entries.
 */
export async function clearStaleStore(root: string): Promise<string[]> {
  const store = join(root, 'node_modules/.bun');
  if (!existsSync(store)) return [];
  const lock = await readFile(join(root, 'bun.lock'), 'utf8');
  const stale = staleStoreEntries(await readdir(store), lock);
  if (stale.length === 0) return [];
  const workspaces = Object.keys(record(record(parseLock(lock)).workspaces));
  await Promise.all(
    workspaces.map((workspace) =>
      rm(join(root, workspace, 'node_modules'), { force: true, recursive: true }),
    ),
  );
  return stale;
}
