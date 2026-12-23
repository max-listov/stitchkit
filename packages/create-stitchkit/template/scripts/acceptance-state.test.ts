import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { acceptanceEnvironment } from './acceptance-environment';
import { createAcceptanceState } from './acceptance-state';
import { assertArtifactMatchesSource, writeBuildStamp } from './build-stamp';

const root = mkdtempSync(join(tmpdir(), 'acceptance-state-test-'));
afterEach(() => rmSync(root, { recursive: true, force: true }));

function boardPath(stateDirectory: string, base: Record<string, string> = {}): string {
  const path = acceptanceEnvironment(base, {
    apiPort: 1,
    webPort: 2,
    databaseUrl: 'postgres://a',
    stateDirectory,
  }).BOARD_STORE_PATH;
  if (path === undefined)
    throw new Error('The acceptance environment names no board store');
  return path;
}

/** Write one row the way a role does, and leave the WAL files behind as a killed role would. */
function writeNote(path: string, body: string): Database {
  const database = new Database(path, { create: true });
  database.run('PRAGMA journal_mode = WAL');
  database.run('CREATE TABLE IF NOT EXISTS notes (body TEXT)');
  database.run('INSERT INTO notes VALUES (?)', [body]);
  return database;
}

describe('the state of a local acceptance run', () => {
  test('a run writes neither to the store `.env` names nor into the source, and the artifact stays current', async () => {
    const checkout = join(root, 'checkout');
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, 'source.ts'), 'export const a = 1;\n');
    const sentinel = join(root, 'deployment.sqlite');
    writeNote(sentinel, 'kept').close();
    const before = readFileSync(sentinel);
    writeBuildStamp(checkout, []);

    const state = createAcceptanceState(async () => undefined);
    const path = boardPath(state.directory, { BOARD_STORE_PATH: sentinel });
    expect(dirname(path)).toBe(state.directory);
    writeNote(path, 'acceptance').close();
    await state.release();

    expect(readFileSync(sentinel)).toEqual(before);
    assertArtifactMatchesSource(checkout, []);

    // Negative controls: the gate still refuses an edit, and a store inside the source.
    mkdirSync(join(checkout, '.data'));
    writeNote(join(checkout, '.data/board.sqlite'), 'inside').close();
    expect(() => assertArtifactMatchesSource(checkout, [])).toThrow('not this source');
    rmSync(join(checkout, '.data'), { recursive: true });
    assertArtifactMatchesSource(checkout, []);
    writeFileSync(join(checkout, 'source.ts'), 'export const a = 2;\n');
    expect(() => assertArtifactMatchesSource(checkout, [])).toThrow('not this source');
  });

  test('two runs at once do not see each other, and each removes only its own', async () => {
    const first = createAcceptanceState(async () => undefined);
    const second = createAcceptanceState(async () => undefined);
    const one = writeNote(boardPath(first.directory), 'one');
    const two = writeNote(boardPath(second.directory), 'two');
    expect(one.query('SELECT body FROM notes').all()).toEqual([{ body: 'one' }]);
    expect(two.query('SELECT body FROM notes').all()).toEqual([{ body: 'two' }]);
    one.close();
    await first.release();
    expect(existsSync(first.directory)).toBe(false);
    expect(two.query('SELECT body FROM notes').all()).toEqual([{ body: 'two' }]);
    two.close();
    await second.release();
    expect(existsSync(second.directory)).toBe(false);
  });

  test('the writers stop before the directory goes, and a failure to stop them still removes it', async () => {
    let presentWhileStopping = false;
    const state = createAcceptanceState(async () => {
      presentWhileStopping = existsSync(state.directory);
      throw new Error('a role would not stop');
    });
    const open = writeNote(boardPath(state.directory), 'open');
    expect(existsSync(`${boardPath(state.directory)}-wal`)).toBe(true);
    await expect(state.release()).rejects.toThrow('a role would not stop');
    expect(presentWhileStopping).toBe(true);
    expect(existsSync(state.directory)).toBe(false);
    open.close();
  });

  test('a second release waits for the first instead of removing the directory under it', async () => {
    const stopping = Promise.withResolvers<void>();
    const state = createAcceptanceState(() => stopping.promise);
    const first = state.release();
    const second = state.release();
    await Bun.sleep(1);
    expect(existsSync(state.directory)).toBe(true);
    stopping.resolve();
    await Promise.all([first, second]);
    expect(existsSync(state.directory)).toBe(false);
  });

  test.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    '%s stops the writers, removes the directory and exits %i',
    async (signal, code) => {
      const module = resolve(import.meta.dir, 'acceptance-state.ts');
      const child = Bun.spawn(
        [
          process.execPath,
          '-e',
          `import { createAcceptanceState } from ${JSON.stringify(module)};
         const state = createAcceptanceState(async () => { console.log('stopped'); });
         console.log(state.directory);
         setInterval(() => undefined, 1000);`,
        ],
        { stdout: 'pipe', stderr: 'inherit' },
      );
      try {
        const reader = child.stdout.getReader();
        const decoder = new TextDecoder();
        let output = '';
        while (!output.includes('\n')) {
          const { value, done } = await reader.read();
          if (done) break;
          output += decoder.decode(value);
        }
        const directory = output.trim();
        expect(existsSync(directory)).toBe(true);
        child.kill(signal);
        expect(await child.exited).toBe(code);
        expect(existsSync(directory)).toBe(false);
        expect(decoder.decode((await reader.read()).value)).toContain('stopped');
      } finally {
        child.kill('SIGKILL');
        await child.exited;
      }
    },
  );
});
