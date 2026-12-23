/** `loopbackPeerOf` against real connections of real programs, then the tables it reads. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type LoopbackPeer, loopbackPeerOf } from '../src/entrypoints/server';
import { isClientSocket } from '../src/internal/loopback-peer-darwin';
import { newestFirst, socketInodes } from '../src/internal/loopback-peer-linux';
import {
  findHolder,
  loopbackBytes,
  type ProcessTable,
} from '../src/internal/loopback-peer-search';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';
import { until } from './support/until';

reapAfterEachTest();

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

/** A server that keeps each connection and answers who opened it. */
async function listen(hostname = '127.0.0.1') {
  const accepted: Socket[] = [];
  const server = createServer((socket) => {
    accepted.push(socket);
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, hostname, resolve));
  cleanups.push(() => {
    for (const socket of accepted) socket.destroy();
    server.close();
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const connection = async (at = 0) => {
    await until(() => accepted.length > at, 'an accepted connection');
    const { remoteAddress = '', remotePort = 0 } = accepted[at] ?? {};
    return { address: remoteAddress, port: remotePort, serverPort: port };
  };
  return { port, connection };
}

describe('loopbackPeerOf', () => {
  test('names the program behind a request to createServer', async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'sk-loopback-')));
    let peer: LoopbackPeer | undefined;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, { requestIP, port = 0 }) {
        const from = requestIP.call(server, request);
        peer = from ? loopbackPeerOf({ ...from, serverPort: port }) : undefined;
        return new Response('ok');
      },
    });
    cleanups.push(() => {
      void server.stop(true);
      rmSync(directory, { recursive: true });
    });
    const curl = Bun.spawn(['curl', '-s', String(server.url)], {
      cwd: directory,
      stdout: 'pipe',
    });
    trackProcess(curl.pid);
    expect(await new Response(curl.stdout).text()).toBe('ok');
    expect(peer).toEqual({
      pid: curl.pid,
      executable: realpathSync(Bun.which('curl') ?? ''),
      name: 'curl',
      workingDirectory: directory,
    });
  });

  test('names the caller and not the server, also when both are one process', async () => {
    for (const hostname of ['127.0.0.1', '::1', '::']) {
      const { port, connection } = await listen(hostname);
      const client = connect(port, hostname === '::' ? '127.0.0.1' : hostname);
      cleanups.push(() => client.destroy());
      const seen = await connection();
      expect(loopbackPeerOf(seen)).toMatchObject({
        pid: process.pid,
        executable: realpathSync(process.execPath),
        workingDirectory: realpathSync(process.cwd()),
      });
      // The server's end of the same connection is not looked for.
      expect(
        loopbackPeerOf({ ...seen, port: seen.serverPort, serverPort: seen.port + 1 }),
      ).toBeUndefined();
    }
  });

  test('tells two programs with a connection each apart', async () => {
    const { port, connection } = await listen();
    const dial = () => {
      const url = `http://127.0.0.1:${port}/`;
      const curl = Bun.spawn(['curl', '-s', '-m', '30', url], { stdout: 'ignore' });
      trackProcess(curl.pid);
      return curl;
    };
    const one = dial();
    const first = await connection(0);
    const two = dial();
    const second = await connection(1);
    expect(loopbackPeerOf(first)?.pid).toBe(one.pid);
    expect(loopbackPeerOf(second)?.pid).toBe(two.pid);

    one.kill();
    await one.exited;
    expect(loopbackPeerOf(first)).toBeUndefined();
    expect(loopbackPeerOf(second)?.pid).toBe(two.pid);
  });

  test('does not name a caller from elsewhere or a connection that is not there', async () => {
    const { port, connection } = await listen();
    const client = connect(port, '127.0.0.1');
    cleanups.push(() => client.destroy());
    const seen = await connection();
    expect(loopbackPeerOf(seen)).toBeDefined();
    for (const wrong of [
      { address: '192.168.1.20' },
      { address: '127.0.0.1.example' },
      { address: '' },
      { address: '::1' },
      { address: '127.0.0.2' },
      { port: 0 },
      { port: 65_536 },
      { serverPort: seen.serverPort + 1 },
    ])
      expect(loopbackPeerOf({ ...seen, ...wrong })).toBeUndefined();
    const closed = new Promise((resolve) => client.once('close', resolve));
    client.destroy();
    await closed;
    expect(loopbackPeerOf(seen)).toBeUndefined();
  });
});

describe('the search over a table of processes', () => {
  const nothing = { executable: null, name: null, workingDirectory: null };
  function table(
    holders: number[],
    parents: Record<number, number> = {},
  ): ProcessTable & { asked: number[] } {
    const asked: number[] = [];
    return {
      asked,
      processes: () => [40, 30, 20, 10],
      holds(pid) {
        asked.push(pid);
        return holders.includes(pid);
      },
      parentOf: (pid) => parents[pid],
      describe: () => nothing,
    };
  }

  test('names the process that opened the socket, not a child that inherited it', () => {
    expect(findHolder(table([40, 30, 20], { 40: 30, 30: 20, 20: 10 }))?.pid).toBe(20);
    expect(findHolder(table([40], { 40: 30 }))?.pid).toBe(40);
  });

  test('names nobody when no visible process holds it', () => {
    expect(findHolder(table([]))).toBeUndefined();
  });

  test('looks at the known callers first and still asks the system about them', () => {
    const known = table([20]);
    expect(findHolder(known, [20])?.pid).toBe(20);
    expect(known.asked).toEqual([20, 20]);
    expect(findHolder(table([40]), [20])?.pid).toBe(40);
  });

  test('names nobody when the process ended while it was read', () => {
    let left = 1;
    const ending = { ...table([]), holds: (pid: number) => pid === 40 && left-- > 0 };
    expect(findHolder(ending)).toBeUndefined();
  });
});

describe('the table of Linux', () => {
  const head =
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  const row = (local: string, remote: string, inode: number) =>
    `   0: ${local} ${remote} 01 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0`;
  const client = { address: [127, 0, 0, 1], port: 0xc350, serverPort: 0x0bd9 };

  test('gives the inode of the client’s end alone', () => {
    const rows = [
      head,
      row('0100007F:0BD9', '0100007F:C350', 1),
      row('0100007F:C350', '0100007F:0BD9', 2),
      row('0100007F:C350', '0100007F:0BDA', 3),
      row('0200007F:C350', '0100007F:0BD9', 4),
    ].join('\n');
    expect(socketInodes(rows, client)).toEqual(['2']);
  });

  test('begins with the process started last, also after the numbers began again', () => {
    expect(newestFirst([1, 700, 12, 900, 15], 15)).toEqual([15, 12, 1, 900, 700]);
  });

  test('reads IPv6, an IPv4 address inside it, and skips a closed connection', () => {
    const mapped = '0000000000000000FFFF00000100007F';
    const own = '00000000000000000000000001000000';
    const rows = [
      head,
      row(`${mapped}:C350`, `${mapped}:0BD9`, 5),
      row(`${own}:C350`, `${own}:0BD9`, 6),
      row('0100007F:C350', '0100007F:0BD9', 0),
    ].join('\n');
    expect(socketInodes(rows, client)).toEqual(['5']);
    const six = { ...client, address: loopbackBytes('::1') ?? [] };
    expect(socketInodes(rows, six)).toEqual(['6']);
  });
});

test('the structure of macOS is read at the places of <sys/proc_info.h>', () => {
  const client = { address: [127, 0, 0, 1], port: 50_000, serverPort: 3_033 };
  const bytes = (change: (view: DataView) => void = () => undefined) => {
    const view = new DataView(new ArrayBuffer(792));
    view.setInt32(256, 2, true);
    view.setUint16(264, client.serverPort);
    view.setUint16(268, client.port);
    view.setUint8(288, 1);
    view.setUint8(324, 127);
    view.setUint8(327, 1);
    change(view);
    return view;
  };
  expect(isClientSocket(bytes(), client)).toBe(true);
  for (const change of [
    (view: DataView) => view.setInt32(256, 1, true),
    (view: DataView) => view.setUint16(264, 3_034),
    (view: DataView) => view.setUint16(268, 50_001),
    (view: DataView) => view.setUint8(288, 2),
    (view: DataView) => view.setUint8(327, 2),
  ])
    expect(isClientSocket(bytes(change), client)).toBe(false);
  const six = bytes((view) => {
    view.setUint8(288, 2);
    view.setUint32(324, 1);
  });
  expect(isClientSocket(six, { ...client, address: loopbackBytes('::1') ?? [] })).toBe(
    true,
  );
});
