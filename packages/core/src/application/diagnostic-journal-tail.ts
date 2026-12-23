import { z } from 'zod';
import { closeAfter } from '../internal/close-after';
import {
  DamagedArchiveError,
  isArchive,
  journalBlocks,
} from './diagnostic-journal-archive';
import { openJournalFile } from './diagnostic-journal-open';
import {
  createDiagnosticJournalReadResultSchema,
  type DiagnosticJournalReadResult,
} from './diagnostic-journal-read-contract';
import {
  damagedArchive,
  decodeLine,
  type LineLocation,
} from './diagnostic-journal-reader';

const SCAN_CHUNK_BYTES = 1024 * 1024;
const jsonSchema = z.json();
const resultSchema = createDiagnosticJournalReadResultSchema(jsonSchema);

/** An archive has no end to seek to: it is unpacked, and only its final line is kept. */
async function* readArchiveTail(
  file: string,
  maxLineBytes: number,
): AsyncGenerator<DiagnosticJournalReadResult<typeof jsonSchema>> {
  let read = 0;
  let start = 0;
  let lineFeeds = 0;
  let terminated = false;
  /** The final line so far, kept while it may still be decoded. */
  let parts: Buffer[] = [];
  const location = (): LineLocation => ({
    file,
    offset: start,
    line: terminated ? lineFeeds : lineFeeds + 1,
    bytes: read - start,
    terminated,
    position: 'tail',
  });
  try {
    for await (const { bytes } of journalBlocks(file)) {
      // The last line feed that has a byte after it starts the final line known so far.
      const ends = bytes[bytes.length - 1] === 10;
      const before = ends
        ? bytes.lastIndexOf(10, bytes.length - 2)
        : bytes.lastIndexOf(10);
      const inside = bytes.length > 1 && before !== -1;
      if (terminated || inside) parts = [];
      if (inside) start = read + before + 1;
      else if (terminated) start = read;
      for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1))
        lineFeeds += 1;
      read += bytes.length;
      terminated = ends;
      const kept = inside ? bytes.subarray(before + 1) : bytes;
      if (read - start <= maxLineBytes + 1) parts.push(Buffer.from(kept));
      else parts = [];
    }
  } catch (error) {
    if (!(error instanceof DamagedArchiveError)) throw error;
    yield damagedArchive<typeof jsonSchema>(resultSchema, {
      ...location(),
      ...(terminated && { offset: read, line: lineFeeds + 1, bytes: 0 }),
    });
    return;
  }
  if (read === 0) return;
  const last = location();
  const length = last.bytes - (terminated ? 1 : 0);
  const body =
    length > maxLineBytes ? undefined : Buffer.concat(parts).subarray(0, length);
  yield* decodeLine<typeof jsonSchema>(resultSchema, last, body);
}

/**
 * The result of reading only the final line of each file, as the full reader
 * would have reported it. Nothing before that line is parsed or validated: a
 * file is read once in large blocks to count its line feeds, which is what puts
 * the line number and byte offset on a finding.
 */
export async function* readDiagnosticJournalTails(
  paths: readonly string[],
  maxLineBytes: number,
): AsyncGenerator<DiagnosticJournalReadResult<typeof jsonSchema>> {
  for (const file of paths) {
    if (isArchive(file)) {
      yield* readArchiveTail(file, maxLineBytes);
      continue;
    }
    const { handle, size } = await openJournalFile(file);
    const last = await closeAfter(handle, async () => {
      if (size === 0) return undefined;
      const chunk = Buffer.alloc(SCAN_CHUNK_BYTES);
      let lineFeeds = 0;
      let lastFeed = -1;
      let previousFeed = -1;
      for (let offset = 0; offset < size; ) {
        const { bytesRead } = await handle.read(
          chunk,
          0,
          Math.min(chunk.length, size - offset),
          offset,
        );
        if (bytesRead === 0)
          throw new Error(`Diagnostic journal file was truncated during read: ${file}`);
        const block = chunk.subarray(0, bytesRead);
        for (let at = block.indexOf(10); at !== -1; at = block.indexOf(10, at + 1)) {
          lineFeeds += 1;
          previousFeed = lastFeed;
          lastFeed = offset + at;
        }
        offset += bytesRead;
      }
      const terminated = lastFeed === size - 1;
      const start = (terminated ? previousFeed : lastFeed) + 1;
      const length = (terminated ? size - 1 : size) - start;
      const location: LineLocation = {
        file,
        offset: start,
        line: terminated ? lineFeeds : lineFeeds + 1,
        bytes: length + (terminated ? 1 : 0),
        terminated,
        position: 'tail',
      };
      if (length > maxLineBytes) return { location, body: undefined };
      const body = Buffer.alloc(length);
      for (let filled = 0; filled < length; ) {
        const { bytesRead } = await handle.read(
          body,
          filled,
          length - filled,
          start + filled,
        );
        if (bytesRead === 0)
          throw new Error(`Diagnostic journal file was truncated during read: ${file}`);
        filled += bytesRead;
      }
      return { location, body };
    });
    if (last)
      yield* decodeLine<typeof jsonSchema>(resultSchema, last.location, last.body);
  }
}
