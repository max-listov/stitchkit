/**
 * `serveNode({ unix })`: the HTTP server of the runtime behind a socket this process accepts
 * itself, so the kernel can say who is on the other end of each connection.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import {
  createUnixClientTransport,
  implement,
  type NodeServerHandle,
  serveNode,
  type UnixPeer,
  unixPeerOf,
} from '../src/entrypoints/node';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';
import { until } from './support/until';

reapAfterEachTest();

const directories: string[] = [];
const servers: NodeServerHandle[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => server.shutdown({ gracePeriodMs: 100 })),
  );
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const PeerSchema = z
  .object({
    pid: z.number(),
    uid: z.number(),
    pidVersion: z.number().nullable(),
    executable: z.string().nullable(),
    name: z.string().nullable(),
  })
  .nullable();
const contract = defineContract(
  { prefix: 'home' },
  {
    peer: { method: 'GET', path: '/peer', desc: 'Who is calling', output: PeerSchema },
    size: {
      method: 'POST',
      path: '/size',
      desc: 'Length of a text',
      input: z.object({ text: z.string() }),
      output: z.number(),
    },
    ticks: {
      method: 'GET',
      path: '/ticks',
      desc: 'Numbers until the caller leaves',
      stream: { item: z.number() },
    },
  },
);

function directory(): string {
  const created = mkdtempSync(join(tmpdir(), 'sk-peer-'));
  directories.push(created);
  return created;
}

async function serve(
  path = join(directory(), 'home.sock'),
  allowedUids?: readonly number[],
) {
  const left: number[] = [];
  let gate = Promise.withResolvers<void>();
  gate.resolve();
  const server = await serveNode({
    unix: { path, mode: 0o600, ...(allowedUids && { allowedUids }) },
    services: [
      implement(contract, {
        peer: async (ctx) => {
          await gate.promise;
          return unixPeerOf(ctx) ?? null;
        },
        size: ({ input }) => input.text.length,
        async *ticks() {
          let tick = 0;
          try {
            for (;;) {
              yield tick++;
              await Bun.sleep(2);
            }
          } finally {
            left.push(tick);
          }
        },
      }),
    ],
  });
  servers.push(server);
  return {
    path,
    server,
    left,
    hold() {
      gate = Promise.withResolvers<void>();
      return gate.resolve;
    },
  };
}

/** Asks from a process of its own and returns its ID with what the service saw. */
async function askAs(
  executable: string,
  args: readonly string[],
): Promise<{ pid: number; seen: UnixPeer | null }> {
  const child = Bun.spawn([executable, ...args], { stdout: 'pipe', stderr: 'pipe' });
  trackProcess(child.pid);
  const answer = await new Response(child.stdout).text();
  if ((await child.exited) !== 0)
    throw new Error(await new Response(child.stderr).text());
  return { pid: child.pid, seen: PeerSchema.parse(JSON.parse(answer)) };
}

const curl = Bun.which('curl') ?? '/usr/bin/curl';
const curlTo = (path: string, ...more: string[]) => [
  '-sS',
  '--unix-socket',
  path,
  ...more,
  'http://service/home/peer',
];

describe('the process on the other end', () => {
  test('is named by its ID, its user and the file it runs', async () => {
    const { path } = await serve();
    const { pid, seen } = await askAs(curl, curlTo(path));
    expect(seen?.pid).toBe(pid);
    expect(seen?.uid).toBe(process.getuid?.());
    expect(typeof seen?.pidVersion).toBe(
      process.platform === 'darwin' ? 'number' : 'object',
    );
    expect(seen?.executable && statSync(seen.executable).ino).toBe(statSync(curl).ino);
  });

  test('cannot name itself: no header reaches the answer', async () => {
    const { path } = await serve();
    const { pid, seen } = await askAs(
      curl,
      curlTo(path, '-H', 'x-peer-pid: 1', '-H', 'unix-peer: {"pid":1}'),
    );
    expect(seen?.pid).toBe(pid);
  });

  test('a copy of a program is the copy, not the original', async () => {
    const { path } = await serve();
    const copy = join(directory(), 'owner-app');
    copyFileSync(curl, copy);
    chmodSync(copy, 0o755);
    const { seen } = await askAs(copy, curlTo(path));
    expect(seen?.name).toBe('owner-app');
    // The kernel names the place, and the temporary directory of a Mac is behind a link.
    expect(seen?.executable).toBe(realpathSync(copy));
  });

  test('a file with two names is told by the one that was started', async () => {
    const { path } = await serve();
    const root = directory();
    const service = join(root, 'home-service');
    const watcher = join(root, 'home-watcher');
    copyFileSync(curl, service);
    chmodSync(service, 0o755);
    linkSync(service, watcher);
    for (const program of [service, watcher]) {
      const { seen } = await askAs(program, curlTo(path));
      expect(seen?.name).toBe(basename(program));
    }
  });

  test('programs that call at once are each named', async () => {
    const { path } = await serve();
    const asked = await Promise.all(
      Array.from({ length: 12 }, () => askAs(curl, curlTo(path))),
    );
    expect(new Set(asked.map((one) => one.pid)).size).toBe(12);
    for (const { pid, seen } of asked) expect(seen?.pid).toBe(pid);
  });

  test('every request of one connection has the same peer', async () => {
    const { path } = await serve();
    const transport = createUnixClientTransport({ socketPath: path });
    for (let index = 0; index < 3; index += 1) {
      const answer = await transport.fetch('http://service/home/peer');
      expect(PeerSchema.parse(await answer.json())?.pid).toBe(process.pid);
    }
    await transport.close();
  });

  test('of a user who is not allowed is hung up on without an answer', async () => {
    const me = process.getuid?.() ?? 0;
    const open = await serve(undefined, [me + 1, me]);
    expect((await askAs(curl, curlTo(open.path))).seen?.uid).toBe(me);
    const closed = await serve(undefined, [me + 1]);
    await expect(askAs(curl, curlTo(closed.path))).rejects.toThrow('curl: (');
    expect(closed.server.status.pendingRequests).toBe(0);
    await expect(serve(undefined, [-1])).rejects.toThrow('no user ID');
  });

  test('is unknown for a request that did not come over the socket', () => {
    expect(unixPeerOf({ req: new Request('http://home/') })).toBeUndefined();
  });
});

describe('HTTP over the accepted connection', () => {
  test('a large body arrives whole and requests may be pipelined', async () => {
    const { path } = await serve();
    const transport = createUnixClientTransport({ socketPath: path });
    const answer = await transport.fetch('http://service/home/size', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(900_000) }),
    });
    expect(await answer.json()).toBe(900_000);
    await transport.close();

    const socket = connect(path);
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk;
    });
    const head = 'GET /home/peer HTTP/1.1\r\nhost: home\r\n\r\n';
    socket.write(head + head);
    await until(() => text.split('HTTP/1.1 200').length === 3, 'both answers');
    socket.destroy();
  });

  test('bytes that are not HTTP are refused and the next caller is served', async () => {
    const { path } = await serve();
    const socket = connect(path);
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk;
    });
    socket.write('not http\r\n\r\n');
    await until(() => text.startsWith('HTTP/1.1 400') || socket.destroyed, 'the refusal');
    socket.destroy();
    expect((await askAs(curl, curlTo(path))).seen).not.toBeNull();
  });

  test('a stream ends in the service when its reader leaves', async () => {
    const { path, left } = await serve();
    const transport = createUnixClientTransport({
      socketPath: path,
      responseBodyMode: 'streaming',
    });
    const controller = new AbortController();
    const answer = await transport.fetch('http://service/home/ticks', {
      signal: controller.signal,
    });
    const reader = answer.body?.getReader();
    await reader?.read();
    controller.abort();
    await until(() => left.length === 1, 'the generator to be closed');
    await transport.close();
  });
});

describe('the socket file and the shutdown', () => {
  test('the file is private from birth and gone after the shutdown', async () => {
    const { path, server } = await serve();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(server.url).toBe(`unix://${path}`);
    expect((await server.shutdown()).outcome).toBe('clean');
    expect(existsSync(path)).toBe(false);
  });

  test('a stop waits for the request in flight and not for an idle connection', async () => {
    const { path, server, hold } = await serve();
    const idle = connect(path);
    await new Promise<void>((done) => idle.once('connect', () => done()));
    const release = hold();
    const asked = askAs(curl, curlTo(path));
    await until(() => server.status.pendingRequests === 1, 'the request');
    const stopped = server.shutdown({ gracePeriodMs: 5_000 });
    release();
    expect((await asked).seen).not.toBeNull();
    expect((await stopped).outcome).toBe('clean');
    idle.destroy();
  });

  test('an endless stream is ended by the stop, not waited for', async () => {
    const { path, server, left } = await serve();
    const child = Bun.spawn(
      [curl, '-sN', '--unix-socket', path, 'http://service/home/ticks'],
      {
        stdout: 'ignore',
      },
    );
    trackProcess(child.pid);
    await until(() => server.status.pendingRequests === 1, 'the stream');
    expect((await server.shutdown({ gracePeriodMs: 5_000 })).outcome).toBe('clean');
    expect(left).toHaveLength(1);
    await child.exited;
    expect(existsSync(path)).toBe(false);
  });

  test('a request that never answers is cut at the deadline', async () => {
    const { path, server, hold } = await serve();
    const release = hold();
    const socket = connect(path);
    socket.write('GET /home/peer HTTP/1.1\r\nhost: home\r\n\r\n');
    await until(() => server.status.pendingRequests === 1, 'the request');
    const closed = new Promise<void>((done) => socket.once('close', () => done()));
    expect((await server.shutdown({ gracePeriodMs: 20 })).outcome).toBe('forced');
    await closed;
    expect(existsSync(path)).toBe(false);
    release();
  });

  test('a file left by a killed process is replaced, a live one is refused', async () => {
    const path = join(directory(), 'home.sock');
    const holder = Bun.spawn(
      [process.execPath, resolve(import.meta.dir, 'fixtures/unix-socket-holder.ts')],
      { stdout: 'ignore', env: { ...process.env, STITCHKIT_TEST_UNIX_PATH: path } },
    );
    trackProcess(holder.pid);
    await until(() => existsSync(path), 'the other listener');
    await expect(serve(path)).rejects.toThrow('already in use by a live listener');
    holder.kill('SIGKILL');
    await holder.exited;
    expect(existsSync(path)).toBe(true);
    await serve(path);
    expect((await askAs(curl, curlTo(path))).seen).not.toBeNull();
  });

  test('a TCP port or a Socket.IO server beside the socket is refused', async () => {
    const unix = join(directory(), 'home.sock');
    await expect(serveNode({ services: [], unix, port: 0 })).rejects.toThrow(
      'mutually exclusive',
    );
  });
});
