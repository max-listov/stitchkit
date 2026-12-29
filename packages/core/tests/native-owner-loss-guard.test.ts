import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runNativeCommand } from '../src/entrypoints/process';
import {
  isNativeOwnerLossGuardBinary,
  nativeOwnerLossGuardBinaryPath,
  nativeOwnerLossGuardSourcePath,
  OWNER_LOSS_GUARD_ENV,
  resolveNativeOwnerLossGuard,
} from '../src/process/native-guard';
import {
  OWNER_LOSS_GUARD_FLAG,
  ownerLossGuardCommand,
} from '../src/process/owner-loss-protocol';
import { SERVICE_PROGRAMS_VARIABLE } from '../src/process/service-helper';
import { serviceProgramsIn } from '../src/service-host/service-programs';
import {
  reapAfterEachTest,
  trackGroupLeader,
  trackPidFile,
  trackProcess,
} from './support/process-reaper';
import { processAlive } from './support/process-state';
import { observe, until } from './support/until';

const NATIVE_GUARD = nativeOwnerLossGuardBinaryPath();
const LINUX = process.platform === 'linux';

reapAfterEachTest();

describe.skipIf(process.platform !== 'linux' && !NATIVE_GUARD)(
  'native POSIX C11 owner-loss guard',
  () => {
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'stitchkit-native-guard-'));
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    test('binary is <= 512 KiB, verified by marker, static musl on Linux, and <= 1.5 MiB private memory', async () => {
      const guardPath = NATIVE_GUARD;
      expect(guardPath).toBeDefined();
      if (!guardPath) return;

      const sourcePath = nativeOwnerLossGuardSourcePath();
      expect(sourcePath).toBeDefined();
      expect(isNativeOwnerLossGuardBinary(guardPath)).toBe(true);

      const sizeBytes = statSync(guardPath).size;
      expect(sizeBytes).toBeGreaterThan(0);
      expect(sizeBytes).toBeLessThanOrEqual(512 * 1024);

      if (LINUX) {
        const ldd = spawnSync('ldd', [guardPath], { encoding: 'utf8' });
        const combined = `${ldd.stdout}\n${ldd.stderr}`.toLowerCase();
        expect(
          combined.includes('not a dynamic executable') ||
            combined.includes('statically linked'),
        ).toBe(true);
      }

      // Measure live private memory (RssAnon / Pss from /proc/<pid>/smaps_rollup on Linux).
      const controller = new AbortController();
      const ready = Promise.withResolvers<number>();
      const running = runNativeCommand({
        executable: '/bin/sleep',
        args: ['30'],
        ownerLoss: 'terminate',
        signal: controller.signal,
        timeoutMs: 10_000,
        stop: { target: 'group', graceMs: 0 },
        onLeaderStarted: ({ pid }) => {
          trackGroupLeader({ pid });
          ready.resolve(pid);
        },
      }).catch(() => undefined);

      const guardPid = await ready.promise;
      try {
        if (LINUX) {
          const exeLink = readFileSync(`/proc/${guardPid}/cmdline`, 'utf8');
          expect(exeLink).toContain(OWNER_LOSS_GUARD_FLAG);
          const smaps = readFileSync(`/proc/${guardPid}/smaps_rollup`, 'utf8');
          const pssMatch = /^Pss:\s+(\d+)\s+kB/m.exec(smaps);
          const privateClean = /^Private_Clean:\s+(\d+)\s+kB/m.exec(smaps);
          const privateDirty = /^Private_Dirty:\s+(\d+)\s+kB/m.exec(smaps);
          const privateKb =
            Number(privateClean?.[1] ?? 0) + Number(privateDirty?.[1] ?? 0);
          const pssKb = Number(pssMatch?.[1] ?? 0);
          expect(pssKb).toBeGreaterThan(0);
          expect(pssKb).toBeLessThanOrEqual(1536);
          expect(privateKb).toBeLessThanOrEqual(1536);
        }
      } finally {
        controller.abort();
        await running;
      }
    });

    test('enforces FD_CLOEXEC on fd 3, unpacks carried env cleanly, resolves executable strictly via targetEnv.PATH, and restores SIGPIPE/SIGXFSZ', async () => {
      const customBin = join(root, 'custom-bin');
      const guardOnlyBin = join(root, 'guard-only-bin');
      mkdirSync(customBin, { recursive: true });
      mkdirSync(guardOnlyBin, { recursive: true });

      const targetTool = join(customBin, 'sk-target-tool');
      writeFileSync(
        targetTool,
        `#!/bin/sh
echo "MARKER=$CUSTOM_MARKER"
echo "CARRIES=$__STITCHKIT_CARRIES"
echo "CARRIED=$__STITCHKIT_CARRIED_CUSTOM_MARKER"
echo "BUN_BE_BUN=$BUN_BE_BUN"
`,
      );
      chmodSync(targetTool, 0o755);

      const guardOnlyTool = join(guardOnlyBin, 'sk-guard-only');
      writeFileSync(guardOnlyTool, '#!/bin/sh\necho SHOULD_NOT_RUN\n');
      chmodSync(guardOnlyTool, 0o755);

      // 1. Bare executable resolved strictly from targetEnv.PATH + carried env unpacking.
      const ok = await runNativeCommand({
        executable: 'sk-target-tool',
        env: { PATH: customBin, CUSTOM_MARKER: 'hello-c11' },
        ownerLoss: 'terminate',
        timeoutMs: 5_000,
        capture: true,
        maxOutputBytes: 4096,
      });
      expect(ok.exitCode).toBe(0);
      const out = new TextDecoder().decode(ok.stdout);
      expect(out).toContain('MARKER=hello-c11');
      expect(out).toContain('CARRIES=\n');
      expect(out).toContain('CARRIED=\n');
      expect(out).toContain('BUN_BE_BUN=\n');

      // 2. Bare executable present ONLY in guard's PATH (not targetEnv.PATH) MUST fail with ENOENT.
      const savedPath = process.env.PATH;
      process.env.PATH = `${guardOnlyBin}:${savedPath ?? ''}`;
      try {
        await expect(
          runNativeCommand({
            executable: 'sk-guard-only',
            env: { PATH: customBin },
            ownerLoss: 'terminate',
            timeoutMs: 5_000,
          }),
        ).rejects.toMatchObject({ code: 'COMMAND_UNAVAILABLE' });
      } finally {
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
      }

      // 3. FD_CLOEXEC on fd 3: child calling fstat(3) must receive EBADF (use python3 or sh, not Bun,
      //    because Bun opens its own internal epoll descriptor on fd 3 after exec).
      const fd3Check = await runNativeCommand({
        executable: '/usr/bin/python3',
        args: [
          '-c',
          'import os, errno\ntry:\n  os.fstat(3); print("OPEN")\nexcept OSError as e:\n  print(errno.errorcode.get(e.errno, e.errno))',
        ],
        env: { PATH: '/usr/bin:/bin' },
        ownerLoss: 'terminate',
        timeoutMs: 5_000,
        capture: true,
        maxOutputBytes: 4096,
      });
      expect(fd3Check.exitCode).toBe(0);
      expect(new TextDecoder().decode(fd3Check.stdout).trim()).toBe('EBADF');

      // 4. SIGPIPE and SIGXFSZ are reset to SIG_DFL in the child (not inherited as SIG_IGN).
      const sigpipeCheck = await runNativeCommand({
        executable: '/bin/sh',
        args: [
          '-c',
          // Writing to a closed pipe kills a child whose SIGPIPE is SIG_DFL; exit status > 128 or signal SIGPIPE.
          `${JSON.stringify(process.execPath)} -e "process.stdout.write('x')" | /bin/sh -c 'exit 0'; exit 0`,
        ],
        env: { PATH: '/usr/bin:/bin' },
        ownerLoss: 'terminate',
        timeoutMs: 5_000,
      });
      expect(sigpipeCheck.exitCode).toBe(0);

      // Direct signal disposition check on Linux via /proc/self/status SigIgn bitmask!
      if (LINUX) {
        const sigIgn = await runNativeCommand({
          executable: '/bin/sh',
          args: ['-c', "grep '^SigIgn:' /proc/self/status"],
          env: { PATH: '/usr/bin:/bin' },
          ownerLoss: 'terminate',
          timeoutMs: 5_000,
          capture: true,
          maxOutputBytes: 4096,
        });
        expect(sigIgn.exitCode).toBe(0);
        const maskHex = new TextDecoder()
          .decode(sigIgn.stdout)
          .replace(/^SigIgn:\s*/, '')
          .trim();
        const mask = BigInt(`0x${maskHex}`);
        // Bit (SIGPIPE=13 -> 1<<(13-1)) and bit (SIGXFSZ=25 -> 1<<(25-1)) must both be 0 (SIG_DFL).
        expect((mask & (1n << 12n)) === 0n).toBe(true);
        expect((mask & (1n << 24n)) === 0n).toBe(true);
      }
    });

    test('supports --stitchkit-cwd-fd 4 via fchdir(4) with FD_CLOEXEC and mirrors exit codes and signals', async () => {
      const guardPath = NATIVE_GUARD;
      expect(guardPath).toBeDefined();
      if (!guardPath) return;

      const workDir = join(root, 'cwd-target');
      mkdirSync(workDir, { recursive: true });
      const dirFd = openSync(workDir, 'r');
      try {
        const [cmd, ...args] = ownerLossGuardCommand(
          {
            entry: guardPath,
            compiled: true,
            signalTarget: 'group',
            cwdDescriptor: 4,
          },
          '/bin/sh',
          ['-c', 'pwd -P; test ! -e /proc/self/fd/4 && echo FD4_CLOSED'],
        );
        const child = spawn(cmd, args, {
          env: {
            __STITCHKIT_CARRIES: '',
            __STITCHKIT_CARRIED_PATH: '/usr/bin:/bin',
          },
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', dirFd],
        });
        trackProcess(child.pid);
        let stdout = '';
        let control = '';
        child.stdout?.on('data', (d: Buffer) => {
          stdout += d.toString('utf8');
        });
        const ctrl = child.stdio[3];
        ctrl?.on('data', (d: Buffer) => {
          control += d.toString('utf8');
        });
        // The close of the child waits for stdout and stderr, and not for a channel of our own.
        const [code] = await Promise.all([
          new Promise<number | null>((resolve) =>
            child.once('close', (exitCode) => resolve(exitCode)),
          ),
          new Promise<void>((resolve) => ctrl?.once('end', resolve)),
        ]);
        expect(code).toBe(0);
        expect(JSON.parse(control.trim())).toMatchObject({ kind: 'started' });
        expect(stdout).toContain(workDir);
        if (LINUX) expect(stdout).toContain('FD4_CLOSED');
      } finally {
        closeSync(dirFd);
      }

      // Exit code mirroring (42).
      const exit42 = await runNativeCommand({
        executable: '/bin/sh',
        args: ['-c', 'exit 42'],
        ownerLoss: 'terminate',
        timeoutMs: 5_000,
      });
      expect(exit42.exitCode).toBe(42);
      expect(exit42.signal).toBeNull();

      // Signal mirroring (child terminates itself with SIGUSR1 -> guard mirrors SIGUSR1).
      const sigMirrored = await runNativeCommand({
        executable: '/bin/sh',
        args: ['-c', 'kill -USR1 $$'],
        ownerLoss: 'terminate',
        timeoutMs: 5_000,
      });
      expect(sigMirrored.signal).toBe('SIGUSR1');
    });

    test('kills escaped descendants that changed pgid via setpgid when owner dies (SIGKILL), sparing neighbors', async () => {
      const guardPath = NATIVE_GUARD;
      expect(guardPath).toBeDefined();
      if (!guardPath) return;

      const escapedPidFile = join(root, 'escaped.pid');
      const childPidFile = join(root, 'child.pid');
      const leaderPidFile = join(root, 'leader.pid');
      trackPidFile(escapedPidFile);
      trackPidFile(childPidFile);

      const neighbor = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
      expect(neighbor.pid).toBeDefined();
      if (neighbor.pid === undefined) return;
      trackGroupLeader({ pid: neighbor.pid });

      // Owner script spawns a guarded command whose child spawns an escaped grandchild in its OWN pgid (setpgid),
      // but in the SAME session! Then we SIGKILL the owner and verify the C11 guard kills BOTH child and escaped grandchild.
      const childScript = join(root, 'spawn-escaped.py');
      writeFileSync(
        childScript,
        `import os, sys, time
open(${JSON.stringify(childPidFile)}, 'w').write(str(os.getpid()))
pid = os.fork()
if pid == 0:
    os.setpgid(0, 0)
    open(${JSON.stringify(escapedPidFile)}, 'w').write(str(os.getpid()))
    while True:
        time.sleep(10)
while True:
    time.sleep(10)
`,
      );

      const ownerScript = join(root, 'owner.ts');
      const processEntry = join(import.meta.dir, '../src/entrypoints/process.ts');
      writeFileSync(
        ownerScript,
        `import { writeFileSync } from 'node:fs';
import { runNativeCommand } from ${JSON.stringify(processEntry)};
await runNativeCommand({
  executable: '/usr/bin/python3',
  args: [${JSON.stringify(childScript)}],
  env: { PATH: '/usr/bin:/bin' },
  ownerLoss: 'terminate',
  timeoutMs: 60_000,
  onLeaderStarted: ({ pid }) => writeFileSync(${JSON.stringify(leaderPidFile)}, String(pid)),
});
`,
      );

      const owner = spawn(process.execPath, [ownerScript], {
        stdio: 'ignore',
        env: { ...process.env, [OWNER_LOSS_GUARD_ENV]: guardPath },
      });
      const ownerPid = owner.pid;
      expect(ownerPid).toBeDefined();
      if (ownerPid === undefined) return;
      trackProcess(ownerPid);

      const readPid = (file: string): number | undefined => {
        try {
          const n = Number(readFileSync(file, 'utf8').trim());
          return Number.isSafeInteger(n) && n > 0 ? n : undefined;
        } catch {
          return undefined;
        }
      };

      const leaderPid = await observe(() => readPid(leaderPidFile), 'guard leader pid');
      trackGroupLeader({ pid: leaderPid });
      const childPid = await observe(() => readPid(childPidFile), 'child pid');
      const escapedPid = await observe(() => readPid(escapedPidFile), 'escaped pgid pid');
      trackGroupLeader({ pid: escapedPid });

      expect(processAlive(childPid)).toBe(true);
      expect(processAlive(escapedPid)).toBe(true);

      // SIGKILL the owner: fd 3 closes -> C11 guard detects POLLHUP/EOF -> SIGSTOP fixed-point + SIGKILL escaped + SIGKILL group.
      process.kill(ownerPid, 'SIGKILL');
      await until(
        () =>
          !processAlive(ownerPid) &&
          !processAlive(leaderPid) &&
          !processAlive(childPid) &&
          !processAlive(escapedPid),
        'C11 guard termination of child and escaped-pgid grandchild',
      );
      expect(processAlive(neighbor.pid)).toBe(true);
    }, 20_000);

    test('detects owner loss strictly via fd 3 EOF/POLLHUP, not PR_SET_PDEATHSIG on subthread exit', async () => {
      const guardPath = NATIVE_GUARD;
      expect(guardPath).toBeDefined();
      if (!guardPath) return;

      // Spawn the guard from a worker thread that exits immediately while the main thread
      // keeps the control socket open. PR_SET_PDEATHSIG would falsely kill the child when the
      // spawning thread exits; fd 3 EOF/POLLHUP keeps the child alive until fd 3 closes.
      const script = join(root, 'subthread-owner.py');
      writeFileSync(
        script,
        `import json, os, socket, threading, time
s1, s2 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
holder = {}
def spawn_on_worker():
    env = {'__STITCHKIT_CARRIES': '', '__STITCHKIT_CARRIED_PATH': '/usr/bin:/bin'}
    s1_fd, s2_fd = s1.fileno(), s2.fileno()
    actions = [(os.POSIX_SPAWN_CLOSE, s1_fd)]
    if s2_fd != 3:
        actions.append((os.POSIX_SPAWN_DUP2, s2_fd, 3))
        actions.append((os.POSIX_SPAWN_CLOSE, s2_fd))
    holder['guard_pid'] = os.posix_spawn(
        ${JSON.stringify(guardPath)},
        [${JSON.stringify(guardPath)}, ${JSON.stringify(OWNER_LOSS_GUARD_FLAG)}, 'group', '/bin/sleep', '30'],
        env,
        file_actions=actions,
        setsid=True,
    )
t = threading.Thread(target=spawn_on_worker)
t.start()
t.join()  # Spawning subthread has now exited!
s2.close()
line = b''
while not line.endswith(b'\\n'):
    chunk = s1.recv(256)
    if not chunk:
        break
    line += chunk
msg = json.loads(line.decode('utf8').strip())
child_pid = msg['pid']
def is_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    try:
        stat = open(f'/proc/{pid}/stat').read()
        return stat.rsplit(')', 1)[1].split()[0] != 'Z'
    except FileNotFoundError:
        return False
time.sleep(0.25)
alive_after_thread_exit = is_alive(child_pid)
s1.close()  # Closing fd 3 triggers owner-loss cleanup!
os.waitpid(holder['guard_pid'], 0)
deadline = time.time() + 5.0
while time.time() < deadline:
    if not is_alive(child_pid):
        break
    time.sleep(0.02)
alive_after_close = is_alive(child_pid)
print(json.dumps({'afterThreadExit': alive_after_thread_exit, 'afterClose': alive_after_close}))
`,
      );

      const res = spawnSync('/usr/bin/python3', [script], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(res.status, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout.trim())).toEqual({
        afterThreadExit: true,
        afterClose: false,
      });
    }, 15_000);

    test('resolves sibling <program>-guard and standalone STITCHKIT_SERVICE_PROGRAMS-guard without requiring matching inode, and serviceProgramsIn links sibling guard', async () => {
      const guardPath = NATIVE_GUARD;
      expect(guardPath).toBeDefined();
      if (!guardPath) return;

      const fakeApp = join(root, 'stitchmux');
      const siblingGuard = join(root, 'stitchmux-guard');
      writeFileSync(fakeApp, '#!/bin/sh\nexit 0\n');
      chmodSync(fakeApp, 0o755);
      copyFileSync(guardPath, siblingGuard);
      chmodSync(siblingGuard, 0o755);

      // Sibling <execPath>-guard is resolved with different inode.
      expect(statSync(fakeApp).ino).not.toBe(statSync(siblingGuard).ino);
      expect(resolveNativeOwnerLossGuard({ execPath: fakeApp, env: {} })).toBe(
        siblingGuard,
      );

      // Foreign large or non-guard file copied to ${programs}-guard is rejected.
      const foreignDir = join(root, 'foreign');
      mkdirSync(foreignDir, { recursive: true });
      const fakeService = join(foreignDir, 'app');
      const foreignGuard = join(foreignDir, 'svc-guard');
      writeFileSync(fakeService, '#!/bin/sh\nexit 0\n');
      writeFileSync(foreignGuard, '#!/bin/sh\necho not-a-guard\n');
      chmodSync(fakeService, 0o755);
      chmodSync(foreignGuard, 0o755);
      expect(
        resolveNativeOwnerLossGuard({
          execPath: fakeService,
          entry: '/$bunfs/root/app',
          env: { [SERVICE_PROGRAMS_VARIABLE]: join(foreignDir, 'svc') },
        }),
      ).toBeUndefined();

      // Standalone native C11 guard at ${programs}-guard IS accepted without matching inode!
      copyFileSync(guardPath, foreignGuard);
      chmodSync(foreignGuard, 0o755);
      expect(
        resolveNativeOwnerLossGuard({
          execPath: fakeService,
          entry: '/$bunfs/root/app',
          env: { [SERVICE_PROGRAMS_VARIABLE]: join(foreignDir, 'svc') },
        }),
      ).toBe(foreignGuard);

      // serviceProgramsIn automatically links sibling <source>-guard for the guard role.
      const programsDir = join(root, 'stitchmux.programs');
      const programs = serviceProgramsIn({
        directory: programsDir,
        invalid: (msg) => new Error(msg),
        processes: { product: 'stitchmux', role: 'service', helpers: ['watcher'] },
      });
      const placed = await programs.place(fakeApp);
      expect(placed.state).toBe('changed');
      expect(await programs.areOf(fakeApp)).toBe(true);
      expect(statSync(join(programsDir, 'stitchmux-service')).ino).toBe(
        statSync(fakeApp).ino,
      );
      expect(statSync(join(programsDir, 'stitchmux-guard')).ino).toBe(
        statSync(siblingGuard).ino,
      );
    });
  },
);
