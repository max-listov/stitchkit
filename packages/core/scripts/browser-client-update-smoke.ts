/**
 * Two people in one room while the API restarts and the web build changes, in a real browser.
 *
 * The unit tests fake the navigation. Here the page really reloads, in two contexts with storage
 * of their own, and the code it loads is a different bundle: what has to survive is the seat, the
 * turn and the place each viewer had reached.
 */
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { ephemeralPort } from '../../create-stitchkit/template/scripts/free-ports';
import { createRoomStore, openRoom } from '../examples/realtime/room-server';
import { until } from '../examples/realtime/room-stage';
import {
  type BrowserTarget,
  loadBrowserLauncher,
  type PlaywrightPageLike,
} from './browser-launcher';

const coreRoot = resolve(import.meta.dir, '..');
const examples = join(coreRoot, 'examples/realtime');

function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  return Bun.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
}
const explicitStarter = option('starter-dir');
const starterDir = resolve(
  explicitStarter ?? join(coreRoot, '../create-stitchkit/template'),
);
const choice = option('browser') ?? 'all';
if (choice !== 'all' && choice !== 'chromium' && choice !== 'webkit') {
  throw new Error(
    `Unsupported --browser value "${choice}" (expected chromium, webkit, all)`,
  );
}
const browsers: readonly BrowserTarget[] =
  choice === 'all' ? ['chromium', 'webkit'] : [choice];
/** The installed package in a lane, this checkout's build by hand. */
const stitchkit = explicitStarter
  ? join(starterDir, 'node_modules/stitchkit/dist/entrypoints/index.js')
  : join(coreRoot, 'dist/entrypoints/index.js');

const PAGE = `
import { createRealtimeClient } from 'stitchkit';
import { io } from 'socket.io-client';
import { createClientUpdate } from ${JSON.stringify(join(examples, 'client-update.ts'))};
import { roomContract } from ${JSON.stringify(join(examples, 'room-contract.ts'))};
import { createRoomEntry } from ${JSON.stringify(join(examples, 'room-entry.ts'))};

const query = new URLSearchParams(location.search);
const kept = (key) => ({
  read: () => sessionStorage.getItem(key),
  write: (value) => sessionStorage.setItem(key, value),
  clear: () => sessionStorage.removeItem(key),
});
const viewed = kept('viewed');
const client = createRealtimeClient(roomContract, {
  url: query.get('room'),
  transports: ['websocket'],
  reconnectionDelay: 50,
  reconnectionDelayMax: 100,
  peers: { client: () => Promise.resolve({ io }) },
});
const entry = createRoomEntry({
  client,
  invitation: query.get('invitation'),
  attempts: kept('attempt'),
  stepTimeoutMs: 5000,
  maxRequests: 5,
});
const update = createClientUpdate({
  loadedBuild: BUILD,
  memory: kept('moved-to'),
  confirmations: 2,
  maxProbes: 5,
  intervalMs: 20,
  probe: async (signal) => {
    const answer = await fetch('/build', { method: 'HEAD', cache: 'no-store', redirect: 'error', signal });
    return answer.ok ? (answer.headers.get('x-build') ?? undefined) : undefined;
  },
  save: async () => viewed.write(String(page.position)),
  navigate: () => location.reload(),
});
const page = {
  build: BUILD,
  position: Number(viewed.read() ?? 0),
  state: () => entry.getState(),
  update: () => update.getState(),
  check: () => void update.check(),
  retry: () => void update.retry(),
  act: (actionId, x) =>
    client.request('room:act', { actionId, id: 'ball', item: { x } }, { timeoutMs: 2000 }),
};
globalThis.page = page;
client.connect();
void entry.start();
`;

async function bundle(build: string): Promise<string> {
  const built = await Bun.build({
    entrypoints: ['page.ts'],
    files: { 'page.ts': PAGE },
    target: 'browser',
    define: { BUILD: JSON.stringify(build) },
    plugins: [
      {
        name: 'the package under test',
        setup(builder) {
          builder.onResolve({ filter: /^stitchkit$/ }, () => ({ path: stitchkit }));
          builder.onResolve({ filter: /^(zod|socket\.io-client)$/ }, ({ path }) => ({
            path: Bun.resolveSync(path, coreRoot),
          }));
        },
      },
    ],
  });
  const output = built.outputs[0];
  if (!built.success || !output) throw new AggregateError(built.logs, 'bundle failed');
  return output.text();
}

const field = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (at, key) =>
      typeof at === 'object' && at !== null ? Reflect.get(at, key) : undefined,
    value,
  );

async function run(target: BrowserTarget, bundles: Map<string, string>): Promise<void> {
  const store = createRoomStore({ host: 'host', guest: 'guest' });
  let room = await openRoom({ store });
  let announced = 'one';
  let loaded = 'one';
  /** Answers given before `announced` counts, as a rollout behind a balancer gives them. */
  const mixed: string[] = [];
  const loads = { host: 0, guest: 0 };
  const web = Bun.serve({
    hostname: '127.0.0.1',
    // Not 0: a browser refuses some of the ports that the system gives out.
    port: ephemeralPort(),
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === '/build') {
        return new Response(null, { headers: { 'x-build': mixed.shift() ?? announced } });
      }
      if (pathname === '/app.js') {
        return new Response(bundles.get(loaded), {
          headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store' },
        });
      }
      const role = searchParams.get('invitation');
      if (role === 'host' || role === 'guest') loads[role] += 1;
      return new Response(
        '<!doctype html><script type="module" src="/app.js"></script>',
        {
          headers: { 'content-type': 'text/html', 'cache-control': 'no-store' },
        },
      );
    },
  });
  const browser = await (await loadBrowserLauncher(starterDir, target)).launch();
  try {
    const errors: string[] = [];
    const open = async (role: 'host' | 'guest'): Promise<PlaywrightPageLike> => {
      const page = await (await browser.newContext()).newPage();
      page.on('pageerror', (error) => errors.push(`${role}: ${error.message}`));
      const query = new URLSearchParams({ invitation: role, room: room.url });
      await page.goto(`${web.url}?${query}`);
      return page;
    };
    const pages = { host: await open('host'), guest: await open('guest') };
    const both = (check: string) =>
      Promise.all(Object.values(pages).map((page) => page.waitForFunction(check)));
    const inRoom = (position: number, build: string) =>
      both(`(() => {
        const state = globalThis.page?.state();
        return globalThis.page?.build === '${build}' && state?.phase === 'ready' &&
          state.view.position === ${position} &&
          state.view.presence.host === 'here' && state.view.presence.guest === 'here';
      })()`);
    const act = async (role: 'host' | 'guest', id: string): Promise<void> => {
      const reply = await pages[role].evaluate(`globalThis.page.act('${id}', 1)`);
      assert.equal(field(reply, 'ok'), true, `${target}: ${role} may take its turn`);
    };
    await inRoom(0, 'one');
    await act('host', 'first');
    await inRoom(1, 'one');
    await pages.host.evaluate('globalThis.page.position = 41');
    await pages.guest.evaluate('globalThis.page.position = 42');

    const restarted = performance.now();
    const { port } = room;
    await room.close();
    room = await openRoom({ store, port });
    await until(() => room.seats.presence().guest === 'here', 'the guest to come back');
    await until(() => room.seats.presence().host === 'here', 'the host to come back');
    await inRoom(1, 'one');
    const apiMs = Math.round(performance.now() - restarted);
    assert.deepEqual(
      loads,
      { host: 1, guest: 1 },
      `${target}: an API restart reloads nobody`,
    );

    // One new answer, then the old one: a rollout that has not finished moves nobody either.
    mixed.push('two', 'one', 'one');
    await pages.host.evaluate('globalThis.page.check()');
    await pages.host.waitForFunction(`globalThis.page.update().phase === 'idle'`);
    assert.deepEqual(
      loads,
      { host: 1, guest: 1 },
      `${target}: one new answer reloads nobody`,
    );

    announced = 'two';
    loaded = 'two';
    const signalled = performance.now();
    for (const page of Object.values(pages)) {
      await page.evaluate('globalThis.page.check(); globalThis.page.check()');
    }
    await inRoom(1, 'two');
    const webMs = Math.round(performance.now() - signalled);
    assert.deepEqual(loads, { host: 2, guest: 2 }, `${target}: each page reloads once`);
    for (const [role, position] of [
      ['host', 41],
      ['guest', 42],
    ] as const) {
      const page = pages[role];
      assert.equal(await page.evaluate('globalThis.page.position'), position);
      assert.equal(await page.evaluate('globalThis.page.state().view.role'), role);
    }
    await act('guest', 'second');
    await inRoom(2, 'two');

    // The server announces a build its cache does not serve: one attempt, a reason, no circle.
    announced = 'three';
    await pages.host.evaluate('globalThis.page.check()');
    await until(() => loads.host === 3, 'the only reload');
    await inRoom(2, 'two');
    await pages.host.evaluate('globalThis.page.check()');
    await pages.host.waitForFunction(`globalThis.page.update().reason === 'stale-asset'`);
    await pages.host.evaluate('globalThis.page.check()');
    assert.equal(
      loads.host,
      3,
      `${target}: old code loaded again does not reload in a circle`,
    );
    loaded = 'three';
    await pages.host.evaluate('globalThis.page.retry()');
    await pages.host.waitForFunction(
      `globalThis.page?.build === 'three' && globalThis.page.state().phase === 'ready'`,
    );
    assert.equal(loads.host, 4);
    await act('host', 'third');
    assert.deepEqual(errors, []);
    console.log(
      `Browser client update (${target}): OK — both back after an API restart in ${apiMs} ms, after a new build in ${webMs} ms`,
    );
  } finally {
    await browser.close();
    await web.stop(true);
    await room.close();
  }
}

const bundles = new Map<string, string>();
for (const build of ['one', 'two', 'three']) bundles.set(build, await bundle(build));
for (const target of browsers) await run(target, bundles);
