/** The files of a program move into its folders once, whole or not at all. → ADR 0393 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveProgramFolders, programFolders } from '../src/entrypoints/program';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function place() {
  const root = mkdtempSync(join(tmpdir(), 'stitchkit-move-'));
  roots.push(root);
  const old = join(root, 'Library/Notes');
  mkdirSync(join(old, 'deep'), { recursive: true });
  writeFileSync(join(old, 'a.json'), '{"a":1}');
  writeFileSync(join(old, 'deep/key'), 'secret', { mode: 0o600 });
  symlinkSync('a.json', join(old, 'link'));
  const folders = programFolders({ name: 'notes', kind: 'user', root });
  return { root, old, folders, moves: [{ from: old, to: folders.data }] };
}

describe('moveProgramFolders', () => {
  test('everything is in the new place, and the old files are kept with a date', async () => {
    const { old, folders, moves } = place();
    const old2020 = new Date('2020-01-01T00:00:00Z');
    utimesSync(join(old, 'a.json'), old2020, old2020);
    const { moved, removed } = await moveProgramFolders({ folders, moves, keepDays: 3 });
    expect(removed).toEqual([]);
    expect(existsSync(old)).toBe(false);
    expect(readFileSync(join(folders.data, 'a.json'), 'utf8')).toBe('{"a":1}');
    expect(statSync(join(folders.data, 'a.json')).mtime).toEqual(old2020);
    expect(statSync(join(folders.data, 'deep/key')).mode & 0o777).toBe(0o600);
    expect(readlinkSync(join(folders.data, 'link'))).toBe('a.json');
    const [kept] = moved;
    expect(readdirSync(kept?.kept ?? '').sort()).toEqual(['a.json', 'deep', 'link']);
    const days = (Date.parse(kept?.removeAfter ?? '') - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(3);
    // Once: a second call has nothing to do.
    expect(await moveProgramFolders({ folders, moves })).toEqual({
      moved: [],
      removed: [],
    });
  });

  test('kept files are deleted when their time is over, files without a record are not', async () => {
    const { folders, moves } = place();
    const [first] = (await moveProgramFolders({ folders, moves, keepDays: 0 })).moved;
    const unknown = join(folders.state, 'moved/by-hand');
    mkdirSync(unknown);
    writeFileSync(join(unknown, 'moved.json'), 'not json');
    await Bun.sleep(5);
    const { removed } = await moveProgramFolders({ folders, moves });
    expect(removed).toHaveLength(1);
    expect(existsSync(first?.kept ?? '')).toBe(false);
    expect(existsSync(unknown)).toBe(true);
  });

  test('a file that differs in both places stops the move before anything is touched', async () => {
    const { old, folders, moves } = place();
    mkdirSync(join(folders.data, 'deep'), { recursive: true });
    writeFileSync(join(folders.data, 'deep/key'), 'another');
    await expect(moveProgramFolders({ folders, moves })).rejects.toThrow(
      'both exist and differ',
    );
    expect(readdirSync(folders.data)).toEqual(['deep']);
    expect(readdirSync(old).sort()).toEqual(['a.json', 'deep', 'link']);
  });

  test('a move that was interrupted is finished by the next call', async () => {
    const { old, folders, moves } = place();
    mkdirSync(folders.data, { recursive: true });
    writeFileSync(join(folders.data, 'a.json'), '{"a":1}', {
      mode: statSync(join(old, 'a.json')).mode & 0o777,
    });
    writeFileSync(join(folders.data, 'own'), 'of the new version');
    expect((await moveProgramFolders({ folders, moves })).moved).toHaveLength(1);
    expect(readdirSync(folders.data).sort()).toEqual(['a.json', 'deep', 'link', 'own']);
    expect(existsSync(old)).toBe(false);
  });

  test('a failure takes the copies back and leaves the old place as it was', async () => {
    const { root, old, folders } = place();
    const second = join(root, 'second');
    writeFileSync(second, 'text');
    // The new place of the second one has a file where a folder has to be.
    mkdirSync(folders.cache, { recursive: true });
    writeFileSync(join(folders.cache, 'file'), '');
    const moves = [
      { from: old, to: folders.data },
      { from: second, to: join(folders.cache, 'file/inside') },
    ];
    await expect(moveProgramFolders({ folders, moves })).rejects.toThrow(
      'nothing was moved',
    );
    expect(readdirSync(folders.data)).toEqual([]);
    expect(readdirSync(old).sort()).toEqual(['a.json', 'deep', 'link']);
    expect(readFileSync(second, 'utf8')).toBe('text');
  });

  test('a file that is written to meanwhile stops the move', async () => {
    const { old, folders, moves } = place();
    const busy = join(old, 'log');
    writeFileSync(busy, 'x'.repeat(8_000_000));
    let on = true;
    const writer = (async () => {
      for (let line = 0; on; line++) {
        writeFileSync(busy, `${line}${'x'.repeat(8_000_000)}`);
        await Bun.sleep(1);
      }
    })();
    await expect(moveProgramFolders({ folders, moves })).rejects.toThrow(
      'stop the program',
    );
    on = false;
    await writer;
    expect(existsSync(join(old, 'a.json'))).toBe(true);
    expect(readdirSync(folders.data)).toEqual([]);
  });

  test('a socket is not a file: its service makes it again', async () => {
    const { old, folders, moves } = place();
    const server = createServer().listen(join(old, 's'));
    await new Promise((resolve) => server.once('listening', resolve));
    await moveProgramFolders({ folders, moves });
    expect(readdirSync(folders.data).sort()).toEqual(['a.json', 'deep', 'link']);
    await new Promise((resolve) => server.close(resolve));
  });

  test('a place outside the folders of the program is refused', async () => {
    const { root, old, folders } = place();
    for (const [from, to] of [
      [old, join(root, 'elsewhere')],
      [old, 'relative'],
      [root, folders.data],
    ] as const)
      await expect(
        moveProgramFolders({ folders, moves: [{ from, to }] }),
      ).rejects.toThrow('[stitchkit]');
    expect(existsSync(old)).toBe(true);
    chmodSync(old, 0o700);
  });
});
