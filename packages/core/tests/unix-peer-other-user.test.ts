/**
 * A caller that is a program of another user. It needs somebody to be: `nobody` through a `sudo`
 * that asks for no password, which a machine of GitHub has.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { implement, serveNode, type UnixPeer, unixPeerOf } from '../src/entrypoints/node';
import { verifyPeerApp } from '../src/entrypoints/service-host/macos';
import { currentPidVersion } from '../src/internal/process-version';
import { parseCodesignDetails } from '../src/service-host/macos/codesign-verify';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';
import { until } from './support/until';

reapAfterEachTest();
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const run = (command: string, ...args: string[]) =>
  spawnSync(command, args, { encoding: 'utf8', timeout: 20_000 });
const asNobody = ['-n', '-u', 'nobody'];
const canBeNobody = run('sudo', ...asNobody, 'true').status === 0;
const onMac = process.platform === 'darwin';

const contract = defineContract(
  { prefix: 'home' },
  {
    check: {
      method: 'GET',
      path: '/check',
      desc: 'Check the caller',
      output: z.string(),
    },
  },
);

/** A service of this user whose socket another one may reach. */
async function serve(check: (peer: UnixPeer) => Promise<string>, allowedUids?: number[]) {
  // The temporary directory of a Mac is closed to other users.
  const directory = mkdtempSync('/tmp/sk-user-');
  chmodSync(directory, 0o755);
  cleanups.push(() => rmSync(directory, { recursive: true }));
  const path = join(directory, 'home.sock');
  const server = await serveNode({
    unix: { path, mode: 0o666, ...(allowedUids && { allowedUids }) },
    services: [
      implement(contract, {
        check: async (ctx) => {
          const peer = unixPeerOf(ctx);
          return peer ? check(peer) : 'nobody knows';
        },
      }),
    ],
  });
  cleanups.push(() => server.shutdown({ gracePeriodMs: 100 }));
  return { directory, path };
}

async function ask(...command: string[]): Promise<{ code: number; answer: string }> {
  const child = Bun.spawn(['sudo', ...asNobody, ...command], {
    cwd: '/',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  trackProcess(child.pid);
  const answer = await new Response(child.stdout).text();
  return { code: await child.exited, answer };
}
const curlTo = (path: string) => [
  'curl',
  '-sS',
  '--unix-socket',
  path,
  'http://service/home/check',
];

describe.skipIf(!canBeNobody)('a caller of another user', () => {
  const nobody = Number(run('id', '-u', 'nobody').stdout) >>> 0;

  test('is named by its user, and by its program where the system shows it', async () => {
    const { path } = await serve(async (peer) => {
      expect(peer.pidVersion).toBe(onMac ? (currentPidVersion(peer.pid) ?? -1) : null);
      return `${peer.uid} ${peer.executable?.split('/').at(-1)}`;
    });
    const { answer } = await ask(...curlTo(path));
    expect(answer).toStartWith(`"${nobody} `);
    if (onMac) expect(answer).toBe(`"${nobody} curl"`);
  });

  test('is served or hung up on by its user, whatever the file allows', async () => {
    const own = process.getuid?.() ?? 0;
    const invited = await serve(async () => 'served', [nobody]);
    expect((await ask(...curlTo(invited.path))).answer).toBe('"served"');
    const closed = await serve(async () => 'served', [own]);
    const refused = await ask(...curlTo(closed.path));
    expect(refused).toMatchObject({ answer: '' });
    expect(refused.code).not.toBe(0);
  });

  test.if(onMac)(
    'is checked by its signature: the signed program passes, another one does not',
    async () => {
      // The one program here with a Developer ID: Bun itself, in a place that user may read.
      const { identifier, teamIdentifier } = parseCodesignDetails(
        run('/usr/bin/codesign', '-dvvv', process.execPath).stderr,
      );
      const { directory, path } = await serve(async (peer) =>
        verifyPeerApp(peer, {
          bundleIdentifier: identifier ?? '',
          teamIdentifier: teamIdentifier ?? '',
        }).then(
          (app) => `is ${app.identifier}`,
          () => 'is a stranger',
        ),
      );
      const program = join(directory, 'signed-program');
      copyFileSync(process.execPath, program);
      chmodSync(program, 0o755);
      const call = `const r = await fetch('http://service/home/check', { unix: ${JSON.stringify(path)} }); console.log(await r.text())`;
      const signed = await ask(program, '-e', call);
      expect(signed.answer.trim()).toBe(`"is ${identifier}"`);
      expect((await ask(...curlTo(path))).answer).toBe('"is a stranger"');
    },
    60_000,
  );
});

test.if(onMac)(
  'a process gets another number when it starts another program',
  async () => {
    const child = Bun.spawn(['/bin/sh', '-c', 'read line; exec /bin/sleep 30'], {
      stdin: 'pipe',
    });
    trackProcess(child.pid);
    const before = currentPidVersion(child.pid);
    expect(before).toBeNumber();
    expect(currentPidVersion(child.pid)).toBe(before);
    child.stdin.write('go\n');
    child.stdin.end();
    await until(() => currentPidVersion(child.pid) !== before, 'the other program');
    expect(currentPidVersion(child.pid)).toBeNumber();
    child.kill();
    await child.exited;
  },
);
