import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type WriteFileAtomicOptions,
  type WriteFileAtomicOwner,
  writeFileAtomic,
  writeFileAtomicSync,
} from '../src/entrypoints/files';
import {
  writeAtomicFileData,
  writeAtomicFileDataSync,
} from '../src/internal/atomic-file';
import {
  publishAtomicFile,
  publishAtomicFileSync,
} from '../src/internal/atomic-publication';

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stitchkit-atomic-owner-order-')));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const stagingFilesIn = (directory: string): string[] =>
  readdirSync(directory).filter((name) => name.startsWith('.stitchkit-'));

interface SeamOptions {
  target: string;
  data: string;
  writeOptions: WriteFileAtomicOptions;
  fstatOwner: WriteFileAtomicOwner;
  lstatResult?: { isFile(): boolean; uid: number; gid: number } | Error;
  chownError?: Error;
  platform?: string;
}

function recordAsyncSeam(options: SeamOptions) {
  const events: string[] = [];
  let openedFlags: number | undefined;
  let openedMode: number | undefined;
  let chownedArgs: [number, number] | undefined;
  let chmodArg: number | undefined;
  const run = () =>
    writeAtomicFileData(options.target, options.data, options.writeOptions, {
      ...(options.platform !== undefined && { platform: options.platform }),
      open: async (path, flags, mode) => {
        openedFlags = flags;
        openedMode = mode;
        events.push(`open:0o${mode.toString(8)}`);
        const handle = await open(path, flags, mode);
        const origWrite = handle.write.bind(handle);
        const origChmod = handle.chmod.bind(handle);
        const origSync = handle.sync.bind(handle);
        const origClose = handle.close.bind(handle);
        return {
          write: async (bytes, offset, length) => {
            events.push('write');
            return origWrite(bytes, offset, length);
          },
          stat: async () => {
            events.push('fstat');
            return options.fstatOwner;
          },
          chown: async (uid, gid) => {
            chownedArgs = [uid, gid];
            events.push(`fchown:${uid}:${gid}`);
            if (options.chownError) throw options.chownError;
          },
          chmod: async (bits) => {
            chmodArg = bits;
            events.push(`fchmod:0o${bits.toString(8)}`);
            await origChmod(bits);
          },
          sync: async () => {
            events.push('fsync');
            await origSync();
          },
          close: async () => {
            events.push('close');
            await origClose();
          },
        };
      },
      lstat: async (path) => {
        events.push('lstat');
        if (options.lstatResult instanceof Error) throw options.lstatResult;
        if (options.lstatResult) return options.lstatResult;
        return lstat(path);
      },
      unlink: async (path) => {
        events.push('unlink');
        await unlink(path);
      },
      publish: async (staged, to, pub) => {
        events.push('publish');
        await publishAtomicFile(staged, to, pub);
      },
    });
  return {
    run,
    events,
    opened: () => ({ flags: openedFlags, mode: openedMode }),
    captured: () => ({ chownedArgs, chmodArg }),
  };
}

function recordSyncSeam(options: SeamOptions) {
  const events: string[] = [];
  let openedFlags: number | undefined;
  let openedMode: number | undefined;
  let chownedArgs: [number, number] | undefined;
  let chmodArg: number | undefined;
  const run = () =>
    writeAtomicFileDataSync(options.target, options.data, options.writeOptions, {
      ...(options.platform !== undefined && { platform: options.platform }),
      open: (path, flags, mode) => {
        openedFlags = flags;
        openedMode = mode;
        events.push(`open:0o${mode.toString(8)}`);
        const fd = openSync(path, flags, mode);
        return {
          write: (bytes, offset, length) => {
            events.push('write');
            return writeSync(fd, bytes, offset, length);
          },
          stat: () => {
            events.push('fstat');
            return options.fstatOwner;
          },
          chown: (uid, gid) => {
            chownedArgs = [uid, gid];
            events.push(`fchown:${uid}:${gid}`);
            if (options.chownError) throw options.chownError;
          },
          chmod: (bits) => {
            chmodArg = bits;
            events.push(`fchmod:0o${bits.toString(8)}`);
            fchmodSync(fd, bits);
          },
          sync: () => {
            events.push('fsync');
            fsyncSync(fd);
          },
          close: () => {
            events.push('close');
            closeSync(fd);
          },
        };
      },
      lstat: (path) => {
        events.push('lstat');
        if (options.lstatResult instanceof Error) throw options.lstatResult;
        if (options.lstatResult) return options.lstatResult;
        return lstatSync(path);
      },
      unlink: (path) => {
        events.push('unlink');
        unlinkSync(path);
      },
      publish: (staged, to, pub) => {
        events.push('publish');
        publishAtomicFileSync(staged, to, pub);
      },
    });
  return {
    run,
    events,
    opened: () => ({ flags: openedFlags, mode: openedMode }),
    captured: () => ({ chownedArgs, chmodArg }),
  };
}

// Registered in option-effects.json for WriteFileAtomicOptions.owner
test('writeFileAtomic owner option sets explicit uid and gid through fchown before fchmod, fsync, and publish', async () => {
  const expectedFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);

  const asyncTarget = join(dir, 'order-async.conf');
  const asyncProbe = recordAsyncSeam({
    target: asyncTarget,
    data: 'async-secret',
    writeOptions: { mode: 0o640, owner: { uid: 1000, gid: 2000 } },
    fstatOwner: { uid: 0, gid: 0 },
  });
  await asyncProbe.run();
  expect(asyncProbe.opened()).toEqual({ flags: expectedFlags, mode: 0o600 });
  expect(asyncProbe.events).toEqual([
    'open:0o600',
    'write',
    'fstat',
    'fchown:1000:2000',
    'fchmod:0o640',
    'fsync',
    'close',
    'publish',
  ]);
  expect(readFileSync(asyncTarget, 'utf8')).toBe('async-secret');

  const syncTarget = join(dir, 'order-sync.conf');
  const syncProbe = recordSyncSeam({
    target: syncTarget,
    data: 'sync-secret',
    writeOptions: { mode: 0o640, owner: 'preserve' },
    fstatOwner: { uid: 0, gid: 999 },
    lstatResult: { isFile: () => true, uid: 0, gid: 0 },
  });
  syncProbe.run();
  expect(syncProbe.opened()).toEqual({ flags: expectedFlags, mode: 0o600 });
  expect(syncProbe.events).toEqual([
    'open:0o600',
    'write',
    'lstat',
    'fstat',
    'fchown:0:0',
    'fchmod:0o640',
    'fsync',
    'close',
    'publish',
  ]);
  expect(readFileSync(syncTarget, 'utf8')).toBe('sync-secret');

  // When fstat already matches desired (uid, gid), fchown is skipped.
  const noopProbe = recordAsyncSeam({
    target: join(dir, 'noop.conf'),
    data: 'same-owner',
    writeOptions: { mode: 0o600, owner: { uid: 1000, gid: 1000 } },
    fstatOwner: { uid: 1000, gid: 1000 },
  });
  await noopProbe.run();
  expect(noopProbe.events).toEqual([
    'open:0o600',
    'write',
    'fstat',
    'fchmod:0o600',
    'fsync',
    'close',
    'publish',
  ]);
});

// Registered in option-effects.json for WriteFileAtomicOwner.uid
test('WriteFileAtomicOwner uid triggers fchown when fstat uid differs even if gid matches', async () => {
  const probe = recordAsyncSeam({
    target: join(dir, 'uid-only.conf'),
    data: 'uid-change',
    writeOptions: { mode: 0o600, owner: { uid: 1001, gid: 500 } },
    fstatOwner: { uid: 0, gid: 500 },
  });
  await probe.run();
  expect(probe.events).toContain('fchown:1001:500');
});

// Registered in option-effects.json for WriteFileAtomicOwner.gid
test('WriteFileAtomicOwner gid triggers fchown when fstat gid differs even if uid matches', async () => {
  const probe = recordSyncSeam({
    target: join(dir, 'gid-only.conf'),
    data: 'gid-change',
    writeOptions: { mode: 0o600, owner: { uid: 0, gid: 2002 } },
    fstatOwner: { uid: 0, gid: 0 },
  });
  probe.run();
  expect(probe.events).toContain('fchown:0:2002');
});

test('fchown EPERM/EACCES, lstat errors, unchangeable sentinel 0xffff_ffff, and win32 refusals clean up staging and preserve original errors', async () => {
  const target = join(dir, 'protected.conf');
  writeFileSync(target, 'original-content', { mode: 0o600 });
  const beforeIno = statSync(target).ino;

  for (const code of ['EPERM', 'EACCES'] as const) {
    const cause = Object.assign(new Error(`${code}: operation not permitted`), { code });
    const asyncProbe = recordAsyncSeam({
      target,
      data: 'attempted',
      writeOptions: { mode: 0o600, owner: { uid: 999, gid: 999 } },
      fstatOwner: { uid: 0, gid: 0 },
      chownError: cause,
    });
    await expect(asyncProbe.run()).rejects.toBe(cause);
    expect(asyncProbe.events).toEqual([
      'open:0o600',
      'write',
      'fstat',
      'fchown:999:999',
      'close',
      'unlink',
    ]);

    const syncProbe = recordSyncSeam({
      target,
      data: 'attempted',
      writeOptions: { mode: 0o600, owner: { uid: 999, gid: 999 } },
      fstatOwner: { uid: 0, gid: 0 },
      chownError: cause,
    });
    let thrown: unknown;
    try {
      syncProbe.run();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(cause);
    expect(syncProbe.events).toEqual([
      'open:0o600',
      'write',
      'fstat',
      'fchown:999:999',
      'close',
      'unlink',
    ]);
  }

  // Non-ENOENT lstat failure propagates unchanged and removes staging (async & sync).
  const lstatErr = Object.assign(new Error('EACCES: lstat denied'), { code: 'EACCES' });
  const lstatAsync = recordAsyncSeam({
    target,
    data: 'attempted',
    writeOptions: { mode: 0o600, owner: 'preserve' },
    fstatOwner: { uid: 0, gid: 0 },
    lstatResult: lstatErr,
  });
  await expect(lstatAsync.run()).rejects.toBe(lstatErr);
  expect(lstatAsync.events).toEqual(['open:0o600', 'write', 'lstat', 'close', 'unlink']);

  const lstatSyncProbe = recordSyncSeam({
    target,
    data: 'attempted',
    writeOptions: { mode: 0o600, owner: 'preserve' },
    fstatOwner: { uid: 0, gid: 0 },
    lstatResult: lstatErr,
  });
  let syncLstatThrown: unknown;
  try {
    lstatSyncProbe.run();
  } catch (error) {
    syncLstatThrown = error;
  }
  expect(syncLstatThrown).toBe(lstatErr);
  expect(lstatSyncProbe.events).toEqual([
    'open:0o600',
    'write',
    'lstat',
    'close',
    'unlink',
  ]);

  // POSIX (uid_t)-1 sentinel (0xffff_ffff) from lstat refuses silent no-op with RangeError on both async & sync for uid and gid.
  for (const lstatOwner of [
    { uid: 0xffff_ffff, gid: 0 },
    { uid: 0, gid: 0xffff_ffff },
  ]) {
    const asyncSentinel = recordAsyncSeam({
      target,
      data: 'attempted',
      writeOptions: { mode: 0o600, owner: 'preserve' },
      fstatOwner: { uid: 0, gid: 0 },
      lstatResult: { isFile: () => true, ...lstatOwner },
    });
    await expect(asyncSentinel.run()).rejects.toThrow(RangeError);
    expect(asyncSentinel.events).toEqual([
      'open:0o600',
      'write',
      'lstat',
      'fstat',
      'close',
      'unlink',
    ]);

    const syncSentinel = recordSyncSeam({
      target,
      data: 'attempted',
      writeOptions: { mode: 0o600, owner: 'preserve' },
      fstatOwner: { uid: 0, gid: 0 },
      lstatResult: { isFile: () => true, ...lstatOwner },
    });
    expect(() => syncSentinel.run()).toThrow(RangeError);
    expect(syncSentinel.events).toEqual([
      'open:0o600',
      'write',
      'lstat',
      'fstat',
      'close',
      'unlink',
    ]);
  }

  // Negative zero in mode, uid, and gid normalizes to +0 (verified via Object.is).
  const negZeroTarget = join(dir, 'neg-zero.conf');
  const negZeroProbe = recordAsyncSeam({
    target: negZeroTarget,
    data: 'zero',
    writeOptions: { mode: -0, owner: { uid: -0, gid: -0 } },
    fstatOwner: { uid: 1, gid: 1 },
  });
  await negZeroProbe.run();
  const captured = negZeroProbe.captured();
  expect(Object.is(captured.chownedArgs?.[0], 0)).toBe(true);
  expect(Object.is(captured.chownedArgs?.[1], 0)).toBe(true);
  expect(Object.is(captured.chmodArg, 0)).toBe(true);
  // Restore mode so afterEach cleanup always succeeds on non-root systems.
  unlinkSync(negZeroTarget);

  // Windows refuses ownership options after validating option types/combinations.
  const winProbe = recordAsyncSeam({
    target,
    data: 'win',
    writeOptions: { mode: 0o600, owner: 'preserve' },
    fstatOwner: { uid: 0, gid: 0 },
    platform: 'win32',
  });
  await expect(winProbe.run()).rejects.toThrow(/unsupported on Windows/);
  expect(winProbe.events).toEqual([]);

  const winInvalidType = recordSyncSeam({
    target,
    data: 'win',
    writeOptions: { replace: false, owner: 'preserve' },
    fstatOwner: { uid: 0, gid: 0 },
    platform: 'win32',
  });
  expect(() => winInvalidType.run()).toThrow(TypeError);
  expect(winInvalidType.events).toEqual([]);

  expect(readFileSync(target, 'utf8')).toBe('original-content');
  expect(statSync(target).ino).toBe(beforeIno);
  expect(stagingFilesIn(dir)).toEqual([]);
});

test('idempotent replace: false with explicit owner verifies existing uid and gid fail-closed', async () => {
  const target = join(dir, 'idem-owner.conf');
  const selfUid = process.getuid?.() ?? 0;
  const selfGid = process.getgid?.() ?? 0;
  const opts = {
    replace: false,
    idempotent: true,
    mode: 0o600,
    owner: { uid: selfUid, gid: selfGid },
  } as const;
  await writeFileAtomic(target, 'same', opts);
  const beforeIno = statSync(target).ino;
  await writeFileAtomic(target, 'same', opts);
  writeFileAtomicSync(target, 'same', opts);
  expect(statSync(target).ino).toBe(beforeIno);

  const sameBytes = new TextEncoder().encode('same');
  for (const existing of [
    { bytes: sameBytes, mode: 0o100600, uid: selfUid + 1, gid: selfGid },
    { bytes: sameBytes, mode: 0o100600, uid: selfUid, gid: selfGid + 1 },
    { bytes: sameBytes, mode: 0o100600 },
  ]) {
    await expect(
      writeAtomicFileData(target, 'same', opts, {
        open,
        unlink,
        publish: publishAtomicFile,
        readExisting: async () => existing,
      }),
    ).rejects.toMatchObject({ code: 'EEXIST' });

    expect(() =>
      writeAtomicFileDataSync(target, 'same', opts, {
        open: (path, flags, mode) => {
          const fd = openSync(path, flags, mode);
          return {
            write: (b, o, l) => writeSync(fd, b, o, l),
            stat: () => fstatSync(fd),
            chown: (u, g) => fchownSync(fd, u, g),
            chmod: (bits) => fchmodSync(fd, bits),
            sync: () => fsyncSync(fd),
            close: () => closeSync(fd),
          };
        },
        unlink: unlinkSync,
        publish: publishAtomicFileSync,
        readExisting: () => existing,
      }),
    ).toThrow(/EEXIST/);
  }
  expect(stagingFilesIn(dir)).toEqual([]);
});
