/**
 * A closed generation kept as gzip: how one is written, and how it is read in the same finite
 * blocks as a plain file. Gzip rather than zstd, because `node:zlib` has it in every Node the
 * package supports.
 */
import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { openJournalFile } from './diagnostic-journal-open';

/** What the name of a compressed generation ends with: `<path>.<n>.gz`. */
export const ARCHIVE_SUFFIX = '.gz';
/** That name, also after the file was moved aside; an operator's own `audit.gz` is not one. */
const ARCHIVE_NAME = /\.\d+\.gz(?:\.quarantined-[^/]+)?$/;

const BLOCK_BYTES = 64 * 1024;

export function isArchive(file: string): boolean {
  return ARCHIVE_NAME.test(file);
}

/** The bytes of an archive end before its end: it was cut short or changed. */
export class DamagedArchiveError extends Error {
  constructor(file: string, options: ErrorOptions) {
    super(`Diagnostic journal archive is damaged: ${file}`, options);
    this.name = 'DamagedArchiveError';
  }
}

/** Consecutive bytes of a journal file; `last` when nothing follows them. */
export interface JournalBlock {
  readonly bytes: Buffer;
  readonly last: boolean;
}

/** The first `size` bytes of an open file. The buffer is reused: take from it before the next one. */
async function* storedBlocks(
  handle: FileHandle,
  size: number,
  file: string,
): AsyncGenerator<JournalBlock> {
  const chunk = Buffer.alloc(BLOCK_BYTES);
  for (let offset = 0; offset < size; ) {
    const length = Math.min(chunk.length, size - offset);
    const { bytesRead } = await handle.read(chunk, 0, length, offset);
    if (bytesRead === 0)
      throw new Error(`Diagnostic journal file was truncated during read: ${file}`);
    offset += bytesRead;
    yield { bytes: chunk.subarray(0, bytesRead), last: offset === size };
  }
}

/**
 * The unpacked bytes of an archive. A failed read of the file is thrown as it is; bytes that do
 * not unpack are a {@link DamagedArchiveError}, after every byte before the damage was given.
 */
async function* unpackedBlocks(
  handle: FileHandle,
  size: number,
  file: string,
): AsyncGenerator<JournalBlock> {
  let readFailure: { readonly error: unknown } | undefined;
  const stored = async function* () {
    try {
      // Copied: the stream keeps what it is given, and the block buffer is reused.
      for await (const { bytes } of storedBlocks(handle, size, file))
        yield Buffer.from(bytes);
    } catch (error) {
      readFailure = { error };
      throw error;
    }
  };
  const gunzip = createGunzip();
  const fed = pipeline(Readable.from(stored(), { objectMode: false }), gunzip);
  // Observed through the iteration below; an early return must not leave it unhandled.
  fed.catch(() => undefined);
  let waiting: Buffer | undefined;
  try {
    for await (const chunk of gunzip) {
      if (waiting) yield { bytes: waiting, last: false };
      waiting = Buffer.from(chunk);
    }
  } catch (error) {
    if (readFailure) throw readFailure.error;
    if (waiting) yield { bytes: waiting, last: false };
    throw new DamagedArchiveError(file, { cause: error });
  } finally {
    gunzip.destroy();
    await fed.catch(() => undefined);
  }
  if (waiting) yield { bytes: waiting, last: true };
}

/** Every byte of one journal file through its size now, unpacked when it is an archive. */
export async function* journalBlocks(file: string): AsyncGenerator<JournalBlock> {
  const { handle, size } = await openJournalFile(file);
  try {
    yield* isArchive(file)
      ? unpackedBlocks(handle, size, file)
      : storedBlocks(handle, size, file);
  } finally {
    await handle.close();
  }
}

/**
 * Compress the open file `source` into the new file `target` and force it to the disk. Answers the
 * size of the archive. An abort, like any failure, leaves `target` for the caller to remove.
 */
export async function writeArchive(
  source: { readonly handle: FileHandle; readonly size: number },
  target: string,
  mode: number,
  signal: AbortSignal,
): Promise<number> {
  const flags =
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
  const output = await open(target, flags, mode);
  try {
    const stored = async function* () {
      for await (const { bytes } of storedBlocks(source.handle, source.size, target))
        yield Buffer.from(bytes);
    };
    const written = new Writable({
      write(chunk: Buffer, _, done) {
        output.writeFile(chunk).then(() => done(), done);
      },
    });
    await pipeline(
      Readable.from(stored(), { objectMode: false }),
      createGzip(),
      written,
      {
        signal,
      },
    );
    await output.sync();
    return (await output.stat()).size;
  } finally {
    await output.close();
  }
}
