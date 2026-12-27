/** What changes a systemd unit from outside its file: `<unit>.d/*.conf` in every place systemd looks. */
import { join, posix } from 'node:path';
import type { SystemdHostAdapter } from './systemd-inspect';

function normalizePosixDir(dir: string): string {
  const normalized = posix.normalize(dir);
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
}

/** A drop-in for every service of the host, which is nobody's word about this one. */
function isForEveryService(
  unitName: string,
  dropInPath: string,
  trustedSearchDirs: ReadonlySet<string>,
): boolean {
  if (!unitName.endsWith('.service')) return false;
  if (!dropInPath.startsWith('/')) return false;
  if (dropInPath.includes('..')) return false;
  if (posix.normalize(dropInPath) !== dropInPath) return false;
  if (!dropInPath.endsWith('.conf')) return false;
  const parentDir = posix.dirname(dropInPath);
  if (posix.basename(parentDir) !== 'service.d') return false;
  return trustedSearchDirs.has(posix.dirname(parentDir));
}

function templateUnitNameOf(unitName: string): string | null {
  const atIndex = unitName.indexOf('@');
  if (atIndex <= 0) return null;
  const dotIndex = unitName.lastIndexOf('.');
  if (dotIndex <= atIndex + 1) return null;
  return `${unitName.slice(0, atIndex + 1)}${unitName.slice(dotIndex)}`;
}

/** `ExecStart=` in any section: a drop-in that has it decides what the service is. */
const SETS_PROGRAM = /^[ \t]*ExecStart[ \t]*=/m;

/** Every drop-in of the unit that is not trusted, sorted. */
export async function findForeignDropIns({
  acceptOthers,
  adapter,
  loaded,
  searchDirs,
  unitName,
}: {
  /** Only a drop-in that puts another program in the place of the one the unit names is foreign. */
  readonly acceptOthers: boolean;
  readonly adapter: SystemdHostAdapter;
  /** `DropInPaths` as systemd has it. */
  readonly loaded: readonly string[];
  readonly searchDirs: readonly string[];
  readonly unitName: string;
}): Promise<string[]> {
  const trustedSearchDirs = new Set(searchDirs.map(normalizePosixDir));
  const found = new Set(
    loaded.filter(
      (path) => path !== '' && !isForEveryService(unitName, path, trustedSearchDirs),
    ),
  );
  const template = templateUnitNameOf(unitName);
  const names = template === null ? [unitName] : [unitName, template];
  for (const dir of searchDirs) {
    for (const name of names) {
      const dropInDir = join(dir, `${name}.d`);
      for (const entry of (await adapter.listDir(dropInDir)) ?? [])
        if (entry.endsWith('.conf')) found.add(join(dropInDir, entry));
    }
  }
  const all = [...found].sort();
  if (!acceptOthers) return all;
  const setProgram = await Promise.all(
    all.map(async (path) => {
      const bytes = await adapter.readFile(path);
      return bytes !== null && SETS_PROGRAM.test(new TextDecoder().decode(bytes));
    }),
  );
  return all.filter((_, index) => setProgram[index]);
}
