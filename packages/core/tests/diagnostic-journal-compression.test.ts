import { afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { z } from 'zod';
import { createDiagnosticJournal } from '../src/application/diagnostic-journal';
import type { DiagnosticJournalFailure } from '../src/application/diagnostic-journal-contract';
import {
  listDiagnosticJournalFiles,
  readDiagnosticJournal,
} from '../src/entrypoints/application/diagnostic-journal';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

const eventSchema = z.object({ n: z.number(), text: z.string() }).strict();
const limits = {
  maxEventBytes: 1024,
  maxPendingItems: 64,
  maxPendingBytes: 64 * 1024,
  maxFileBytes: 2048,
  maxFiles: 4,
};
const EPOCH = '00000000-0000-4000-8000-000000000001';
const line = (n: number, text = 'x'.repeat(200)) =>
  `${JSON.stringify({ schemaVersion: 1, epoch: EPOCH, sequence: n, event: { n, text } })}\n`;

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function journalPath(): Promise<string> {
  // The journal names files by their real path; the temporary directory of macOS is a link.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sk-journal-gzip-')));
  roots.push(root);
  return join(root, 'audit.jsonl');
}
const names = async (path: string) => (await readdir(join(path, '..'))).sort();
type Journal = Awaited<ReturnType<typeof createDiagnosticJournal<typeof eventSchema>>>;

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error('the condition did not come true in 10 s');
    await Bun.sleep(2);
  }
}
const packed = (journal: Journal) =>
  until(() => journal.getStatus().compression?.pendingFiles === 0);
async function write(journal: Journal, from: number, to: number): Promise<void> {
  for (let n = from; n <= to; n += 1) {
    expect(journal.submit({ n, text: 'x'.repeat(200) }).outcome).toBe('accepted');
    await journal.flush();
  }
}
async function read(paths: readonly string[]) {
  return Array.fromAsync(
    readDiagnosticJournal({ paths, eventSchema, maxLineBytes: 4096 }),
  );
}
async function events(paths: readonly string[]): Promise<number[]> {
  return (await read(paths)).map((row) => {
    if (row.type === 'anomaly') throw new Error(JSON.stringify(row.anomaly));
    return row.frame.event.n;
  });
}
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, at) => from + at);

test('closed generations are compressed, stay within maxFiles and read back frame for frame', async () => {
  const path = await journalPath();
  const plainPath = await journalPath();
  const journal = await createDiagnosticJournal({
    path,
    eventSchema,
    limits,
    compression: 'gzip',
  });
  const plain = await createDiagnosticJournal({ path: plainPath, eventSchema, limits });
  await write(journal, 1, 40);
  await write(plain, 1, 40);
  await packed(journal);
  const status = journal.getStatus();
  expect(status).toMatchObject({
    state: 'open',
    retainedFiles: 4,
    compression: { format: 'gzip', pendingFiles: 0, compressedFiles: 3, failures: 0 },
  });
  expect(plain.getStatus().compression).toBeUndefined();
  expect(await names(path)).toEqual([
    'audit.jsonl',
    'audit.jsonl.1.gz',
    'audit.jsonl.2.gz',
    'audit.jsonl.3.gz',
    'audit.jsonl.lock',
  ]);
  const files = await listDiagnosticJournalFiles(path);
  const plainFiles = await listDiagnosticJournalFiles(plainPath);
  expect(files.map((file) => file.split('/').at(-1))).toEqual([
    'audit.jsonl.3.gz',
    'audit.jsonl.2.gz',
    'audit.jsonl.1.gz',
    'audit.jsonl',
  ]);
  const found = await events(files);
  expect(found).toEqual(range(found[0] ?? 0, 40));
  expect(await events(plainFiles)).toEqual(found);
  // A place in an archive is the place in the generation it was made of.
  const places = (rows: Awaited<ReturnType<typeof read>>) =>
    rows.map((row) => row.type === 'frame' && [row.offset, row.line, row.bytes]);
  expect(places(await read(files))).toEqual(places(await read(plainFiles)));
  const sizes = await Promise.all(files.map(async (file) => (await stat(file)).size));
  expect(status.totalBytes).toBe(sizes.reduce((sum, size) => sum + size, 0));
  expect(status.totalBytes).toBeLessThan(plain.getStatus().totalBytes);
  expect((await stat(`${path}.1.gz`)).mode & 0o777).toBe(0o600);
  await journal.close();
  await plain.close();
});

test('a directory with plain generations opens under compression, and a compressed one without it', async () => {
  const path = await journalPath();
  await writeFile(`${path}.3`, line(1) + line(2));
  await writeFile(`${path}.2`, line(3));
  await writeFile(`${path}.1`, line(4));
  await writeFile(path, line(5));
  const journal = await createDiagnosticJournal({
    path,
    eventSchema,
    limits,
    compression: 'gzip',
  });
  await packed(journal);
  expect(journal.getStatus().recovery).toBeUndefined();
  expect(await events(await listDiagnosticJournalFiles(path))).toEqual(range(1, 5));
  await journal.close();

  const without = await createDiagnosticJournal({ path, eventSchema, limits });
  expect(without.getStatus()).toMatchObject({ retainedFiles: 4 });
  await write(without, 6, 16);
  expect(await names(path)).toEqual([
    'audit.jsonl',
    'audit.jsonl.1',
    'audit.jsonl.2.gz',
    'audit.jsonl.3.gz',
    'audit.jsonl.lock',
  ]);
  expect(await events(await listDiagnosticJournalFiles(path))).toEqual(range(3, 16));
  // The bound is lowered: retention removes archives like any generation.
  await without.close();
  const fewer = await createDiagnosticJournal({
    path,
    eventSchema,
    limits: { ...limits, maxFiles: 2 },
  });
  expect(await names(path)).toEqual(['audit.jsonl', 'audit.jsonl.1', 'audit.jsonl.lock']);
  await fewer.close();
});

test('a generation that leaves takes its own form with it, whatever comes after it', async () => {
  const path = await journalPath();
  await writeFile(`${path}.2.gz`, gzipSync(line(1)));
  await writeFile(`${path}.1`, line(2));
  await writeFile(path, line(3));
  const journal = await createDiagnosticJournal({
    path,
    eventSchema,
    limits: { ...limits, maxFiles: 3 },
  });
  await write(journal, 4, 10);
  expect(journal.getStatus()).toMatchObject({ rotations: 1, retainedFiles: 3 });
  expect(await names(path)).toEqual([
    'audit.jsonl',
    'audit.jsonl.1',
    'audit.jsonl.2',
    'audit.jsonl.lock',
  ]);
  expect(await events(await listDiagnosticJournalFiles(path))).toEqual(range(2, 10));
  await journal.close();
});

test('a process killed while it compresses loses no generation and repeats no frame', async () => {
  const path = await journalPath();
  const count = 60_000;
  const rows = range(1, count).map((n) => line(n, crypto.randomUUID().repeat(5)));
  await writeFile(`${path}.1`, rows.join(''));
  await writeFile(path, line(count + 1));
  const large = { ...limits, maxFileBytes: 64 * 1024 * 1024 };
  const module = new URL('../src/application/diagnostic-journal.ts', import.meta.url)
    .pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      '--eval',
      `import { z } from 'zod';
       const { createDiagnosticJournal } = await import(${JSON.stringify(module)});
       globalThis.journal = await createDiagnosticJournal({
         path: ${JSON.stringify(path)}, eventSchema: z.json(), compression: 'gzip',
         limits: ${JSON.stringify(large)},
       });
       setInterval(() => undefined, 1000);`,
    ],
    { cwd: join(import.meta.dir, '..'), stdout: 'ignore', stderr: 'inherit' },
  );
  trackProcess(child.pid);
  const unfinished = async () =>
    (await names(path)).filter((name) => name.includes('.compressing-'));
  await until(async () => (await unfinished()).length > 0);
  child.kill('SIGKILL');
  await child.exited;
  // The kill came in the middle: the archive has no name of its own yet.
  expect(await unfinished()).toHaveLength(1);
  expect(existsSync(`${path}.1.gz`)).toBe(false);

  const next = await createDiagnosticJournal({
    path,
    eventSchema,
    limits: large,
    lock: 'reclaim-stale',
    compression: 'gzip',
  });
  expect(next.getStatus().recovery).toBeUndefined();
  await packed(next);
  expect(await names(path)).toEqual([
    'audit.jsonl',
    'audit.jsonl.1.gz',
    'audit.jsonl.lock',
  ]);
  expect(await events(await listDiagnosticJournalFiles(path))).toEqual(
    range(1, count + 1),
  );
  await next.close();
}, 30_000);

test('both forms of one generation are one generation, with compression on or off', async () => {
  // What a kill between placing an archive and removing its original leaves.
  for (const compression of ['none', 'gzip'] as const) {
    const path = await journalPath();
    await writeFile(`${path}.1`, line(1) + line(2));
    await writeFile(`${path}.1.gz`, gzipSync(line(1) + line(2)));
    await writeFile(`${path}.compressing-${EPOCH}`, 'half an archive');
    await writeFile(path, line(3));
    expect(await events(await listDiagnosticJournalFiles(path))).toEqual([1, 2, 3]);
    const journal = await createDiagnosticJournal({
      path,
      eventSchema,
      limits,
      compression,
    });
    expect(journal.getStatus().retainedFiles).toBe(2);
    if (compression === 'gzip') await packed(journal);
    expect(await names(path)).toEqual([
      'audit.jsonl',
      compression === 'gzip' ? 'audit.jsonl.1.gz' : 'audit.jsonl.1',
      'audit.jsonl.lock',
    ]);
    expect(await events(await listDiagnosticJournalFiles(path))).toEqual([1, 2, 3]);
    await journal.close();
  }
});

test('a damaged archive is an anomaly with its file name and does not stop the start', async () => {
  const path = await journalPath();
  const body = range(1, 4000).map((n) => line(n, crypto.randomUUID()));
  await writeFile(`${path}.2.gz`, gzipSync(body.join('')));
  await truncate(`${path}.2.gz`, Math.floor((await stat(`${path}.2.gz`)).size / 2));
  await writeFile(`${path}.1.gz`, '');
  await writeFile(path, line(5000));
  for (const startupScan of ['tails', 'full'] as const) {
    const journal = await createDiagnosticJournal({
      path,
      eventSchema,
      limits,
      startupScan,
      compression: 'gzip',
      onStartupRefusal: 'fail',
    });
    expect(journal.getStatus()).toMatchObject({
      state: 'open',
      retainedFiles: 3,
      recovery: {
        filesChecked: 3,
        anomalies: 2,
        firstAnomaly: {
          file: `${path}.2.gz`,
          reason: 'damaged-archive',
          position: 'tail',
        },
        lastAnomaly: {
          file: `${path}.1.gz`,
          reason: 'damaged-archive',
          offset: 0,
          line: 1,
        },
      },
    });
    await journal.close();
  }
  // Every whole frame before the damage is still given, and the next file is read after it.
  const rows = await read(await listDiagnosticJournalFiles(path));
  const frames = rows.flatMap((row) => (row.type === 'frame' ? [row.frame.event.n] : []));
  expect(frames.length).toBeGreaterThan(1000);
  expect(frames).toEqual([...range(1, frames.length - 1), 5000]);
  const damaged = rows.flatMap((row) => (row.type === 'anomaly' ? [row.anomaly] : []));
  expect(damaged.map((one) => one.file)).toEqual([`${path}.2.gz`, `${path}.1.gz`]);
  expect(damaged[0]?.line).toBe(frames.length);
});

test('the tails scan finds in an archive what it finds in the plain file', async () => {
  const cases: Record<string, string> = {
    whole: line(1) + line(2),
    single: line(1),
    torn: line(1) + line(2).slice(0, 40),
    unterminated: line(1) + line(2).trimEnd(),
    zeros: `${line(1)}${'\0'.repeat(200_000)}`,
    long: `${line(1)}${'y'.repeat(300_000)}\n`,
    longThenWhole: `${'y'.repeat(300_000)}\n${line(2)}`,
    emptyLine: `${line(1)}\n`,
    onlyFeeds: '\n\n\n',
    manyBlocks: range(1, 900)
      .map((n) => line(n))
      .join(''),
    exactBlock: `${'z'.repeat(64 * 1024 - 1)}\n`,
    empty: '',
  };
  for (const [name, body] of Object.entries(cases)) {
    const found: unknown[] = [];
    for (const form of ['plain', 'archive']) {
      const path = await journalPath();
      const file = form === 'plain' ? `${path}.1` : `${path}.1.gz`;
      await writeFile(file, form === 'plain' ? body : gzipSync(body));
      const journal = await createDiagnosticJournal({ path, eventSchema, limits });
      const { firstAnomaly, ...recovery } = journal.getStatus().recovery ?? {};
      found.push({
        ...recovery,
        lastAnomaly: undefined,
        first: { ...firstAnomaly, file: '' },
      });
      await journal.close();
    }
    expect({ name, found: found[1] }).toEqual({ name, found: found[0] });
  }
});

test('writes, rotations and close do not wait for compression', async () => {
  const path = await journalPath();
  // Seconds of packing, against writes that take milliseconds.
  const body = range(1, 250_000).map((n) => line(n, crypto.randomUUID().repeat(5)));
  await writeFile(`${path}.1`, body.join(''));
  const journal = await createDiagnosticJournal({
    path,
    eventSchema,
    limits,
    compression: 'gzip',
  });
  expect(journal.getStatus().compression?.pendingFiles).toBe(1);
  await write(journal, 1, 16);
  const during = journal.getStatus();
  // Two rotations went through while the first generation was still being packed.
  expect(during).toMatchObject({
    rotations: 2,
    written: 16,
    refused: 0,
    pendingItems: 0,
    compression: { compressedFiles: 0, pendingFiles: 3 },
  });
  const started = performance.now();
  await journal.close();
  expect(performance.now() - started).toBeLessThan(1000);
  // Stopped, not finished: the original is whole under its new number.
  expect(await names(path)).toEqual([
    'audit.jsonl',
    'audit.jsonl.1',
    'audit.jsonl.2',
    'audit.jsonl.3',
  ]);
  expect((await stat(`${path}.3`)).size).toBe(Buffer.byteLength(body.join('')));
}, 30_000);

test('a generation retention removed while it was packed does not come back', async () => {
  const path = await journalPath();
  const body = range(1, 60_000).map((n) => line(n, crypto.randomUUID().repeat(5)));
  await writeFile(`${path}.1`, body.join(''));
  const journal = await createDiagnosticJournal({
    path,
    eventSchema,
    limits: { ...limits, maxFiles: 2 },
    compression: 'gzip',
  });
  await write(journal, 1, 8);
  expect(journal.getStatus()).toMatchObject({ rotations: 1, retainedFiles: 2 });
  await packed(journal);
  expect(await names(path)).toEqual([
    'audit.jsonl',
    'audit.jsonl.1.gz',
    'audit.jsonl.lock',
  ]);
  expect(await events(await listDiagnosticJournalFiles(path))).toEqual(range(1, 8));
  expect(journal.getStatus().compression).toMatchObject({
    failures: 0,
    compressedFiles: 1,
  });
  await journal.close();
}, 30_000);

test('a failed compression is reported, keeps the generation and is tried again', async () => {
  const path = await journalPath();
  const count = 60_000;
  const body = range(1, count).map((n) => line(n, crypto.randomUUID().repeat(5)));
  await writeFile(`${path}.1`, body.join(''));
  const failures: DiagnosticJournalFailure[] = [];
  const journal = await createDiagnosticJournal({
    path,
    eventSchema,
    limits,
    compression: 'gzip',
    onFailure: (failure) => void failures.push(failure),
  });
  // While it is packed, the name its archive will take is taken by something else.
  await mkdir(join(`${path}.1.gz`, 'entry'), { recursive: true });
  await until(() => failures.length > 0);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatchObject({ phase: 'compression', error: expect.any(Error) });
  const failed = journal.getStatus();
  expect(failed).toMatchObject({
    state: 'open',
    retainedFiles: 2,
    compression: { pendingFiles: 1, compressedFiles: 0, failures: 1 },
  });
  expect(failed.compression?.lastFailureCode).toMatch(/^E[A-Z]+$/);
  expect(failed.lastFailure).toBeUndefined();
  expect(await names(path)).toEqual([
    'audit.jsonl',
    'audit.jsonl.1',
    'audit.jsonl.1.gz',
    'audit.jsonl.lock',
  ]);
  expect((await stat(`${path}.1`)).size).toBe(Buffer.byteLength(body.join('')));

  await rm(`${path}.1.gz`, { recursive: true });
  await write(journal, count + 1, count + 8);
  await packed(journal);
  expect(journal.getStatus().compression).toMatchObject({
    compressedFiles: 2,
    failures: 1,
  });
  expect(await events(await listDiagnosticJournalFiles(path))).toEqual(
    range(1, count + 8),
  );
  await journal.close();
}, 30_000);

test('compression needs a closed generation to compress', async () => {
  const path = await journalPath();
  await expect(
    createDiagnosticJournal({
      path,
      eventSchema,
      limits: { ...limits, maxFiles: 1 },
      compression: 'gzip',
    }),
  ).rejects.toThrow('maxFiles of at least 2');
  expect(await names(path)).toEqual([]);
});
