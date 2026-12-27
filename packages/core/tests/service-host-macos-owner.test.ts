/** A decision that only the owner may make, asked through the signed app (`service-host/macos`). */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError, defineContract } from '../src/entrypoints/contract';
import { createHandler, implement } from '../src/entrypoints/handler';
import { createClient } from '../src/entrypoints/http';
import { followLiveFeed } from '../src/entrypoints/live';
import {
  createMacosOwnerAsks,
  type MacosCommandRunner,
  type MacosOwnerAsksOptions,
} from '../src/entrypoints/service-host/macos';
import { macosOwnerEndpoints } from '../src/entrypoints/service-host/macos/contract';
import { createTestMac } from '../src/entrypoints/testing/macos';
import type { UnixPeer } from '../src/internal/local-peer';
import { TEAM } from './support/named-service';
import { instanceOf } from './support/narrow';

const BUNDLE = 'com.example.home';
const APP = 700;
const contract = defineContract(
  { prefix: 'owner-asks', scope: 'owner' },
  macosOwnerEndpoints,
);
const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

interface Mac {
  installed?: boolean;
  runs?: boolean;
  opens?: boolean;
  team?: string;
}

/** A service, and the place of its app on a Mac made of files. */
function running(
  { installed = true, runs = true, opens = true, team = TEAM }: Mac = {},
  options: Partial<MacosOwnerAsksOptions> = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-owner-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const bundlePath = join(root, 'Home.app');
  const executable = join(bundlePath, 'Contents', 'MacOS', 'Home');
  if (installed) {
    mkdirSync(join(bundlePath, 'Contents', 'MacOS'), { recursive: true });
    const keys = {
      CFBundleIdentifier: BUNDLE,
      CFBundleExecutable: 'Home',
      CFBundleShortVersionString: '1.0.0',
    };
    const entries = Object.entries(keys).map(
      ([key, value]) => `<key>${key}</key><string>${value}</string>`,
    );
    writeFileSync(
      join(bundlePath, 'Contents', 'Info.plist'),
      `<plist version="1.0"><dict>${entries.join('')}</dict></plist>`,
    );
  }
  const mac = createTestMac();
  const start = () =>
    mac.processes.set(APP, {
      command: executable,
      signature: { identifier: BUNDLE, team, runtime: true },
    });
  if (runs) start();
  const started: string[][] = [];
  let onStart: (() => void) | undefined;
  const runner: MacosCommandRunner = {
    async runCommand(tool, args, given) {
      if (tool !== '/usr/bin/open') return mac.runner.runCommand(tool, args, given);
      started.push([...args]);
      if (!opens) return { exitCode: 1, stdout: '', stderr: 'LSOpenURLs failed' };
      start();
      onStart?.();
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  const owner = createMacosOwnerAsks({
    app: { bundlePath, bundleIdentifier: BUNDLE, runner },
    teamIdentifier: TEAM,
    installHint: 'Install it: home app install',
    ...options,
  });
  cleanups.push(() => owner.close());

  const peerOf = (path: string | null): UnixPeer => ({
    pid: APP,
    uid: 501,
    pidVersion: null,
    executable: path,
    name: 'Home',
  });
  /** The app over the contract. `path` is the program that connects. */
  function connect(path: string | null = executable) {
    const peer = peerOf(path);
    const handler = createHandler({
      services: [
        implement(contract, {
          asks: () => owner.asks(peer),
          answer: ({ input }) => owner.answer(peer, input),
        }),
      ],
    });
    return createClient(contract, {
      baseUrl: 'http://home.local',
      fetch: async (input, init) => handler(new Request(input, init)),
      retry: { limit: 0 },
    });
  }
  /** The app that listens, and what it sees now. */
  function listen() {
    const client = connect();
    const feed = followLiveFeed({
      open: (signal) => client.asks.withOptions({ signal }),
      apply: (_state, change) => change,
    });
    cleanups.push(() => feed.close());
    const next = async (is: (reason: string | null) => boolean) => {
      for (;;) {
        const { state } = feed.getSnapshot();
        if (state && is(state.ask?.reason ?? null)) return state.ask;
        await Bun.sleep(2);
      }
    };
    const answer = async (
      reason: string,
      said: 'confirmed' | 'declined' | 'failed' = 'confirmed',
    ) => {
      const ask = await next((now) => now === reason);
      await client.answer({ id: ask?.id ?? '', answer: said });
      return ask;
    };
    return { client, feed, next, answer, ready: () => feed.ready() };
  }
  return {
    ...{ mac, owner, bundlePath, executable, started, connect, listen, peerOf },
    whenStarted: (then: () => void) => {
      onStart = then;
    },
  };
}

async function refused(work: Promise<unknown>): Promise<AppError> {
  const caught = await work.then(
    () => null,
    (error: unknown) => error,
  );
  return instanceOf(caught, AppError);
}

describe('createMacosOwnerAsks', () => {
  test('the call waits for the owner and goes on in the same call', async () => {
    const { owner, listen, started } = running();
    const app = listen();
    await app.ready();
    for (const said of ['confirmed', 'declined'] as const) {
      const decision = owner.ask({
        reason: 'remove Wall panel',
        details: [{ label: 'Program', value: 'Wall panel' }],
      });
      expect(await app.answer('remove Wall panel', said)).toEqual({
        id: expect.any(String),
        reason: 'remove Wall panel',
        details: [{ label: 'Program', value: 'Wall panel' }],
      });
      expect(await decision).toBe(said);
      expect(await app.next((reason) => reason === null)).toBeNull();
    }
    expect(started).toEqual([]);
  });

  test('one question at a time, the oldest first', async () => {
    const { owner, listen } = running();
    const app = listen();
    await app.ready();
    const first = owner.ask({ reason: 'open the door' });
    const second = owner.ask({ reason: 'open the gate' });
    expect((await app.next((reason) => reason !== null))?.reason).toBe('open the door');
    await app.answer('open the door', 'declined');
    await app.answer('open the gate');
    expect(await Promise.all([first, second])).toEqual(['declined', 'confirmed']);
  });

  test('one yes allows one action: the same key is not asked and not allowed twice', async () => {
    const { owner, listen } = running();
    const app = listen();
    await app.ready();
    let changes = 0;
    const stop = owner.onChange(() => {
      changes += 1;
    });
    const question = { reason: 'send the message', key: 'request-1' };
    const first = owner.ask(question);
    expect(owner.isAsking('request-1')).toBe(true);
    expect(await owner.ask(question)).toBe('already-asked');
    await app.answer('send the message');
    expect(await first).toBe('confirmed');
    expect([owner.isAsking('request-1'), changes]).toEqual([false, 2]);
    stop();
    // After an answer the same thing is a new question.
    const again = owner.ask(question);
    await app.answer('send the message', 'declined');
    expect([await again, changes]).toEqual(['declined', 2]);
  });

  test('an answer is for its own question, also after the service was started again', async () => {
    const before = running();
    const app = before.listen();
    await app.ready();
    const question = { reason: 'send the message', key: 'request-1' };
    const first = before.owner.ask(question);
    const used = { id: (await app.answer('send the message'))?.id ?? '' };
    expect(await first).toBe('confirmed');

    for (const { owner, listen } of [before, running()]) {
      const next = listen();
      await next.ready();
      const again = owner.ask(question);
      const asked = await next.next((reason) => reason === 'send the message');
      expect(asked?.id).not.toBe(used.id);
      expect(await next.client.answer({ ...used, answer: 'confirmed' })).toEqual({
        ok: true,
      });
      expect(owner.isAsking('request-1')).toBe(true);
      await next.answer('send the message', 'declined');
      expect(await again).toBe('declined');
    }
  });

  test('nobody answers in time, and the late answer allows nothing', async () => {
    const { owner, listen } = running({}, { answerMs: 60 });
    const app = listen();
    await app.ready();
    const decision = owner.ask({ reason: 'open the door' });
    const ask = await app.next((reason) => reason === 'open the door');
    expect(await decision).toBe('expired');
    expect(await app.next((reason) => reason === null)).toBeNull();
    expect(await app.client.answer({ id: ask?.id ?? '', answer: 'confirmed' })).toEqual({
      ok: true,
    });
  });

  test('a caller that leaves takes its question along', async () => {
    const { owner, listen } = running();
    const app = listen();
    await app.ready();
    const caller = new AbortController();
    const decision = owner.ask({ reason: 'open the door' }, { signal: caller.signal });
    await app.next((reason) => reason === 'open the door');
    caller.abort();
    expect(await decision).toBe('withdrawn');
    expect(await app.next((reason) => reason === null)).toBeNull();
    expect(await owner.ask({ reason: 'again' }, { signal: caller.signal })).toBe(
      'withdrawn',
    );
  });

  test('a service that stops allows nothing', async () => {
    const { owner, listen } = running();
    const app = listen();
    await app.ready();
    const decisions = [owner.ask({ reason: 'one' }), owner.ask({ reason: 'two' })];
    owner.close();
    expect(await Promise.all(decisions)).toEqual(['withdrawn', 'withdrawn']);
    expect(await owner.ask({ reason: 'three' })).toBe('withdrawn');
  });

  test('macOS that could not ask is no answer of the owner', async () => {
    const { owner, listen } = running();
    const app = listen();
    await app.ready();
    const error = refused(owner.ask({ reason: 'open the door' }));
    await app.answer('open the door', 'failed');
    expect((await error).code).toBe('OWNER_NOT_ASKED');
  });

  test('a question cannot look like two or turn its own words around', async () => {
    const { owner, listen } = running();
    const app = listen();
    await app.ready();
    const decision = owner.ask({
      reason: ' remove \u202Elenap\u202C\n\nPress OK to keep it ',
      details: [{ label: 'Name', value: '\u2066Panel\u2069\nsecond line' }],
    });
    const ask = await app.answer('remove lenap Press OK to keep it');
    expect(ask?.details).toEqual([{ label: 'Name', value: 'Panel\nsecond line' }]);
    expect(await decision).toBe('confirmed');
    for (const reason of ['', '  ', 'x'.repeat(301)])
      await expect(owner.ask({ reason })).rejects.toThrow();
    // A refused question leaves nothing behind that would stand before the next one.
    expect(await app.next(() => true)).toBeNull();
  });

  test('a time that no timer can keep is refused at once', () => {
    for (const options of [{ answerMs: 0 }, { startMs: Number.NaN }])
      expect(() => running({}, options)).toThrow(
        `createMacosOwnerAsks ${Object.keys(options)[0]}`,
      );
  });
});

describe('the app that is asked', () => {
  test('a closed app is started behind, and hears the question that waits for it', async () => {
    const { owner, listen, started, whenStarted, bundlePath } = running({ runs: false });
    whenStarted(() => void listen().answer('open the door'));
    // Two calls start it once.
    const both = [
      owner.ask({ reason: 'open the door' }),
      owner.ask({ reason: 'x', key: 'x' }),
    ];
    expect(await both[0]).toBe('confirmed');
    expect(started).toEqual([['-g', bundlePath, '--args', '--menu-only']]);
    owner.close();
    expect(await both[1]).toBe('withdrawn');
  });

  test('it is started with other arguments', async () => {
    const quiet = running({ runs: false }, { quietArgs: ['--quiet'], startMs: 5 });
    await refused(quiet.owner.ask({ reason: 'open the door' }));
    expect(quiet.started).toEqual([['-g', quiet.bundlePath, '--args', '--quiet']]);
  });

  test('an app that is missing, does not start or does not listen says which', async () => {
    const cases: [Mac, string, string][] = [
      [{ installed: false }, 'OWNER_APP_MISSING', 'not installed'],
      [{ runs: false, opens: false }, 'OWNER_APP_SILENT', 'LSOpenURLs failed'],
      [{ runs: false }, 'OWNER_APP_SILENT', 'was started and does not listen'],
      [{ runs: true }, 'OWNER_APP_SILENT', 'runs and does not listen'],
    ];
    for (const [mac, code, words] of cases) {
      const { owner } = running(mac, { startMs: 20 });
      const error = await refused(owner.ask({ reason: 'open the door' }));
      expect(error.code).toBe(code);
      expect(error.message).toContain(words);
      const isStart = mac.opens === false;
      expect(error.hint).toBe(isStart ? undefined : 'Install it: home app install');
    }
  });

  test('another program neither hears a question nor answers one', async () => {
    const { owner, listen, connect, bundlePath, executable, peerOf } = running();
    const app = listen();
    await app.ready();
    const decision = owner.ask({ reason: 'open the door' });
    const ask = await app.next((reason) => reason === 'open the door');
    const strangers = [
      '/usr/bin/curl',
      // The same app elsewhere, as a build that was never installed.
      '/Users/example-user/build/Home.app/Contents/MacOS/Home',
      // A file inside the app that is not its program.
      join(bundlePath, 'Contents', 'Resources', 'Home'),
      null,
    ];
    for (const path of strangers) {
      const stranger = connect(path);
      const answer = { id: ask?.id ?? '', answer: 'confirmed' } as const;
      await expect(stranger.answer(answer)).rejects.toMatchObject({
        code: 'OWNER_APP_REQUIRED',
        status: 403,
      });
      expect((await refused(owner.asks(peerOf(path)))).code).toBe('OWNER_APP_REQUIRED');
    }
    expect((await refused(owner.requireApp(undefined))).code).toBe('OWNER_APP_REQUIRED');
    await owner.requireApp(peerOf(executable));
    await app.answer('open the door', 'declined');
    expect(await decision).toBe('declined');
  });

  test('the app of another developer is refused, and the question says why', async () => {
    const { owner, executable, peerOf } = running(
      { team: 'Z9Y8X7W6V5' },
      { startMs: 250 },
    );
    const asked = refused(owner.ask({ reason: 'open the door' }));
    await Bun.sleep(20);
    const turned = await refused(owner.asks(peerOf(executable)));
    expect([turned.code, turned.message]).toEqual([
      'OWNER_APP_REQUIRED',
      'The app is not signed by the developer of this service.',
    ]);
    expect(await asked).toBe(turned);
  });

  test('a service that does not know its own developer trusts no app', async () => {
    const cause = new Error('no signature');
    const { owner, executable, peerOf } = running(
      {},
      { teamIdentifier: () => Promise.reject(cause) },
    );
    const error = await refused(owner.requireApp(peerOf(executable)));
    expect([error.code, error.cause]).toEqual(['OWNER_APP_REQUIRED', cause]);
    const known = running({}, { teamIdentifier: async () => TEAM });
    await known.owner.requireApp(known.peerOf(known.executable));
  });
});
