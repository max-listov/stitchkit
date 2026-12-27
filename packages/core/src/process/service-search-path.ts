/** Where a service finds programs. launchd and systemd give it the folders of the system alone. */
import { join } from 'node:path';

const SYSTEM = [
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];
/** Homebrew on Apple silicon; on Intel it is `/usr/local`. */
const HOMEBREW = ['/opt/homebrew/bin', '/opt/homebrew/sbin'];

/** Options of {@link serviceSearchPath}. */
export interface ServiceSearchPathOptions {
  /** Folders before all others, for example the one of the program itself. */
  readonly first?: readonly string[];
  /**
   * The home folder of the person: adds `~/.local/bin` and `~/.bun/bin`. Leave it out for a service
   * that must start nothing any program of the person can replace.
   */
  readonly homeDirectory?: string;
  /** Default: this system. */
  readonly platform?: string;
}

/** The `PATH` of a service, with the programs a person installs and the same wherever it started. */
export function serviceSearchPath({
  first = [],
  homeDirectory,
  platform = process.platform,
}: ServiceSearchPathOptions = {}): string {
  const folders = [
    ...first,
    ...(homeDirectory === undefined
      ? []
      : [join(homeDirectory, '.local', 'bin'), join(homeDirectory, '.bun', 'bin')]),
    ...(platform === 'darwin' ? HOMEBREW : []),
    ...SYSTEM,
  ];
  for (const folder of folders)
    if (!folder.startsWith('/') || /[:\0\r\n]/.test(folder))
      throw new TypeError(
        `A folder of a PATH is absolute and has no colon: ${JSON.stringify(folder)}`,
      );
  return [...new Set(folders)].join(':');
}
