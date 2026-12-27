import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import project from '../project.json';
import { settings } from '../server/env';

/** The server of the site as it runs for visitors, with a database of its own. */
const root = resolve(import.meta.dir, '..');
const folder = await mkdtemp(join(tmpdir(), 'site-form-'));
const running: Bun.Subprocess[] = [];
afterAll(async () => {
  for (const child of running) child.kill('SIGKILL');
  await rm(folder, { recursive: true, force: true });
});

/** A port that was free a moment ago. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response(),
  });
  const port = Number(probe.port);
  await probe.stop(true);
  return port;
}

function environment(more: Record<string, string>) {
  return { ...Bun.env, DATABASE_PATH: join(folder, 'site.sqlite'), ...more };
}

async function start(more: Record<string, string>) {
  const port = await freePort();
  const child = Bun.spawn(['bun', 'server/index.ts'], {
    cwd: root,
    env: environment({ ...more, PORT: String(port) }),
    stdout: 'ignore',
    stderr: 'inherit',
  });
  running.push(child);
  const site = `http://127.0.0.1:${port}`;
  for (let tries = 0; tries < 200; tries += 1) {
    if (await fetch(site).catch(() => undefined)) return { site, child };
    await Bun.sleep(50);
  }
  throw new Error('The server does not answer');
}

const inquiry = {
  name: 'Ada',
  contact: 'ada@example.com',
  message: 'Two tables',
  key: 'the-key-of-this-try',
};

function send(site: string, body: unknown, visitor = '203.0.113.7') {
  return fetch(`${site}/api/inquiries`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // What a visitor invents stands in front of what the web server writes.
      'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 250)}, ${visitor}`,
    },
    body: JSON.stringify(body),
  });
}

async function list(): Promise<string> {
  const child = Bun.spawn(['bun', 'server/list.ts'], {
    cwd: root,
    env: environment({}),
    stdout: 'pipe',
    stderr: 'inherit',
  });
  return await new Response(child.stdout).text();
}

async function untilListed(words: string): Promise<string> {
  for (let tries = 0; tries < 100; tries += 1) {
    const listed = await list();
    if (listed.includes(words)) return listed;
    await Bun.sleep(100);
  }
  throw new Error(`The list never said ${words}: ${await list()}`);
}

test('an inquiry is kept once, and its message goes out when the receiver is back', async () => {
  const port = await freePort();
  const receiver = { NOTIFY_URL: `http://127.0.0.1:${port}/new` };
  const first = await start(receiver);
  expect((await send(first.site, { ...inquiry, contact: '' })).status).toBe(400);
  // The second time is the same try again, after an answer that was lost.
  expect((await send(first.site, inquiry)).status).toBe(200);
  expect((await send(first.site, inquiry)).status).toBe(200);
  const listed = await untilListed('NOT SENT');
  expect(listed).toContain('Ada · ada@example.com');
  expect(listed).toContain('1 in all');

  const statuses: number[] = [];
  for (let tries = 0; tries < 6; tries += 1) {
    const sent = await send(
      first.site,
      { ...inquiry, key: `another-key-of-try-${tries}` },
      '203.0.113.9',
    );
    statuses.push(sent.status);
  }
  expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  first.child.kill('SIGTERM');
  await first.child.exited;

  const received: unknown[] = [];
  const mailbox = Bun.serve({
    port,
    hostname: '127.0.0.1',
    async fetch(request) {
      received.push(await request.json());
      return new Response('ok');
    },
  });
  const second = await start(receiver);
  for (let tries = 0; received.length < 6 && tries < 200; tries += 1) await Bun.sleep(50);
  expect(received).toHaveLength(6);
  expect(received[0]).toMatchObject({ name: 'Ada', message: 'Two tables' });
  second.child.kill('SIGTERM');
  await second.child.exited;
  await mailbox.stop(true);
}, 60_000);

test('project.json names every setting of the server', () => {
  const named = project.env.variables.map(({ name }) => name);
  expect(named.toSorted()).toEqual(Object.keys(settings).toSorted());
});
