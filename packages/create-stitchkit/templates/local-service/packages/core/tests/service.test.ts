import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppClient, ownerContract, statePaths } from '@app/shared';
import { createClient } from 'stitchkit';
import { createUnixClientTransport } from 'stitchkit/server';
import { EnvSchema } from '../src/env';
import { serve } from '../src/serve';

let directory: string;
let service: Awaited<ReturnType<typeof serve>>;
const closing: (() => unknown)[] = [];

const start = async () => {
  service = await serve(EnvSchema.parse({ STATE_DIR: directory, LOG_LEVEL: 'error' }));
};
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'service-'));
  await start();
});
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  await service.stop();
  rmSync(directory, { recursive: true });
});

function program(name: string, control = false) {
  const connection = createAppClient({
    name,
    stateDirectory: directory,
    policy: { control },
  });
  closing.push(connection.close);
  return connection;
}

function owner() {
  const transport = createUnixClientTransport({
    socketPath: statePaths(directory).ownerSocket,
  });
  closing.push(transport.close);
  return createClient(ownerContract, { baseUrl: 'http://owner', fetch: transport.fetch });
}

/** The program `panel`, allowed by the owner to switch. */
async function allowedPanel() {
  const panel = program('panel', true);
  // The first call connects it and asks the owner.
  await panel.service.list();
  const [question] = (await owner().overview()).questions;
  await owner().allow({ id: question?.id ?? '' });
  return panel;
}

test('a program looks at once and switches only after the owner has allowed it', async () => {
  const { service: panel } = program('panel', true);
  expect(await panel.list()).toEqual({ switches: {} });
  await expect(panel.set({ name: 'desk', on: true })).rejects.toMatchObject({
    code: 'CONTROL_NOT_ALLOWED',
  });
  const { questions } = await owner().overview();
  expect(questions).toMatchObject([{ program: 'panel', policy: { control: true } }]);
  await owner().allow({ id: questions[0]?.id ?? '' });
  expect(await panel.set({ name: 'desk', on: true })).toEqual({ name: 'desk', on: true });
  expect(await panel.list()).toEqual({ switches: { desk: true } });
});

test('the client opens nothing before its first call', async () => {
  const before = readdirSync(directory).sort();
  const { service: panel } = program('Wall panel, 1st floor');
  await Bun.sleep(20);
  expect(readdirSync(directory).sort()).toEqual(before);
  expect((await panel.me()).name).toBe('Wall panel, 1st floor');
});

test('another program sees a change, also after the service has started again', async () => {
  const panel = await allowedPanel();
  const phone = program('phone');
  const live = phone.follow();
  closing.push(() => live.close());
  expect(await live.ready()).toEqual({ switches: {} });
  const seen = Promise.withResolvers<void>();
  live.subscribe(() => {
    if (live.getSnapshot().state?.switches.desk) seen.resolve();
  });
  await panel.service.set({ name: 'desk', on: true });
  await seen.promise;

  await service.stop();
  await start();
  expect(await live.ready()).toEqual({ switches: { desk: true } });
});

test('a repeated command runs once, and one ID cannot stand for two commands', async () => {
  const { service: panel } = await allowedPanel();
  const command = { requestId: 'one', name: 'desk', on: true };
  await panel.set(command);
  await panel.set({ name: 'desk', on: false });
  await panel.set(command);
  expect(await panel.list()).toEqual({ switches: { desk: false } });
  await expect(panel.set({ ...command, on: false })).rejects.toMatchObject({
    code: 'REQUEST_ID_REUSED',
  });
});

test('the journal says who did what, refusals included', async () => {
  const { service: panel } = program('panel');
  await panel.set({ name: 'desk', on: true }).catch(() => undefined);
  const { entries, total } = await owner().activity({});
  expect(total).toBe(1);
  expect(entries[0]).toMatchObject({
    program: 'panel',
    operation: 'set',
    target: 'desk',
    outcome: 'rejected',
    code: 'CONTROL_NOT_ALLOWED',
  });
});

test('a command goes through the SDK once, and a refusal is told', async () => {
  const phone = program('phone');
  await expect(phone.set({ name: 'desk', on: true })).rejects.toMatchObject({
    code: 'CONTROL_NOT_ALLOWED',
  });
  const panel = await allowedPanel();
  expect(await panel.set({ name: 'desk', on: true })).toMatchObject({
    state: 'answered',
    answer: { name: 'desk', on: true },
  });
});

test('a program that is revoked while it reads sees no further change', async () => {
  const phone = program('phone');
  const live = phone.follow();
  closing.push(() => live.close());
  await live.ready();
  const closed = Promise.withResolvers<void>();
  live.subscribe(() => {
    if (live.getSnapshot().phase === 'closed') closed.resolve();
  });
  await owner().revoke({ id: (await phone.service.me()).id });
  await closed.promise;
  await expect(live.ready()).rejects.toMatchObject({ code: 'CLIENT_KEY_REVOKED' });
});

test('a revoked program is refused', async () => {
  const { service: panel } = program('panel');
  await owner().revoke({ id: (await panel.me()).id });
  await expect(panel.list()).rejects.toMatchObject({ code: 'CLIENT_KEY_REVOKED' });
});

test('with a Team ID only the signed app is the owner', async () => {
  await service.stop();
  service = await serve(
    EnvSchema.parse({
      STATE_DIR: directory,
      LOG_LEVEL: 'error',
      OWNER_TEAM_ID: 'A1B2C3D4E5',
    }),
  );
  await expect(owner().overview()).rejects.toMatchObject({ code: 'OWNER_APP_REQUIRED' });
});

describe('the command line', () => {
  async function run(...args: string[]) {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args, '--json'],
      { env: { ...Bun.env, STATE_DIR: directory }, stdout: 'pipe', stderr: 'pipe' },
    );
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { out, err, code: await child.exited };
  }

  test('calls the same operations, and the owner decides about it too', async () => {
    expect((await run('list_switches')).out).toContain('"switches":{}');
    expect((await run('set_switch', '--name', 'desk', '--on')).err).toContain(
      'CONTROL_NOT_ALLOWED',
    );
    const { questions } = await owner().overview();
    expect((await run('owner_allow', '--id', questions[0]?.id ?? '')).code).toBe(0);
    expect((await run('set_switch', '--name', 'desk', '--on')).code).toBe(0);
    expect((await run('list_switches')).out).toContain('"desk":true');
  });

  test('serves an agent the operations of a program and none of the owner', async () => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, '../src/cli.ts'), 'mcp'],
      {
        env: { ...Bun.env, STATE_DIR: directory },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'inherit',
      },
    );
    closing.push(() => child.kill());
    const send = (message: object) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
      child.stdin.flush();
    };
    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/list', params: {} });
    let text = '';
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      if (text.includes('"id":2')) break;
    }
    const names = [...text.matchAll(/"name":"([a-z_]+)"/g)].map(([, name]) => name);
    expect(names).toContain('set_switch');
    expect(names.filter((name) => name?.startsWith('owner_'))).toEqual([]);
  });
});
