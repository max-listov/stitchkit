import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { ensurePrivateDirectorySync } from '../files/owner-only';
import { programHome } from '../internal/account-home';
import { assertUnixSocketPathLength } from '../internal/unix-socket-target';

const PROGRAM_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/** `user`: a program of one account. `machine`: a service of the whole Linux machine. */
export type ProgramKind = 'user' | 'machine';

/** The program whose folders are asked for. */
export interface ProgramFoldersOptions {
  /** The name of the program, as its command is written: `stitch-notes`. */
  readonly name: string;
  readonly kind: ProgramKind;
  /** Another place, as for a test: stands for the home directory of the account, or for `/` of the machine. */
  readonly root?: string;
}

/** Where a program keeps its files. Nothing is made until something is written. */
export interface ProgramFolders {
  readonly name: string;
  readonly kind: ProgramKind;
  /** What a person sets. */
  readonly config: string;
  /** What must not be lost. */
  readonly data: string;
  /** What the program remembers between runs: journals, locks, sockets. */
  readonly state: string;
  /** What can be deleted at any time. */
  readonly cache: string;
  /** Programs that other programs start. The folder of an account is shared by all its programs. */
  readonly libexec: string;
  /** The path of a unix socket in `state`; a path longer than the system takes is refused. */
  socket(name: string): string;
}

const userFolders = (home: string, name: string) => ({
  // program-folder: implementation of programFolders itself
  config: join(home, '.config', name),
  // program-folder: implementation of programFolders itself
  data: join(home, '.local', 'share', name),
  // program-folder: implementation of programFolders itself
  state: join(home, '.local', 'state', name),
  // program-folder: implementation of programFolders itself
  cache: join(home, '.cache', name),
  libexec: join(home, '.local', 'libexec'),
});

/**
 * The state stands inside the data, so a folder of the machine is one per program. They are paths of Linux on
 * every system, because the settings of a server are often made on another computer.
 */
const machineFolders = (root: string, name: string) => ({
  config: posix.join(root, 'etc', name),
  data: posix.join(root, 'var', 'lib', name),
  state: posix.join(root, 'var', 'lib', name, 'state'),
  cache: posix.join(root, 'var', 'cache', name),
  libexec: posix.join(root, 'usr', 'local', 'lib', name),
});

/**
 * The folders of a program, the same on Linux and on a Mac.
 *
 * Those of a machine service are named on every system, so a Mac can build the settings of a Linux server.
 * They are made only on Linux, or under another `root`.
 *
 * The home is `HOME`, unless that folder belongs to another account, as under `sudo` on a Mac: then it is the
 * one the system keeps for this account. `XDG_*` is not read: a terminal may have it and a service does not, and
 * the two would work with different files.
 */
export function programFolders(options: ProgramFoldersOptions): ProgramFolders {
  const { name, kind } = options;
  if (!PROGRAM_NAME.test(name))
    throw new TypeError(
      `[stitchkit] the name of a program is small letters, digits, ".", "_" and "-", got ${JSON.stringify(name)}`,
    );
  const root = options.root === undefined ? undefined : resolve(options.root);
  const folders =
    kind === 'machine'
      ? machineFolders(root ?? '/', name)
      : userFolders(root ?? programHome(), name);
  return Object.freeze({
    name,
    kind,
    ...folders,
    socket(file: string): string {
      const path = join(folders.state, file);
      assertUnixSocketPathLength(path, `the folders of ${name}`);
      return path;
    },
  });
}

/** Makes a folder of the program: closed to other accounts for a user, readable for a machine. */
export function makeProgramFolder(folders: ProgramFolders, path: string): void {
  const { kind, name, config } = folders;
  if (kind === 'user') ensurePrivateDirectorySync(path);
  else {
    if (process.platform !== 'linux' && config === machineFolders('/', name).config)
      throw new Error(
        `[stitchkit] ${name}: ${path} is a folder of a Linux machine, and this is another system; here a program has the folders of its account`,
      );
    const first = mkdirSync(path, { recursive: true });
    if (first === undefined) return;
    // The umask of the caller must not close to others what a service of another account reads.
    for (let made = path; made.startsWith(first); made = dirname(made))
      chmodSync(made, 0o755);
  }
}
