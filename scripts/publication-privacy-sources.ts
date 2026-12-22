import { lstat, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';

export type PublicationScope = 'working-tree' | 'tracked' | 'packed';

/**
 * Where the scanned text comes from.
 *
 * `index` is what the next commit carries. `{ commit }` reads the exact tree of
 * a commit or annotated tag being pushed (covering scratch-built candidate
 * commits whose files never touch `.git/index`). `worktree` is what the next
 * `git add --all` would carry — the same set `worktreeTreeHash` keys the verify
 * memo on.
 */
export type PublicationSource = 'index' | 'worktree' | { readonly commit: string };

const TEXT_FILE =
  /(?:\.(?:append|c|cjs|css|cts|example|grit|h|html|js|json|jsonc|jsonl|md|mjs|mts|ndjson|prisma|sh|sql|svg|swift|toml|ts|tsx|txt|ya?ml)|(?:^|\/)[._]gitignore|(?:^|\/)\.githooks\/[a-z-]+)$/i;

const COMMIT_SHA = /^[0-9a-f]{40}$/i;

export function isPublicationTextPath(file: string): boolean {
  return TEXT_FILE.test(file) || /(?:^|\/)LICENSE(?:\.[a-z0-9]+)?$/i.test(file);
}

/** The scope a finding from `source` is reported in. */
export function publicationScopeOf(source: PublicationSource = 'index'): PublicationScope {
  return source === 'worktree' ? 'working-tree' : 'tracked';
}

function assertCommitSha(commit: string): string {
  if (!COMMIT_SHA.test(commit)) {
    throw new Error(`Publication commit must be a 40-character hex SHA, got: ${commit}`);
  }
  return commit;
}

/**
 * The files git actually carries, which is the only set that cannot be taken
 * back.
 */
export async function trackedPublicationFiles(
  root: string,
  paths: readonly string[],
  source: PublicationSource = 'index',
): Promise<string[]> {
  if (typeof source === 'object') return commitPublicationFiles(root, source.commit, paths);
  const listed = await gitListedFiles(root, paths, source);
  if (source === 'index') return listed;
  return (await worktreeEntries(root, listed)).map((entry) => entry.file);
}

async function commitPublicationFiles(
  root: string,
  commit: string,
  paths: readonly string[],
): Promise<string[]> {
  const sha = assertCommitSha(commit);
  const child = Bun.spawn(
    ['git', '-C', root, 'ls-tree', '-r', '-z', '--name-only', `${sha}^{tree}`, '--', ...paths],
    { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(`Commit publication surface unreadable (${sha}): ${stderr}`);
  }
  return stdout.split('\0').filter((entry) => entry.length > 0);
}

async function gitListedFiles(
  root: string,
  paths: readonly string[],
  source: 'index' | 'worktree',
): Promise<string[]> {
  // The working tree is what the next `git add --all` would carry: the index,
  // plus files nobody staged yet, minus what `.gitignore` keeps out.
  const listing =
    source === 'index' ? [] : ['--cached', '--others', '--exclude-standard', '--deduplicate'];
  const child = Bun.spawn(['git', '-C', root, 'ls-files', '-z', ...listing, '--', ...paths], {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`Tracked publication surface unreadable: ${stderr}`);
  return stdout.split('\0').filter((entry) => entry.length > 0);
}

async function worktreeEntries(
  root: string,
  listed: readonly string[],
): Promise<{ file: string; kind: 'file' | 'symlink' | 'directory' }[]> {
  const entries = await Promise.all(
    listed.map(async (file) => {
      const stats = await lstat(path.join(root, file)).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
          throw error;
        },
      );
      if (stats?.isSymbolicLink()) return { file, kind: 'symlink' as const };
      if (stats?.isFile()) return { file, kind: 'file' as const };
      if (stats?.isDirectory()) return { file, kind: 'directory' as const };
      return undefined;
    }),
  );
  return entries.filter((entry) => entry !== undefined);
}

/** What git actually carries for one path, read from the index rather than the working tree. */
export async function trackedPublicationText(root: string, file: string): Promise<string> {
  const child = Bun.spawn(['git', '-C', root, 'show', `:${file}`], {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`Tracked content unreadable for ${file}: ${stderr}`);
  return stdout;
}

/**
 * Every tracked text blob, read in one `git cat-file --batch` pass.
 */
export async function trackedPublicationBlobs(
  root: string,
  source: PublicationSource = 'index',
): Promise<{ file: string; contents: string }[]> {
  if (source === 'worktree') return worktreePublicationBlobs(root);
  const wanted =
    typeof source === 'object'
      ? await commitBlobEntries(root, source.commit)
      : await indexBlobEntries(root);
  if (wanted.length === 0) return [];
  return readBlobBatch(root, wanted);
}

async function indexBlobEntries(root: string): Promise<{ sha: string; file: string }[]> {
  const listing = Bun.spawn(['git', '-C', root, 'ls-files', '-s', '-z'], {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  });
  const [listExit, listOut, listErr] = await Promise.all([
    listing.exited,
    new Response(listing.stdout).text(),
    new Response(listing.stderr).text(),
  ]);
  if (listExit !== 0) throw new Error(`Tracked index unreadable: ${listErr}`);

  const wanted: { sha: string; file: string }[] = [];
  for (const entry of listOut.split('\0')) {
    // `<mode> <sha> <stage>\t<path>`; mode 160000 is a submodule, which carries
    // no text of ours, and a stage above 0 is an unresolved merge conflict.
    const match = /^(\d+) ([0-9a-f]+) 0\t(.*)$/.exec(entry);
    if (match?.[1] === '160000') continue;
    if (match?.[2] === undefined || match[3] === undefined) continue;
    if (isPublicationTextPath(match[3])) wanted.push({ sha: match[2], file: match[3] });
  }
  return wanted;
}

async function commitBlobEntries(
  root: string,
  commit: string,
): Promise<{ sha: string; file: string }[]> {
  const sha = assertCommitSha(commit);
  const listing = Bun.spawn(['git', '-C', root, 'ls-tree', '-r', '-z', `${sha}^{tree}`], {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  });
  const [listExit, listOut, listErr] = await Promise.all([
    listing.exited,
    new Response(listing.stdout).text(),
    new Response(listing.stderr).text(),
  ]);
  if (listExit !== 0) throw new Error(`Commit tree unreadable (${sha}): ${listErr}`);

  const wanted: { sha: string; file: string }[] = [];
  for (const entry of listOut.split('\0')) {
    // `<mode> <type> <sha>\t<path>`; skip submodules (`160000` / `commit`).
    const match = /^(\d+) (blob) ([0-9a-f]+)\t(.*)$/.exec(entry);
    if (match?.[1] === '160000') continue;
    if (match?.[3] === undefined || match[4] === undefined) continue;
    if (isPublicationTextPath(match[4])) wanted.push({ sha: match[3], file: match[4] });
  }
  return wanted;
}

async function readBlobBatch(
  root: string,
  wanted: readonly { sha: string; file: string }[],
): Promise<{ file: string; contents: string }[]> {
  const batch = Bun.spawn(['git', '-C', root, 'cat-file', '--batch'], {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'pipe',
  });
  // Drain stdout and stderr concurrently with stdin writes so large blob lists never deadlock the pipe.
  const stdoutPromise = new Response(batch.stdout).arrayBuffer();
  const stderrPromise = new Response(batch.stderr).text();
  batch.stdin.write(`${wanted.map((entry) => entry.sha).join('\n')}\n`);
  await batch.stdin.end();
  const [batchExit, buffer] = await Promise.all([batch.exited, stdoutPromise, stderrPromise]);
  const raw = new Uint8Array(buffer);
  if (batchExit !== 0) throw new Error('Tracked blobs unreadable');

  const decoder = new TextDecoder();
  const blobs: { file: string; contents: string }[] = [];
  let offset = 0;
  for (const entry of wanted) {
    // Each record is `<sha> blob <size>\n<size bytes>\n`; the size is bytes, so
    // the payload is sliced before decoding rather than after.
    const newline = raw.indexOf(0x0a, offset);
    if (newline === -1) throw new Error(`Truncated cat-file output at ${entry.file}`);
    const header = decoder.decode(raw.subarray(offset, newline));
    const size = Number(header.split(' ')[2]);
    if (!Number.isSafeInteger(size)) throw new Error(`Unreadable blob header: ${header}`);
    const start = newline + 1;
    blobs.push({
      file: entry.file,
      contents: decoder.decode(raw.subarray(start, start + size)),
    });
    offset = start + size + 1;
  }
  return blobs;
}

async function worktreePublicationBlobs(
  root: string,
): Promise<{ file: string; contents: string }[]> {
  const entries = await worktreeEntries(root, await gitListedFiles(root, [], 'worktree'));
  return Promise.all(
    entries
      .filter((entry) => entry.kind !== 'directory' && isPublicationTextPath(entry.file))
      .map(async (entry) => {
        const absolute = path.join(root, entry.file);
        return {
          file: entry.file,
          contents:
            entry.kind === 'symlink'
              ? await readlink(absolute)
              : await readFile(absolute, 'utf8'),
        };
      }),
  );
}
