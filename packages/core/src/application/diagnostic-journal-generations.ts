import { lstat, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { errnoOf } from '../internal/errno';
import { ARCHIVE_SUFFIX } from './diagnostic-journal-archive';
import {
  type DiagnosticJournalQuarantinedFile,
  type DiagnosticJournalStartupRefusal,
  quarantinedOrigin,
} from './diagnostic-journal-quarantine';

/** A generation as it was written, or its archive. */
export type GenerationForm = 'plain' | 'archive';
const FORMS: readonly GenerationForm[] = ['plain', 'archive'];

/** The path of numbered generation `index` of the journal at `path`. */
export function generation(path: string, index: number, form: GenerationForm = 'plain') {
  return `${path}.${index}${form === 'archive' ? ARCHIVE_SUFFIX : ''}`;
}

/** The archive an open journal is writing: outside the generation names until it is complete. */
export function unfinishedArchive(path: string, epoch: string): string {
  return `${path}.compressing-${epoch}`;
}

function parseGeneration(
  name: string,
  prefix: string,
): { readonly index: number; readonly form: GenerationForm } | undefined {
  if (!name.startsWith(prefix)) return undefined;
  const [, digits, suffix] = /^(\d+)(\.gz)?$/.exec(name.slice(prefix.length)) ?? [];
  const index = Number(digits);
  if (digits === undefined || !Number.isSafeInteger(index) || index < 1) return undefined;
  return { index, form: suffix === undefined ? 'plain' : 'archive' };
}

export async function removeIfPresent(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error('Diagnostic journal generations must be regular files');
    }
    await unlink(path);
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') throw error;
  }
}

async function moveIfPresent(from: string, to: string): Promise<boolean> {
  try {
    const info = await lstat(from);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error('Diagnostic journal generations must be regular files');
    }
    await rename(from, to);
    return true;
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') throw error;
    return false;
  }
}

/** Size on the disk by form; both are there only while one takes the place of the other. */
type Slot = Readonly<Partial<Record<GenerationForm, number>>>;

/** The closed generations of one open journal: what is where, and how much of the disk it takes. */
export class GenerationSlots {
  #slots = new Map<number, Slot>();

  constructor(
    private readonly path: string,
    private readonly maxFiles: number,
  ) {}

  get files(): number {
    return this.#slots.size;
  }

  get bytes(): number {
    let total = 0;
    for (const slot of this.#slots.values())
      total += (slot.plain ?? 0) + (slot.archive ?? 0);
    return total;
  }

  has(index: number, form: GenerationForm): boolean {
    return this.#slots.get(index)?.[form] !== undefined;
  }

  /** Indexes of the generations that have this form and no other, newest first. */
  only(form: GenerationForm): number[] {
    return [...this.#slots]
      .filter(([, slot]) =>
        FORMS.every((other) => (slot[other] !== undefined) === (other === form)),
      )
      .map(([index]) => index)
      .sort((left, right) => left - right);
  }

  /** Indexes of the generations that are there in both forms. */
  both(): number[] {
    return [...this.#slots]
      .filter(([, slot]) => FORMS.every((form) => slot[form] !== undefined))
      .map(([index]) => index);
  }

  record(index: number, form: GenerationForm, bytes: number | undefined): void {
    const { [form]: _, ...other } = this.#slots.get(index) ?? {};
    const slot: Slot = bytes === undefined ? other : { ...other, [form]: bytes };
    if (FORMS.some((one) => slot[one] !== undefined)) this.#slots.set(index, slot);
    else this.#slots.delete(index);
  }

  /** Forget the generation at this path; it was moved aside. */
  forget(file: string): void {
    for (const index of [...this.#slots.keys()])
      for (const form of FORMS)
        if (generation(this.path, index, form) === file)
          this.record(index, form, undefined);
  }

  /** The files to read, oldest first. Of two forms the plain one: it is the original. */
  paths(): string[] {
    return [...this.#slots]
      .sort(([left], [right]) => right - left)
      .map(([index, slot]) =>
        generation(this.path, index, slot.plain === undefined ? 'archive' : 'plain'),
      );
  }

  /** Make room at 1 by moving every generation up, and drop the one that has no place left. */
  async shift(activeBytes: number): Promise<void> {
    const at = (index: number, form: GenerationForm) =>
      generation(this.path, index, form);
    for (const form of FORMS) await removeIfPresent(at(this.maxFiles - 1, form));
    for (let index = this.maxFiles - 2; index >= 1; index -= 1)
      for (const form of FORMS) await moveIfPresent(at(index, form), at(index + 1, form));
    const closed = await moveIfPresent(this.path, at(1, 'plain'));
    const moved = [...this.#slots]
      .filter(([index]) => index + 1 < this.maxFiles)
      .map(([index, slot]) => [index + 1, slot] as const);
    this.#slots = new Map(moved);
    if (closed) this.record(1, 'plain', activeBytes);
  }
}

interface GenerationListing {
  /** Files ordinary retention removes: generations at or beyond `maxFiles`. */
  readonly expired: readonly string[];
  /** What an interrupted compression left; its generation is still there in the plain form. */
  readonly unfinished: readonly string[];
  readonly slots: GenerationSlots;
  /** Names that were not regular files and were moved aside. */
  readonly quarantined: readonly DiagnosticJournalQuarantinedFile[];
  /** Quarantined files earlier opens left beside the journal, by name. */
  readonly quarantinedEarlier: readonly DiagnosticJournalQuarantinedFile[];
}

/**
 * The numbered generations and quarantined files beside the journal, from one listing before
 * startup touches anything. A generation name that is not a regular file is handed to `refuse`,
 * which throws or moves it aside; nothing is followed. Names are sorted, so what a refusal names
 * first and what the status lists does not depend on the order the filesystem returns entries in.
 */
export async function listDiagnosticJournalGenerations(
  path: string,
  maxFiles: number,
  refuse: (
    refusal: DiagnosticJournalStartupRefusal,
  ) => Promise<DiagnosticJournalQuarantinedFile>,
): Promise<GenerationListing> {
  const parent = dirname(path);
  const prefix = `${basename(path)}.`;
  const expired: string[] = [];
  const unfinished: string[] = [];
  const quarantined: DiagnosticJournalQuarantinedFile[] = [];
  const quarantinedEarlier: DiagnosticJournalQuarantinedFile[] = [];
  const slots = new GenerationSlots(path, maxFiles);
  for (const name of (await readdir(parent)).sort()) {
    const file = resolve(parent, name);
    const origin = quarantinedOrigin(name, prefix);
    if (origin !== undefined) {
      quarantinedEarlier.push({ file: resolve(parent, origin), quarantinedAs: file });
      continue;
    }
    const abandoned = name.startsWith(`${prefix}compressing-`);
    const found = parseGeneration(name, prefix);
    if (found === undefined && !abandoned) continue;
    const info = await lstat(file);
    if (found === undefined) {
      if (info.isFile()) unfinished.push(file);
      continue;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      quarantined.push(await refuse({ file, reason: 'not-a-regular-file' }));
    } else if (found.index >= maxFiles) {
      expired.push(file);
    } else {
      slots.record(found.index, found.form, info.size);
    }
  }
  // Both forms of one generation: the process ended between placing the archive and removing the
  // original. The original is whole for certain, so the archive goes and is made again.
  for (const index of slots.both()) {
    unfinished.push(generation(path, index, 'archive'));
    slots.record(index, 'archive', undefined);
  }
  return { expired, unfinished, slots, quarantined, quarantinedEarlier };
}

/**
 * The files of the journal at `path` that exist now, oldest first and the active one last, ready
 * for `readDiagnosticJournal`. A generation is named once, by its archive when that is all there
 * is. A journal that rotates meanwhile can move a file after it was listed.
 */
export async function listDiagnosticJournalFiles(path: string): Promise<string[]> {
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new TypeError('Diagnostic journal path must be normalized and absolute');
  const journal = resolve(await realpath(dirname(path)), basename(path));
  const slots = new GenerationSlots(journal, Number.MAX_SAFE_INTEGER);
  let active = false;
  for (const name of await readdir(dirname(journal))) {
    if (name === basename(journal)) active = true;
    const found = parseGeneration(name, `${basename(journal)}.`);
    if (found) slots.record(found.index, found.form, 0);
  }
  return [...slots.paths(), ...(active ? [journal] : [])];
}
