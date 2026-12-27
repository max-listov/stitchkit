/** Directories and files of one account: made so, brought back to it, and refused otherwise. */
import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensurePrivateDirectorySync,
  isOwnerOnly,
  readRegularFileSync,
} from '../src/entrypoints/files';

const modeOf = (path: string) => statSync(path).mode & 0o777;

function inRoot(work: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'stitchkit-owner-only-'));
  try {
    chmodSync(root, 0o755);
    work(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('a private directory', () => {
  test('is made with the levels above it, under any umask', () =>
    inRoot((root) => {
      const before = process.umask(0o277);
      try {
        ensurePrivateDirectorySync(join(root, 'state', 'run', 'sockets'));
      } finally {
        process.umask(before);
      }
      for (const level of ['state', 'state/run', 'state/run/sockets'])
        expect(modeOf(join(root, level))).toBe(0o700);
      // What stood there before is not ours to change.
      expect(modeOf(root)).toBe(0o755);
    }));

  test('is closed when others could read it', () =>
    inRoot((root) => {
      const path = join(root, 'run');
      mkdirSync(path);
      chmodSync(path, 0o755);
      ensurePrivateDirectorySync(path);
      expect(modeOf(path)).toBe(0o700);
      ensurePrivateDirectorySync(path);
    }));

  test('is refused when what lies in it may not be ours', () =>
    inRoot((root) => {
      const [open, link, file] = [
        join(root, 'open'),
        join(root, 'link'),
        join(root, 'f'),
      ];
      mkdirSync(open);
      chmodSync(open, 0o777);
      expect(() => ensurePrivateDirectorySync(open)).toThrow('can write to');
      expect(modeOf(open)).toBe(0o777);
      symlinkSync(open, link);
      expect(() => ensurePrivateDirectorySync(link)).toThrow('is not a directory');
      writeFileSync(file, '');
      expect(() => ensurePrivateDirectorySync(file)).toThrow('is not a directory');
    }));
});

test('a file with a secret is read only while no other account can open it', () =>
  inRoot((root) => {
    const key = join(root, 'key');
    writeFileSync(key, 'secret', { mode: 0o600 });
    const read = () => readRegularFileSync(key, { accept: isOwnerOnly });
    expect(new TextDecoder().decode(read())).toBe('secret');
    chmodSync(key, 0o640);
    expect(read).toThrow('rejected by metadata check');
    expect(isOwnerOnly({ mode: 0o600, uid: (process.getuid?.() ?? 0) + 1 })).toBe(false);
  }));
