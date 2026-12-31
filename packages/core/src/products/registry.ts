/**
 * The list of programs of one machine: a file for each, put there when the program is installed and
 * taken out when it is removed.
 */
import { mkdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { writeFileAtomicSync } from '../internal/atomic-file';
import { errnoOf } from '../internal/errno';
import { safeJsonParse } from '../internal/safe-json';
import {
  PROGRAM_CONTRACT,
  type ProgramRegistration,
  ProgramRegistrationSchema,
} from './registration';
import { ProductIdSchema } from './release';

/** Which file of the list belongs to a program. */
export interface ProgramPlace {
  /**
   * Where the programs of this machine are listed, one file for each. The program that reads them
   * owns the folder around it.
   */
  readonly directory: string;
  /** The id of the program: lowercase words joined by `-`. */
  readonly id: string;
}

const fileOf = ({ directory, id }: ProgramPlace): string => {
  if (!isAbsolute(directory))
    throw new Error(`[stitchkit] the list of programs needs a whole path: ${directory}`);
  return join(directory, `${ProductIdSchema.parse(id)}.json`);
};

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * What became of the entry. `failed`: the list could not be read or written, and `reason` says why
 * in one sentence.
 */
export type ProgramRegistered =
  | { readonly status: 'registered' | 'unchanged' }
  | { readonly status: 'failed'; readonly reason: string };

/** What became of the entry. `of-another`: it names another installation, and stays. */
export type ProgramUnregistered =
  | { readonly status: 'removed' | 'absent' | 'of-another' }
  | { readonly status: 'failed'; readonly reason: string };

/** An installation does not fail because of the list, so what the disk refuses is an answer. */
function answered<T>(
  file: string,
  work: () => T,
): T | { status: 'failed'; reason: string } {
  try {
    return work();
  } catch (error) {
    const why =
      errnoOf(error) ?? (error instanceof Error ? error.message : String(error));
    return {
      status: 'failed',
      reason: `the list of programs was not changed, ${file}: ${why}`,
    };
  }
}

/**
 * Puts the file of a program in the list, or renews it. It makes the folder when there is none: the
 * program that reads the list may be installed later, and finds the others then. It throws only for a
 * mistake in what it was given: a folder or a program without the whole path, an id that is none.
 * A program with a `socket` gets the number of the contract beside it.
 */
export function registerProgram(
  place: ProgramPlace,
  registration: ProgramRegistration,
): ProgramRegistered {
  const file = fileOf(place);
  const entry = ProgramRegistrationSchema.parse({
    ...registration,
    ...(registration.socket !== undefined && { contract: PROGRAM_CONTRACT }),
  });
  const text = `${JSON.stringify(entry, null, 2)}\n`;
  return answered(file, (): ProgramRegistered => {
    if (readText(file) === text) return { status: 'unchanged' };
    mkdirSync(place.directory, { recursive: true, mode: 0o700 });
    writeFileAtomicSync(file, text, { mode: 0o600 });
    return { status: 'registered' };
  });
}

/** Without the reader the folder and the one around it were made for this file alone. */
function removeEmptyFolders(directory: string): void {
  try {
    rmdirSync(directory);
    rmdirSync(dirname(directory));
  } catch {
    // It holds something, or somebody else took it away: the entry is out of the list either way.
  }
}

/** The program a file names, or `undefined` when it cannot be read as one. */
function programOf(text: string): string | undefined {
  try {
    return ProgramRegistrationSchema.safeParse(safeJsonParse(text)).data?.command[0];
  } catch {
    return undefined;
  }
}

/**
 * Takes the file of a program out of the list when it is uninstalled. A file that names another
 * program stays: a second installation under the same id has put its own there. A folder that is
 * empty then goes too. It throws as `registerProgram` does.
 */
export function unregisterProgram(
  place: ProgramPlace,
  program: string,
): ProgramUnregistered {
  const file = fileOf(place);
  return answered(file, (): ProgramUnregistered => {
    const text = readText(file);
    if (text === undefined) return { status: 'absent' };
    const named = programOf(text);
    if (named !== undefined && named !== program) return { status: 'of-another' };
    rmSync(file);
    removeEmptyFolders(place.directory);
    return { status: 'removed' };
  });
}
