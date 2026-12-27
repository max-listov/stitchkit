import assert from 'node:assert/strict';
import {
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import {
  AtomicFilePublicationError,
  withExclusiveLock,
  writeFileAtomic,
  writeFileAtomicSync,
} from 'stitchkit/files';
import {
  observeProcessInstance,
  probeProcessOwner,
  runNativeCommand,
} from 'stitchkit/process';

const root = await mkdtemp(join(tmpdir(), 'packed-native-owners-'));
const old = process.umask(0o077);
try {
  const observed = await observeProcessInstance(process.pid);
  assert.equal(observed.state, 'observed');
  assert.equal(observed.instance.platform, process.platform);
  assert.deepEqual(await probeProcessOwner(process.pid, observed.instance), {
    identity: 'matched',
    liveness: 'alive',
  });
  for (const change of [{ bootId: 'other-boot' }, { startId: '0' }]) {
    assert.equal(
      (await probeProcessOwner(process.pid, { ...observed.instance, ...change }))
        .liveness,
      'gone',
    );
  }
  const unavailable = await probeProcessOwner(process.pid, null);
  assert.equal(unavailable.identity, 'unavailable');
  assert.ok(unavailable.cause);
  const child = await runNativeCommand({
    executable: process.execPath,
    args: ['-e', 'process.exit(0)'],
    timeoutMs: 2000,
  });
  assert.equal(child.exitCode, 0);
  // Native missing-PID IO produces unavailable evidence with its syscall cause.
  const absent = await observeProcessInstance(2_147_483_647);
  assert.equal(absent.state, 'unavailable');
  assert.ok(absent.cause instanceof Error);
  await assert.rejects(observeProcessInstance(4_294_967_297));
  const lock = join(root, 'lock');
  for (const mode of [0o640, 0o600]) {
    await withExclusiveLock(
      lock,
      async () => assert.equal((await stat(lock)).mode & 0o777, mode),
      { mode },
    );
  }
  await writeFile(lock, 'malformed');
  await utimes(lock, 1, 1);
  await assert.rejects(
    withExclusiveLock(
      lock,
      () => {
        throw new Error('stolen');
      },
      { timeoutMs: 20, ownerlessGraceMs: null },
    ),
    { code: 'LOCK_TIMEOUT' },
  );
  assert.equal(await readFile(lock, 'utf8'), 'malformed');
  await writeFile(join(root, 'lock.reclaim'), 'malformed');
  await utimes(join(root, 'lock.reclaim'), 1, 1);
  const owner = await withExclusiveLock(join(root, 'known'), (held) => held.owner);
  await writeFile(
    lock,
    JSON.stringify({ ...owner, process: { ...owner.process, bootId: 'previous-boot' } }),
  );
  await assert.rejects(
    withExclusiveLock(
      lock,
      () => {
        throw new Error('stolen guard');
      },
      { timeoutMs: 20, ownerlessGraceMs: null },
    ),
    { code: 'LOCK_TIMEOUT' },
  );
  assert.equal(await readFile(join(root, 'lock.reclaim'), 'utf8'), 'malformed');
  assert.equal(
    await withExclusiveLock(lock, (held) => held.reclaimed, {
      timeoutMs: 200,
      ownerlessGraceMs: 0,
    }),
    true,
  );
  const file = join(root, 'durable');
  await writeFileAtomic(file, 'bytes', { durability: 'directory', replace: false });
  await assert.rejects(writeFileAtomic(file, 'wrong', { replace: false }), {
    code: 'EEXIST',
  });
  const selfUid = process.getuid?.();
  const selfGid = process.getgid?.();
  if (selfUid !== undefined && selfGid !== undefined) {
    const owned = join(root, 'owned');
    await writeFileAtomic(owned, 'v1', {
      mode: 0o600,
      owner: { uid: selfUid, gid: selfGid },
    });
    writeFileAtomicSync(owned, 'v2', { mode: 0o640, owner: 'preserve' });
    const ownedStat = await stat(owned);
    assert.equal(ownedStat.uid, selfUid);
    assert.equal(ownedStat.gid, selfGid);
    assert.equal(ownedStat.mode & 0o777, 0o640);
    await assert.rejects(
      writeFileAtomic(owned, 'bad', { replace: false, owner: 'preserve' }),
      TypeError,
    );
    if (selfUid !== 0) {
      await assert.rejects(
        writeFileAtomic(owned, 'nope', { mode: 0o600, owner: { uid: 0, gid: 0 } }),
        { code: 'EPERM' },
      );
      assert.equal(await readFile(owned, 'utf8'), 'v2');
      assert.deepEqual(
        (await readdir(root)).filter((name) => name.startsWith('.stitchkit-')),
        [],
      );
    }
  }
  const directory = await open(root, 'r');
  const prototype = Object.getPrototypeOf(directory);
  const sync = prototype.sync;
  const cause = new Error('directory durability unavailable');
  const ambiguous = join(root, 'ambiguous');
  try {
    prototype.sync = async function () {
      if ((await this.stat()).isDirectory()) throw cause;
      return sync.call(this);
    };
    await assert.rejects(
      writeFileAtomic(ambiguous, 'published', {
        durability: 'directory',
        replace: false,
      }),
      (error) =>
        error instanceof AtomicFilePublicationError &&
        error.published === true &&
        error.cause === cause,
    );
    assert.equal(await readFile(ambiguous, 'utf8'), 'published');
  } finally {
    prototype.sync = sync;
    await directory.close();
  }
  const member = join(root, 'member');
  // The number appears whole: read from a file that is there and still empty it is 0, and a signal
  // to 0 goes to everybody in this group, the run that started it too.
  const written = `${member}.written`;
  const helper = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(written)},String(process.pid));fs.renameSync(${JSON.stringify(written)},${JSON.stringify(member)});setInterval(()=>{},20)`;
  const launcher = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(helper)}],{stdio:['ignore','inherit','inherit']});setInterval(()=>{if(require('node:fs').existsSync(${JSON.stringify(member)}))process.exit(0)},5)`;
  let calls = 0;
  const result = await runNativeCommand({
    executable: process.execPath,
    args: ['-e', launcher],
    signal: new AbortController().signal,
    onLeaderSettled: async (event) => {
      calls++;
      assert.equal(event.kind, 'exit');
      process.kill(Number(await readFile(member, 'utf8')), 'SIGTERM');
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(calls, 1);
  await rm(member);
  await assert.rejects(
    // A member left running holds the inherited pipes, so the drain waits for the deadline.
    runNativeCommand({
      executable: process.execPath,
      args: ['-e', launcher],
      timeoutMs: 150,
      descendants: 'leave',
    }),
    (error) => {
      if (error.code !== 'COMMAND_LIMIT') console.error(inspect(error, { depth: 8 }));
      assert.equal(error.code, 'COMMAND_LIMIT');
      return true;
    },
  );
  console.log('packed native owners: ok');
} finally {
  process.umask(old);
  await rm(root, { recursive: true, force: true });
}
