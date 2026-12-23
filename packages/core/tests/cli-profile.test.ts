/**
 * Named credential profiles.
 *
 * The rule under test is one sentence and it is the whole primitive: a profile
 * named explicitly and not found is a refusal. The convenient alternative — "the
 * name is unknown but exactly one profile exists, use it" — is correct only
 * while a single profile exists, and is a wrong-environment command the day a
 * second appears, with nothing in the output to say so.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  type CliProfileDefaultPolicy,
  CliProfileError,
  createCliProfileStore,
} from '../src/tools/cli/profile';

const SCHEMA = z.object({ url: z.url(), token: z.string().min(1) });
const directories: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'stitchkit-profiles-'));
  directories.push(directory);
  return directory;
}

function storeIn(
  announce?: (line: string) => void,
  options?: { directory?: string; defaultPolicy?: CliProfileDefaultPolicy },
) {
  const directory = options?.directory ?? makeTempDir();
  return createCliProfileStore({
    directory,
    schema: SCHEMA,
    createHint: (name, path) => `write ${path} with {"url","token"} for "${name}"`,
    ...(announce && { announce }),
    ...(options?.defaultPolicy !== undefined && { defaultPolicy: options.defaultPolicy }),
  });
}

function captureProfileError(fn: () => unknown): CliProfileError {
  try {
    fn();
  } catch (error) {
    if (error instanceof CliProfileError) return error;
    throw new Error(`Expected CliProfileError, got ${String(error)}`);
  }
  throw new Error('Expected CliProfileError');
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const DEV = { url: 'https://dev.example.com', token: 'dev-key' };
const PROD = { url: 'https://prod.example.com', token: 'prod-key' };
const STAGING = { url: 'https://staging.example.com', token: 'staging-key' };

describe('a named profile is never substituted', () => {
  test('naming a profile that does not exist fails, and the message names the path', () => {
    const store = storeIn();
    store.write('dev', DEV);
    let thrown: unknown;
    try {
      store.resolve('prod');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CliProfileError);
    expect(String(thrown)).toContain(store.pathFor('prod'));
    // The dangerous answer, spelled out: the only configured profile is never
    // the answer to a name that was asked for and missed.
    expect(String(thrown)).not.toContain('dev-key');
  });

  test('not naming one, with a single profile present, succeeds and says which was taken', () => {
    const announced: string[] = [];
    const store = storeIn((line) => announced.push(line));
    store.write('dev', DEV);
    const resolved = store.resolve(undefined);
    expect(resolved.name).toBe('dev');
    expect(resolved.substituted).toBe(true);
    expect(resolved.value).toEqual(DEV);
    expect(announced).toHaveLength(1);
    expect(announced[0]).toContain('dev');
  });

  test('with two profiles present, an unknown name never resolves to either', () => {
    const store = storeIn();
    store.write('dev', DEV);
    store.write('prod', PROD);
    expect(() => store.resolve('staging')).toThrow(CliProfileError);
    expect(() => store.resolve(undefined)).toThrow(/several profiles/);
    expect(store.resolve('prod').value).toEqual(PROD);
    expect(store.resolve('prod').substituted).toBe(false);
  });

  test('no profile at all names the directory and how to create one', () => {
    const store = storeIn();
    expect(() => store.resolve(undefined)).toThrow(/no profile is configured/);
    expect(() => store.resolve(undefined)).toThrow(/write /);
  });

  test('a profile file is written 0600 and an overwrite keeps it there', () => {
    const store = storeIn();
    const path = store.write('dev', DEV);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    store.write('dev', PROD);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(store.read('dev')).toEqual(PROD);
  });

  test('a world-readable profile is refused, with the command that fixes it', () => {
    const store = storeIn();
    const path = store.pathFor('dev');
    writeFileSync(path, JSON.stringify(DEV));
    // Explicit: `writeFileSync`'s mode is masked by the umask, and a umask of 077 leaves 0600.
    chmodSync(path, 0o644);
    expect(() => store.read('dev')).toThrow(/chmod 600/);
  });

  test('a profile that does not match the schema is refused by name and field', () => {
    const store = storeIn();
    writeFileSync(store.pathFor('dev'), JSON.stringify({ url: 'not-a-url' }), {
      mode: 0o600,
    });
    expect(() => store.read('dev')).toThrow(/profile "dev"/);
  });

  test('list names the configured profiles, in order', () => {
    const store = storeIn();
    store.write('prod', PROD);
    store.write('dev', DEV);
    expect(store.list()).toEqual(['dev', 'prod']);
  });

  test('a profile name that is a path is refused rather than resolved', () => {
    const store = storeIn();
    expect(() => store.resolve('../../etc/passwd')).toThrow(/not a usable profile name/);
    expect(() => store.resolve('.default')).toThrow(/not a usable profile name/);
  });

  test('write refuses unserializable values before touching disk and replaces a symlink atomically', () => {
    const store = storeIn();
    expect(captureProfileError(() => store.write('dev', undefined)).code).toBe(
      'BAD_REQUEST',
    );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(captureProfileError(() => store.write('dev', cyclic)).code).toBe(
      'BAD_REQUEST',
    );
    expect(store.list()).toEqual([]);

    const outside = join(makeTempDir(), 'outside.json');
    writeFileSync(outside, 'keep-untouched', { mode: 0o600 });
    symlinkSync(outside, store.pathFor('dev'));
    store.write('dev', DEV);
    expect(lstatSync(store.pathFor('dev')).isSymbolicLink()).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('keep-untouched');
    expect(store.read('dev')).toEqual(DEV);
  });
});

describe('default profile pointer and defaultPolicy', () => {
  test('setDefault, getDefault and clearDefault resolve across multiple profiles and stay out of list()', () => {
    const announced: string[] = [];
    const store = storeIn((line) => announced.push(line));
    expect(store.getDefault()).toBeUndefined();
    store.clearDefault(); // idempotent when directory/file does not exist

    store.write('first', DEV);
    store.write('second', PROD);
    expect(store.getDefault()).toBeUndefined();
    expect(() => store.resolve(undefined)).toThrow(/several profiles/);

    store.setDefault('first');
    const pointerPath = join(store.directory, '.default');
    expect(statSync(pointerPath).mode & 0o777).toBe(0o600);
    expect(store.getDefault()).toBe('first');
    expect(store.list()).toEqual(['first', 'second']);

    const firstResolved = store.resolve(undefined);
    expect(firstResolved.name).toBe('first');
    expect(firstResolved.substituted).toBe(true);
    expect(firstResolved.value).toEqual(DEV);
    expect(announced).toEqual([
      `[first] using the default profile (${store.pathFor('first')})`,
    ]);

    // Writing another profile never changes an existing default.
    store.write('third', STAGING);
    expect(store.getDefault()).toBe('first');
    expect(store.resolve(undefined).name).toBe('first');

    // Switching default changes unnamed resolution; explicit names still resolve directly.
    store.setDefault('second');
    expect(store.getDefault()).toBe('second');
    expect(store.resolve(undefined).name).toBe('second');
    expect(store.resolve('first').substituted).toBe(false);
    expect(store.resolve('first').value).toEqual(DEV);

    // Clearing default restores refusal across multiple profiles.
    store.clearDefault();
    expect(store.getDefault()).toBeUndefined();
    expect(existsSync(pointerPath)).toBe(false);
    store.clearDefault(); // idempotent
    expect(() => store.resolve(undefined)).toThrow(/several profiles/);
  });

  test('defaultPolicy first-write pins the first configured profile while explicit requires setDefault', () => {
    const explicitDir = makeTempDir();
    const explicitStore = createCliProfileStore({
      directory: explicitDir,
      schema: SCHEMA,
      defaultPolicy: 'explicit',
    });
    explicitStore.write('first', DEV);
    explicitStore.write('second', PROD);
    expect(explicitStore.getDefault()).toBeUndefined();
    expect(() => explicitStore.resolve(undefined)).toThrow(/several profiles/);

    const firstWriteDir = makeTempDir();
    const announced: string[] = [];
    const firstWriteStore = createCliProfileStore({
      directory: firstWriteDir,
      schema: SCHEMA,
      announce: (line) => announced.push(line),
      defaultPolicy: 'first-write',
    });
    firstWriteStore.write('first', DEV);
    expect(firstWriteStore.getDefault()).toBe('first');
    expect(statSync(join(firstWriteDir, '.default')).mode & 0o777).toBe(0o600);

    // Second write does not overwrite default; unnamed resolve still returns first.
    firstWriteStore.write('second', PROD);
    expect(firstWriteStore.getDefault()).toBe('first');
    expect(firstWriteStore.resolve(undefined).name).toBe('first');
    expect(announced).toEqual([
      `[first] using the default profile (${firstWriteStore.pathFor('first')})`,
    ]);

    firstWriteStore.setDefault('second');
    expect(firstWriteStore.resolve(undefined).name).toBe('second');
  });

  test('defaultPolicy first-write handles migration, ambiguity, existing broken pointer and failed writes', () => {
    // Migration: one existing profile without .default; writing a second pins the existing sole profile.
    const migrationDir = makeTempDir();
    writeFileSync(join(migrationDir, 'first.json'), JSON.stringify(DEV), { mode: 0o600 });
    const migrationStore = storeIn(() => undefined, {
      directory: migrationDir,
      defaultPolicy: 'first-write',
    });
    migrationStore.write('second', PROD);
    expect(migrationStore.getDefault()).toBe('first');
    expect(migrationStore.resolve(undefined).name).toBe('first');

    // Ambiguous existing directory (2+ profiles without .default): writing a third does not guess.
    const ambiguousDir = makeTempDir();
    writeFileSync(join(ambiguousDir, 'first.json'), JSON.stringify(DEV), { mode: 0o600 });
    writeFileSync(join(ambiguousDir, 'second.json'), JSON.stringify(PROD), {
      mode: 0o600,
    });
    const ambiguousStore = storeIn(() => undefined, {
      directory: ambiguousDir,
      defaultPolicy: 'first-write',
    });
    ambiguousStore.write('third', STAGING);
    expect(ambiguousStore.getDefault()).toBeUndefined();
    expect(() => ambiguousStore.resolve(undefined)).toThrow(/several profiles/);

    // Existing dangling symlink or broken .default is never overwritten by write().
    const danglingDir = makeTempDir();
    const danglingLink = join(danglingDir, '.default');
    symlinkSync(join(danglingDir, 'missing-target'), danglingLink);
    const danglingStore = storeIn(() => undefined, {
      directory: danglingDir,
      defaultPolicy: 'first-write',
    });
    danglingStore.write('first', DEV);
    expect(lstatSync(danglingLink).isSymbolicLink()).toBe(true);

    // Invalid existing filename (.bad.json) is not pinned into .default on migration.
    const invalidExistingDir = makeTempDir();
    writeFileSync(join(invalidExistingDir, '.bad.json'), JSON.stringify(DEV), {
      mode: 0o600,
    });
    const invalidExistingStore = storeIn(() => undefined, {
      directory: invalidExistingDir,
      defaultPolicy: 'first-write',
    });
    invalidExistingStore.write('first', DEV);
    expect(existsSync(join(invalidExistingDir, '.default'))).toBe(false);
    expect(invalidExistingStore.getDefault()).toBeUndefined();

    // Failed write (unserializable value) creates neither profile nor .default.
    const failedDir = makeTempDir();
    const failedStore = storeIn(() => undefined, {
      directory: failedDir,
      defaultPolicy: 'first-write',
    });
    expect(() => failedStore.write('first', undefined)).toThrow(CliProfileError);
    expect(existsSync(join(failedDir, '.default'))).toBe(false);

    // Invalid runtime defaultPolicy fails synchronously with TypeError.
    const invalidPolicy: unknown = JSON.parse('"guess"');
    expect(() =>
      createCliProfileStore({
        directory: makeTempDir(),
        schema: SCHEMA,
        // @ts-expect-error — runtime guard rejects unknown policy values from untyped callers
        defaultPolicy: invalidPolicy,
      }),
    ).toThrow(TypeError);
  });

  test('missing, corrupt or world-readable default profile refuses by name without announce or silent fallback', () => {
    const announced: string[] = [];
    const store = storeIn((line) => announced.push(line));
    store.write('first', DEV);
    store.write('second', PROD);
    store.setDefault('first');

    // 1. Deleted default profile with only one other profile left still refuses by name.
    unlinkSync(store.pathFor('first'));
    const deleted = captureProfileError(() => store.resolve(undefined));
    expect(deleted.code).toBe('NOT_FOUND');
    expect(deleted.message).toContain('default profile "first"');
    expect(deleted.cause).toBeInstanceOf(CliProfileError);
    expect(announced).toEqual([]);
    expect(store.resolve('second').value).toEqual(PROD);

    // 2. World-readable default profile refuses FORBIDDEN without announce.
    store.write('first', DEV);
    chmodSync(store.pathFor('first'), 0o644);
    const shared = captureProfileError(() => store.resolve(undefined));
    expect(shared.code).toBe('FORBIDDEN');
    expect(shared.message).toContain('default profile "first"');
    expect(shared.message).toContain('chmod 600');
    expect(announced).toEqual([]);
    expect(store.resolve('second').value).toEqual(PROD);

    // 3. Schema-invalid default profile refuses BAD_REQUEST without announce.
    writeFileSync(store.pathFor('first'), JSON.stringify({ url: 'not-a-url' }), {
      mode: 0o600,
    });
    chmodSync(store.pathFor('first'), 0o600);
    const invalid = captureProfileError(() => store.resolve(undefined));
    expect(invalid.code).toBe('BAD_REQUEST');
    expect(invalid.message).toContain('default profile "first"');
    expect(announced).toEqual([]);
    expect(store.resolve('second').value).toEqual(PROD);

    // 4. Sole profile without .default refuses without premature announce when unreadable or invalid.
    const soleAnnounced: string[] = [];
    const soleStore = storeIn((line) => soleAnnounced.push(line));
    const soleFile = soleStore.write('only', DEV);
    chmodSync(soleFile, 0o644);
    expect(captureProfileError(() => soleStore.resolve(undefined)).code).toBe(
      'FORBIDDEN',
    );
    expect(soleAnnounced).toEqual([]);
    writeFileSync(soleFile, JSON.stringify({ url: 'not-a-url' }), { mode: 0o600 });
    chmodSync(soleFile, 0o600);
    expect(captureProfileError(() => soleStore.resolve(undefined)).code).toBe(
      'BAD_REQUEST',
    );
    expect(soleAnnounced).toEqual([]);
  });

  test('setDefault refuses missing, unsafe, invalid or bad-name profiles without modifying existing default', () => {
    const store = storeIn();
    store.write('first', DEV);
    store.setDefault('first');

    expect(captureProfileError(() => store.setDefault('missing')).code).toBe('NOT_FOUND');
    expect(captureProfileError(() => store.setDefault('../escape')).code).toBe(
      'BAD_REQUEST',
    );

    writeFileSync(store.pathFor('broken'), JSON.stringify({ url: 'bad' }), {
      mode: 0o600,
    });
    expect(captureProfileError(() => store.setDefault('broken')).code).toBe(
      'BAD_REQUEST',
    );

    store.write('shared', PROD);
    chmodSync(store.pathFor('shared'), 0o644);
    expect(captureProfileError(() => store.setDefault('shared')).code).toBe('FORBIDDEN');

    expect(store.getDefault()).toBe('first');

    // setDefault replaces an existing symlink .default atomically without writing to its target.
    const pointerPath = join(store.directory, '.default');
    const outsideTarget = join(makeTempDir(), 'outside-default');
    writeFileSync(outsideTarget, 'keep-outside', { mode: 0o600 });
    unlinkSync(pointerPath);
    symlinkSync(outsideTarget, pointerPath);
    store.setDefault('first');
    expect(lstatSync(pointerPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(outsideTarget, 'utf8')).toBe('keep-outside');
    expect(store.getDefault()).toBe('first');
  });

  test('damaged, unsafe or special-file .default pointers refuse cleanly while explicit resolve still works', () => {
    const announced: string[] = [];
    const store = storeIn((line) => announced.push(line));
    store.write('first', DEV);
    const pointerPath = join(store.directory, '.default');

    // CRLF single trailing newline is accepted; extra newlines or surrounding spaces are refused.
    writeFileSync(pointerPath, 'first\r\n', { mode: 0o600 });
    chmodSync(pointerPath, 0o600);
    expect(store.getDefault()).toBe('first');
    expect(store.resolve(undefined).name).toBe('first');
    announced.length = 0;

    // With only one valid profile present, damaged/unsafe .default must still refuse resolve(undefined)
    // without falling back to the sole profile or emitting announce.
    chmodSync(pointerPath, 0o644);
    const readable = captureProfileError(() => store.getDefault());
    expect(readable.code).toBe('FORBIDDEN');
    expect(readable.message).toContain('chmod 600');
    expect(captureProfileError(() => store.resolve(undefined)).code).toBe('FORBIDDEN');
    expect(announced).toEqual([]);
    expect(store.resolve('first').value).toEqual(DEV);

    // Live symlink pointer
    unlinkSync(pointerPath);
    const target = join(makeTempDir(), 'real-pointer');
    writeFileSync(target, 'first\n', { mode: 0o600 });
    symlinkSync(target, pointerPath);
    expect(captureProfileError(() => store.getDefault()).code).toBe('FORBIDDEN');
    expect(captureProfileError(() => store.resolve(undefined)).code).toBe('FORBIDDEN');
    expect(announced).toEqual([]);
    expect(store.resolve('first').value).toEqual(DEV);

    // Dangling symlink pointer: getDefault and resolve(undefined) refuse; clearDefault removes the symlink itself.
    unlinkSync(pointerPath);
    symlinkSync(join(store.directory, 'nonexistent'), pointerPath);
    expect(captureProfileError(() => store.getDefault()).code).toBe('FORBIDDEN');
    expect(captureProfileError(() => store.resolve(undefined)).code).toBe('FORBIDDEN');
    expect(announced).toEqual([]);
    store.clearDefault();
    expect(existsSync(pointerPath)).toBe(false);
    expect(() => lstatSync(pointerPath)).toThrow();

    // Empty, extra blank line, leading space, bad name, oversized, invalid UTF-8
    for (const bytes of [
      Buffer.from(''),
      Buffer.from('first\n\n'),
      Buffer.from(' first\n'),
      Buffer.from('../etc\n'),
      Buffer.from('first\nsecond\n'),
      Buffer.from('a'.repeat(300)),
      Buffer.from([0xff, 0xfe]),
    ]) {
      writeFileSync(pointerPath, bytes, { mode: 0o600 });
      chmodSync(pointerPath, 0o600);
      expect(captureProfileError(() => store.getDefault()).code).toBe('BAD_REQUEST');
      expect(captureProfileError(() => store.resolve(undefined)).code).toBe(
        'BAD_REQUEST',
      );
      expect(announced).toEqual([]);
      expect(store.resolve('first').value).toEqual(DEV);
      unlinkSync(pointerPath);
    }

    // FIFO pointer: rejected without hanging
    const fifo = spawnSync('mkfifo', ['-m', '600', pointerPath]);
    if (fifo.status === 0) {
      expect(captureProfileError(() => store.getDefault()).code).toBe('BAD_REQUEST');
      expect(captureProfileError(() => store.resolve(undefined)).code).toBe(
        'BAD_REQUEST',
      );
      expect(announced).toEqual([]);
      unlinkSync(pointerPath);
    }

    // Directory at .default: getDefault, resolve(undefined), setDefault and clearDefault refuse without deleting the directory.
    mkdirSync(pointerPath, { mode: 0o700 });
    expect(captureProfileError(() => store.getDefault()).code).toBe('BAD_REQUEST');
    expect(captureProfileError(() => store.resolve(undefined)).code).toBe('BAD_REQUEST');
    expect(captureProfileError(() => store.setDefault('first')).code).toBe('BAD_REQUEST');
    expect(captureProfileError(() => store.clearDefault()).code).toBe('BAD_REQUEST');
    expect(lstatSync(pointerPath).isDirectory()).toBe(true);
    expect(announced).toEqual([]);
    expect(store.resolve('first').value).toEqual(DEV);
  });

  test('exact 0600 permissions survive a restrictive umask for both profile files and .default', () => {
    const dir = makeTempDir();
    const saved = process.umask(0o777);
    try {
      const store = storeIn(() => undefined, {
        directory: dir,
        defaultPolicy: 'first-write',
      });
      const file = store.write('first', DEV);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, '.default')).mode & 0o777).toBe(0o600);
      expect(store.read('first')).toEqual(DEV);
      expect(store.getDefault()).toBe('first');
    } finally {
      process.umask(saved);
    }
  });
});
