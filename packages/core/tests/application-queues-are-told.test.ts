import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createNotificationOutbox,
  createNotificationOutboxStateSchema,
  DirectoryInboxStateSchema,
  type NotificationOutboxConfig,
  type NotificationOutboxState,
  type WatchedStateStore,
} from '../src/entrypoints/application';
import { createDirectoryInbox } from '../src/entrypoints/application/directory-inbox';
import { createFileStateStore } from '../src/entrypoints/server';
import { serialStateStore } from './application-file-state-store-fixture';
import { resourceContext } from './session-delivery-fixture';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'sk-told-'));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return path;
}

/** Waits for what a test expects; how long it took. */
async function until(done: () => boolean, withinMs = 4_000): Promise<number> {
  const began = performance.now();
  while (!done()) {
    if (performance.now() - began > withinMs) throw new Error('it did not happen');
    await Bun.sleep(5);
  }
  return performance.now() - began;
}

/** The timers that are set and the reads of a store while nothing happens. */
async function quiet(reads: () => number): Promise<{ timers: number; reads: number }> {
  // Longer than the late look of a watch that was just opened.
  await Bun.sleep(700);
  const before = reads();
  const timers = spyOn(globalThis, 'setTimeout');
  const wait = Promise.withResolvers<void>();
  const end = setInterval(wait.resolve, 1_500);
  await wait.promise;
  clearInterval(end);
  const set = timers.mock.calls.length;
  timers.mockRestore();
  return { timers: set, reads: reads() - before };
}

const payloadSchema = z.object({ text: z.string() });
type Payload = z.infer<typeof payloadSchema>;
type Queue = NotificationOutboxState<Payload>;

function outbox(
  store: WatchedStateStore<Queue>,
  options: Partial<NotificationOutboxConfig<Payload>> = {},
) {
  const sent: string[] = [];
  const box = createNotificationOutbox<Payload>({
    store,
    payloadSchema,
    send: ({ key }) => {
      sent.push(key);
    },
    classify: () => ({ retryable: true }),
    ...options,
  });
  cleanups.push(() => box.stop());
  return { box, sent };
}

const queueFile = (path: string) =>
  createFileStateStore(path, {
    schema: createNotificationOutboxStateSchema(payloadSchema),
  });

/** A store that tells nobody, for a queue that only this process fills. */
const silent = (store: WatchedStateStore<Queue>): WatchedStateStore<Queue> => ({
  ...store,
  watch: () => () => undefined,
});

const counted = <TState>(store: WatchedStateStore<TState>) => {
  let reads = 0;
  const counting: WatchedStateStore<TState> = {
    ...store,
    read: () => {
      reads += 1;
      return store.read();
    },
    update: (transition) => {
      reads += 1;
      return store.update(transition);
    },
  };
  return { store: counting, reads: () => reads };
};

const text = { text: 'hello' };

describe('the notification outbox is told', () => {
  test('of what another process puts into the same file', async () => {
    const path = join(await directory(), 'queue.json');
    const { box, sent } = outbox(queueFile(path));
    const other = outbox(queueFile(path));
    box.start();
    await Bun.sleep(600);
    await other.box.enqueue({ key: 'one', payload: text });
    expect(await until(() => sent.length > 0)).toBeLessThan(500);
    expect(sent).toEqual(['one']);
    expect(other.sent).toEqual([]);
  });

  test('of its own enqueue, when the store tells nothing', async () => {
    const { box, sent } = outbox(silent(serialStateStore<Queue>()));
    box.start();
    await Bun.sleep(20);
    await box.enqueue({ key: 'one', payload: text });
    expect(await until(() => sent.length > 0)).toBeLessThan(200);
  });

  test('and neither reads nor has a timer while nothing comes', async () => {
    const { store, reads } = counted(queueFile(join(await directory(), 'queue.json')));
    const { box, sent } = outbox(store);
    box.start();
    await box.enqueue({ key: 'one', payload: text });
    await until(() => sent.length > 0);
    expect(await quiet(reads)).toEqual({ timers: 0, reads: 0 });
  });

  test('and tries again after the pause of the failure, not before', async () => {
    const tries: number[] = [];
    const { box } = outbox(silent(serialStateStore<Queue>()), {
      backoffMs: () => 300,
      send: () => {
        tries.push(performance.now());
        if (tries.length === 1) throw new Error('no answer');
      },
    });
    box.start();
    await box.enqueue({ key: 'one', payload: text });
    await until(() => tries.length > 1);
    expect((tries[1] ?? 0) - (tries[0] ?? 0)).toBeWithin(290, 600);
  });

  test('and has a timer for what a manual flush left behind', async () => {
    const tries: string[] = [];
    const store = silent(serialStateStore<Queue>());
    const filler = outbox(store);
    const { box } = outbox(store, {
      backoffMs: () => 200,
      send: ({ key }) => {
        tries.push(key);
        if (tries.length === 1) throw new Error('no answer');
      },
    });
    box.start();
    await Bun.sleep(20);
    await filler.box.enqueue({ key: 'one', payload: text });
    await Bun.sleep(50);
    expect(tries).toEqual([]);
    await box.flush();
    expect(tries).toEqual(['one']);
    await until(() => tries.length > 1);
  });

  test('and takes over from a process that died when its lease ends', async () => {
    const createdAt = new Date().toISOString();
    const leaseUntil = Date.now() + 700;
    const { box, sent } = outbox(
      silent(
        serialStateStore<Queue>({
          schemaVersion: 1,
          receipts: [],
          queue: [
            {
              key: 'left',
              payload: text,
              createdAt,
              attempts: 1,
              nextAttemptAt: createdAt,
              leaseOwner: 'dead',
              leaseId: 'dead',
              leaseUntil: new Date(leaseUntil).toISOString(),
            },
          ],
        }),
      ),
    );
    box.start();
    await until(() => sent.length > 0);
    expect(Date.now() - leaseUntil).toBeWithin(0, 300);
  });

  test('and delivers once what came before the start and while it was stopped', async () => {
    const { box, sent } = outbox(queueFile(join(await directory(), 'queue.json')));
    await box.enqueue({ key: 'before', payload: text });
    box.start();
    await until(() => sent.length > 0);
    await box.stop();
    await box.enqueue({ key: 'stopped', payload: text });
    await Bun.sleep(150);
    expect(sent).toEqual(['before']);
    box.start();
    await until(() => sent.length > 1);
    await Bun.sleep(400);
    expect(sent).toEqual(['before', 'stopped']);
  });

  test('and tries by itself again when the store failed', async () => {
    const store = silent(serialStateStore<Queue>());
    await outbox(store).box.enqueue({ key: 'one', payload: text });
    let isBroken = true;
    const errors: unknown[] = [];
    const { box, sent } = outbox(
      {
        ...store,
        read: async () => {
          if (isBroken) throw new Error('no connection');
          return store.read();
        },
      },
      { onError: (error) => void errors.push(error) },
    );
    box.start();
    await until(() => errors.length > 0);
    isBroken = false;
    expect(await until(() => sent.length > 0)).toBeWithin(800, 1_500);
    expect(errors).toHaveLength(1);
  });
});

describe('the directory inbox is told', () => {
  const entry = z.object({ text: z.string() });
  async function open(
    path: string,
    options: { onError?: (error: unknown) => void } = {},
  ) {
    const { store, reads } = counted(
      createFileStateStore(join(path, '.inbox-state.json'), {
        schema: DirectoryInboxStateSchema,
      }),
    );
    const seen: string[] = [];
    const resource = createDirectoryInbox({
      id: 'inbox',
      directory: path,
      schema: entry,
      store,
      handle: ({ key }) => {
        seen.push(key);
      },
      ...options,
    });
    const { value: inbox } = await resource.start();
    const context = resourceContext();
    cleanups.push(() => resource.close?.(context));
    const activate = async () => resource.activate?.(context);
    return { inbox, resource, activate, seen, reads, context };
  }
  const drop = async (path: string, name: string, content = JSON.stringify(text)) => {
    await writeFile(join(path, `.${name}`), content);
    await rename(join(path, `.${name}`), join(path, name));
  };

  test('of a file another program drops, and is quiet after it', async () => {
    const path = await directory();
    const { activate, seen, reads } = await open(path);
    await activate();
    await Bun.sleep(600);
    await drop(path, 'one.json');
    expect(await until(() => seen.length > 0)).toBeLessThan(500);
    expect(await quiet(reads)).toEqual({ timers: 0, reads: 0 });
    expect(seen).toEqual(['one.json']);
  });

  test('of a file in a directory that was removed and made again', async () => {
    const path = join(await directory(), 'inbox');
    const { activate, seen } = await open(path, { onError: () => undefined });
    await activate();
    await Bun.sleep(400);
    await rm(path, { recursive: true });
    await createDirectoryInbox({
      id: 'maker',
      directory: path,
      schema: entry,
      handle: () => undefined,
    }).start();
    await drop(path, 'one.json');
    await until(() => seen.length > 0);
    await Bun.sleep(400);
    await drop(path, 'two.json');
    await until(() => seen.length > 1);
    expect(seen).toEqual(['one.json', 'two.json']);
  });

  test('and takes once what came before the start and while it was stopped', async () => {
    const path = await directory();
    await drop(path, 'before.json');
    const first = await open(path);
    await first.activate();
    await until(() => first.seen.length > 0);
    await first.resource.close?.(first.context);
    await drop(path, 'stopped.json');
    await Bun.sleep(150);
    const second = await open(path);
    await second.activate();
    await until(() => second.seen.length > 0);
    await Bun.sleep(400);
    expect(first.seen).toEqual(['before.json']);
    expect(second.seen).toEqual(['stopped.json']);
  });

  test('and takes over from a process that died when its lease ends', async () => {
    const path = await directory();
    const leaseUntil = Date.now() + 900;
    await writeFile(
      join(path, '.inbox-state.json'),
      JSON.stringify({
        schemaVersion: 1,
        receipts: [],
        rejected: [],
        claims: [
          {
            key: 'left.json',
            attempts: 1,
            nextAttemptAt: new Date().toISOString(),
            leaseId: 'dead',
            leaseUntil: new Date(leaseUntil).toISOString(),
          },
        ],
      }),
    );
    await drop(path, 'left.json');
    const { activate, seen } = await open(path);
    await activate();
    await until(() => seen.length > 0);
    expect(Date.now() - leaseUntil).toBeWithin(0, 300);
  });

  test('and comes back by itself to an entry it could not move, without holding up the others', async () => {
    const path = await directory();
    // The place for rejected entries is taken by a file.
    await writeFile(join(path, 'rejected'), '');
    const errors: unknown[] = [];
    const { activate, seen } = await open(path, {
      onError: (error) => void errors.push(error),
    });
    await activate();
    await drop(path, 'bad.json', 'no json');
    await until(() => errors.length > 0);
    await drop(path, 'good.json');
    expect(await until(() => seen.length > 0)).toBeLessThan(500);
    // Until every event is over, so nothing but its own pause brings it back.
    await Bun.sleep(500);
    await rm(join(path, 'rejected'));
    const began = performance.now();
    // The directory is made first and the entry moved then, so it is the entry that is waited for.
    const moved = () => readdir(join(path, 'rejected')).catch((): string[] => []);
    while (!(await moved()).includes('bad.json')) {
      if (performance.now() - began > 4_000) throw new Error('it did not come back');
      await Bun.sleep(20);
    }
    expect(await readdir(path)).not.toContain('bad.json');
  });
});
