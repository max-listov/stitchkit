/** What a program says of itself: which servers, whether a key is there, and never the key. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createCli,
  createCliProfileStore,
  defineStatusCommand,
  profileServers,
} from '../src/entrypoints/cli';
import {
  ProductBriefStatusSchema,
  type ProductServer,
} from '../src/entrypoints/products';
import { shaped } from './support/narrow';

const KEY = 'probe-key-7c1f4e';
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'status-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const profiles = () =>
  createCliProfileStore({
    directory,
    schema: z.object({ url: z.string(), key: z.string().optional() }),
  });
const servers = () =>
  profileServers(profiles(), { url: ({ url }) => url, key: ({ key }) => key });

async function status(
  argv: string[],
  source: Parameters<typeof defineStatusCommand>[0]['servers'] = servers,
) {
  const out: string[] = [];
  const codes: number[] = [];
  await createCli({
    name: 'studio',
    version: '1.0.0',
    commands: [
      defineStatusCommand({
        tool: 'studio',
        version: '1.2.0',
        build: { kind: 'development', commit: '0f3a9c1', at: '2026-12-26T10:00:00.000Z' },
        servers: source,
        mcp: (known: readonly ProductServer[]) =>
          known.flatMap(({ name, url }) =>
            url === null
              ? []
              : [{ name: 'studio', server: name, at: { url: `${url}/mcp` } }],
          ),
      }),
    ],
    argv: ['status', ...argv],
    stdout: (text) => out.push(text),
    stderr: (text) => out.push(text),
    exit: (code) => codes.push(code),
  });
  return { text: out.join(''), codes };
}

async function brief(source?: Parameters<typeof status>[1]) {
  const { text, codes } = await status(['--brief', '--json'], source);
  expect(codes.filter((code) => code !== 0)).toEqual([]);
  expect(text.trimEnd().split('\n')).toHaveLength(1);
  expect(text).not.toContain(KEY);
  expect(text).not.toContain(directory);
  return shaped(JSON.parse(text), ProductBriefStatusSchema);
}

describe('status --brief --json', () => {
  test('two servers with a key for one of them are told apart', async () => {
    profiles().write('dev', { url: 'https://dev.studio.example' });
    profiles().write('prod', { url: 'https://studio.example', key: KEY });
    profiles().setDefault('prod');
    expect(await brief()).toEqual({
      tool: 'studio',
      version: '1.2.0',
      configured: true,
      daemonState: 'not-applicable',
      update: null,
      build: { kind: 'development', commit: '0f3a9c1', at: '2026-12-26T10:00:00.000Z' },
      servers: [
        {
          name: 'dev',
          url: 'https://dev.studio.example',
          key: 'absent',
          selected: false,
        },
        { name: 'prod', url: 'https://studio.example', key: 'kept', selected: true },
      ],
      mcp: [
        { name: 'studio', server: 'dev', at: { url: 'https://dev.studio.example/mcp' } },
        { name: 'studio', server: 'prod', at: { url: 'https://studio.example/mcp' } },
      ],
    });
  });

  test('several without a chosen one is an answer', async () => {
    profiles().write('dev', { url: 'https://dev.studio.example', key: KEY });
    profiles().write('prod', { url: 'https://studio.example', key: KEY });
    const answer = await brief();
    expect(answer.servers?.map((server) => server.selected)).toEqual([false, false]);
    expect(answer.problem).toBe('No server is chosen, so a command has to name one');
  });

  test('no profile is an answer', async () => {
    expect(await brief()).toMatchObject({
      configured: false,
      servers: [],
      problem: 'No server is set up',
    });
  });

  test('a broken profile and an open one say why, without the path or the words in them', async () => {
    writeFileSync(join(directory, 'broken.json'), `{"key":"${KEY}`, { mode: 0o600 });
    profiles().write('open', { url: 'https://studio.example', key: KEY });
    chmodSync(join(directory, 'open.json'), 0o644);
    const answer = await brief();
    expect(answer.configured).toBe(false);
    expect(answer.servers).toEqual([
      {
        name: 'broken',
        url: null,
        key: 'unknown',
        selected: false,
        problem: 'The profile cannot be read',
      },
      {
        name: 'open',
        url: null,
        key: 'unknown',
        selected: false,
        problem: 'Other users of this machine can read the profile, so it is not used',
      },
    ]);
  });

  test('servers that cannot be read at all leave the version and the build', async () => {
    const answer = await brief(() => {
      throw new Error(`cannot open ${directory} with ${KEY}`);
    });
    expect(answer).toMatchObject({
      version: '1.2.0',
      problem: 'The servers of this program cannot be read',
    });
    expect(answer).not.toHaveProperty('servers');
  });

  test('an address is told without the key that stands in it', async () => {
    const address = new URL('https://studio.example/api');
    address.username = 'user';
    address.password = KEY;
    address.search = `key=${KEY}`;
    address.hash = KEY;
    expect(address.href.split(KEY)).toHaveLength(4);
    profiles().write('one', { url: address.href });
    profiles().write('two', { url: KEY });
    expect((await brief()).servers?.map((server) => server.url)).toEqual([
      'https://studio.example/api',
      null,
    ]);
  });

  test('a person reads it as text', async () => {
    profiles().write('prod', { url: 'https://studio.example', key: KEY });
    const { text } = await status([]);
    expect(text).toBe(
      [
        'studio 1.2.0 (development, 0f3a9c1, 2026-12-26T10:00:00.000Z)',
        '* prod: https://studio.example, key kept',
        '  MCP studio: https://studio.example/mcp',
        '',
      ].join('\n'),
    );
  });
});
