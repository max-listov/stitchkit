import { describe, expect, test } from 'bun:test';
import {
  BoundedChannelReaderError,
  BoundedChannelSnapshotSchema,
  createBoundedChannel,
  createDrainableBoundedChannel,
} from '../src/internal/channel';
import { createCreditWindow } from '../src/internal/credit-window';
import { RingQueue } from '../src/internal/ring-queue';

describe('bounded delivery channel', () => {
  test('ordered mode preserves order and refuses count/byte overflow explicitly', async () => {
    const channel = createBoundedChannel<{ key: string; body: string }>({
      policy: 'ordered',
      maxItems: 3,
      maxBytes: 8,
      sizeOf: (value) => value.body.length,
    });
    expect(channel.offer({ key: 'a', body: 'aa' })).toEqual({ outcome: 'queued' });
    expect(channel.offer({ key: 'b', body: 'bbb' })).toEqual({ outcome: 'queued' });
    expect(channel.offer({ key: 'c', body: 'ccc' })).toEqual({ outcome: 'queued' });
    expect(channel.offer({ key: 'd', body: 'd' })).toEqual({
      outcome: 'refused',
      reason: 'item-capacity',
    });
    expect(channel.offer({ key: 'huge', body: 'x'.repeat(9) })).toEqual({
      outcome: 'refused',
      reason: 'item-too-large',
    });
    channel.close();

    const received: string[] = [];
    for await (const value of channel) received.push(value.key);
    expect(received).toEqual(['a', 'b', 'c']);
    expect(channel.getSnapshot()).toMatchObject({
      state: 'closed',
      queuedItems: 0,
      queuedBytes: 0,
      delivered: 3,
      refused: 2,
    });
  });

  test('ordered byte capacity is independent of item capacity', () => {
    const channel = createBoundedChannel<string>({
      policy: 'ordered',
      maxItems: 10,
      maxBytes: 4,
      sizeOf: (value) => value.length,
    });
    expect(channel.offer('abc')).toEqual({ outcome: 'queued' });
    expect(channel.offer('de')).toEqual({ outcome: 'refused', reason: 'byte-capacity' });
    expect(channel.getSnapshot()).toMatchObject({ queuedItems: 1, queuedBytes: 3 });
  });

  test('latest mode retains exactly one pending replaceable value and reports coalescing', async () => {
    const channel = createBoundedChannel<{ revision: number }>({
      policy: 'latest',
      maxItems: 20,
      maxBytes: 1,
      sizeOf: () => 1,
    });
    expect(channel.offer({ revision: 1 })).toEqual({ outcome: 'queued' });
    expect(channel.offer({ revision: 2 })).toEqual({ outcome: 'coalesced', replaced: 1 });
    expect(channel.offer({ revision: 3 })).toEqual({ outcome: 'coalesced', replaced: 1 });
    expect(channel.getSnapshot()).toMatchObject({
      queuedItems: 1,
      queuedBytes: 1,
      coalesced: 2,
    });
    expect(await channel.next()).toEqual({ done: false, value: { revision: 3 } });
  });

  test('one parked reader is delivered directly and a second waiter is refused', async () => {
    const channel = createBoundedChannel<number>({
      policy: 'ordered',
      maxItems: 1,
      maxBytes: 1,
      sizeOf: () => 1,
    });
    const first = channel.next();
    await expect(channel.next()).rejects.toBeInstanceOf(BoundedChannelReaderError);
    expect(channel.offer(42)).toEqual({ outcome: 'delivered' });
    await expect(first).resolves.toEqual({ done: false, value: 42 });
    expect(channel.getSnapshot()).toMatchObject({ waitingReader: false, delivered: 1 });
  });

  test('discard close and abort settle readers and free retained values', async () => {
    const abort = new AbortController();
    const channel = createBoundedChannel<string>({
      policy: 'ordered',
      maxItems: 2,
      maxBytes: 10,
      sizeOf: (value) => value.length,
      signal: abort.signal,
    });
    channel.offer('one');
    channel.offer('two');
    abort.abort();
    expect(channel.getSnapshot()).toMatchObject({
      state: 'closed',
      queuedItems: 0,
      queuedBytes: 0,
      discarded: 2,
    });
    await expect(channel.next()).resolves.toEqual({ done: true, value: undefined });
    expect(channel.close({ mode: 'discard' }).state).toBe('closed');
  });

  test('failure rejects a parked reader and every later read, including undefined causes', async () => {
    const channel = createBoundedChannel<number>({
      policy: 'ordered',
      maxItems: 1,
      maxBytes: 1,
      sizeOf: () => 1,
    });
    const waiting = channel.next();
    channel.fail(undefined);
    await expect(waiting).rejects.toBeUndefined();
    await expect(channel.next()).rejects.toBeUndefined();
    expect(channel.getSnapshot().state).toBe('failed');
  });

  test('many distinct keys cannot exceed the declared retained item bound', () => {
    const channel = createBoundedChannel<{ key: string }>({
      policy: 'ordered',
      maxItems: 5,
      maxBytes: 5,
      sizeOf: () => 1,
    });
    for (let index = 0; index < 1_000; index += 1) {
      channel.offer({ key: `key-${index}` });
    }
    expect(channel.getSnapshot()).toMatchObject({
      queuedItems: 5,
      queuedBytes: 5,
      refused: 995,
    });
  });

  test('ordered ring buffer preserves FIFO order across wrap-around, wrapped growth, and shrink', async () => {
    const channel = createBoundedChannel<number>({
      policy: 'ordered',
      maxItems: 256,
      maxBytes: 256,
      sizeOf: () => 1,
    });
    const initialSnapshot = channel.getSnapshot();
    expect(Object.isFrozen(initialSnapshot)).toBe(true);
    expect(BoundedChannelSnapshotSchema.parse(initialSnapshot)).toEqual(initialSnapshot);

    // Advance head to 10 while keeping count >= 1, then wrap tail past initialCapacity (16)
    // and push past 16 items to force grow() across a wrapped buffer.
    for (let index = 0; index < 12; index += 1) {
      expect(channel.offer(index)).toEqual({ outcome: 'queued' });
    }
    const drainedPrefix: number[] = [];
    for (let index = 0; index < 10; index += 1) {
      const item = await channel.next();
      expect(item.done).toBe(false);
      if (!item.done) drainedPrefix.push(item.value);
    }
    expect(drainedPrefix).toEqual(Array.from({ length: 10 }, (_, index) => index));
    // Now head = 10, count = 2 (items 10, 11). Offering 20 more wraps past slot 15 and triggers grow().
    for (let index = 12; index < 32; index += 1) {
      expect(channel.offer(index)).toEqual({ outcome: 'queued' });
    }
    const wrappedReceived: number[] = [];
    for (let index = 10; index < 32; index += 1) {
      const item = await channel.next();
      expect(item.done).toBe(false);
      if (!item.done) wrappedReceived.push(item.value);
    }
    expect(wrappedReceived).toEqual(Array.from({ length: 22 }, (_, index) => index + 10));

    // Grow past the shrink threshold (64), then drain completely.
    for (let index = 0; index < 150; index += 1) {
      expect(channel.offer(1000 + index)).toEqual({ outcome: 'queued' });
    }
    const received: number[] = [];
    for (let index = 0; index < 150; index += 1) {
      const item = await channel.next();
      expect(item.done).toBe(false);
      if (!item.done) received.push(item.value);
    }
    expect(received).toEqual(Array.from({ length: 150 }, (_, index) => 1000 + index));

    // Reuse after emptying and shrinking.
    expect(channel.offer(9999)).toEqual({ outcome: 'queued' });
    expect(await channel.next()).toEqual({ done: false, value: 9999 });
    const finalSnapshot = channel.getSnapshot();
    expect(BoundedChannelSnapshotSchema.parse(finalSnapshot)).toEqual(finalSnapshot);
    expect(finalSnapshot).toMatchObject({
      queuedItems: 0,
      queuedBytes: 0,
      delivered: 183,
    });
  });

  test('ring queue replaceHead and wrapped grow preserve order when head is non-zero', () => {
    const queue = new RingQueue<string>(4);
    queue.push('a');
    queue.push('b');
    expect(queue.shift()).toBe('a');
    // Head is now at index 1; index 0 is undefined.
    expect(queue.replaceHead('b-updated')).toBe('b');
    expect(queue.peek()).toBe('b-updated');
    // Fill past slot 3 so tail wraps to index 0, then trigger grow() across the wrapped boundary.
    queue.push('c');
    queue.push('d');
    queue.push('e');
    queue.push('f');
    const out: Array<string | undefined> = [];
    while (queue.size > 0) out.push(queue.shift());
    expect(out).toEqual(['b-updated', 'c', 'd', 'e', 'f']);
    expect(queue.size).toBe(0);
    expect(queue.replaceHead('noop')).toBeUndefined();
  });

  test('latest policy coalesces repeatedly across drain cycles and frees on discard/fail', async () => {
    const channel = createBoundedChannel<{ revision: number; size: number }>({
      policy: 'latest',
      maxItems: 4,
      maxBytes: 10,
      sizeOf: (item) => item.size,
    });
    for (let cycle = 0; cycle < 10; cycle += 1) {
      expect(channel.offer({ revision: cycle * 2, size: 3 })).toEqual({
        outcome: 'queued',
      });
      expect(channel.offer({ revision: cycle * 2 + 1, size: 5 })).toEqual({
        outcome: 'coalesced',
        replaced: 1,
      });
      expect(channel.getSnapshot()).toMatchObject({ queuedItems: 1, queuedBytes: 5 });
      expect(await channel.next()).toEqual({
        done: false,
        value: { revision: cycle * 2 + 1, size: 5 },
      });
    }
    expect(channel.offer({ revision: 99, size: 4 })).toEqual({ outcome: 'queued' });
    expect(channel.close({ mode: 'discard' })).toMatchObject({
      state: 'closed',
      queuedItems: 0,
      queuedBytes: 0,
      discarded: 1,
    });

    const failing = createBoundedChannel<{ revision: number; size: number }>({
      policy: 'latest',
      maxItems: 4,
      maxBytes: 10,
      sizeOf: (item) => item.size,
    });
    expect(failing.offer({ revision: 1, size: 4 })).toEqual({ outcome: 'queued' });
    expect(failing.fail(new Error('stop'))).toMatchObject({
      state: 'failed',
      queuedItems: 0,
      queuedBytes: 0,
      discarded: 1,
    });
  });

  test('public createBoundedChannel exposes no drainWhile method (negative control)', () => {
    const channel = createBoundedChannel<number>({
      policy: 'ordered',
      maxItems: 4,
      maxBytes: 4,
      sizeOf: () => 1,
    });
    expect('drainWhile' in channel).toBe(false);
    expect(Reflect.get(channel, 'drainWhile')).toBeUndefined();
  });

  test('internal drainWhile drains partially, settles draining to closed, and survives throwing predicates', async () => {
    const controller = new AbortController();
    const { channel, drainWhile } = createDrainableBoundedChannel<{
      id: number;
      bytes: number;
    }>({
      policy: 'ordered',
      maxItems: 8,
      maxBytes: 100,
      sizeOf: (item) => item.bytes,
      signal: controller.signal,
    });

    channel.offer({ id: 1, bytes: 10 });
    channel.offer({ id: 2, bytes: 20 });
    channel.offer({ id: 3, bytes: 30 });
    channel.offer({ id: 4, bytes: 40 });

    // Partial drain leaves non-matching head intact.
    let takenBytes = 0;
    const firstBatch = drainWhile((item) => {
      if (takenBytes + item.bytes > 30) return false;
      takenBytes += item.bytes;
      return true;
    });
    expect(firstBatch.map((item) => item.id)).toEqual([1, 2]);
    expect(channel.getSnapshot()).toMatchObject({
      state: 'open',
      queuedItems: 2,
      queuedBytes: 70,
      delivered: 2,
    });

    // Throwing predicate after taking one item leaves the throwing head queued and accounting exact.
    let calls = 0;
    expect(() =>
      drainWhile(() => {
        calls += 1;
        if (calls === 2) throw new Error('predicate boom');
        return true;
      }),
    ).toThrow('predicate boom');
    expect(channel.getSnapshot()).toMatchObject({
      state: 'open',
      queuedItems: 1,
      queuedBytes: 40,
      delivered: 3,
    });

    // Draining the final item while in `draining` transitions straight to `closed` and detaches abort.
    expect(channel.close({ mode: 'drain' }).state).toBe('draining');
    expect(drainWhile(() => true).map((item) => item.id)).toEqual([4]);
    expect(channel.getSnapshot()).toMatchObject({
      state: 'closed',
      queuedItems: 0,
      queuedBytes: 0,
      delivered: 4,
    });
    controller.abort();
    expect(channel.getSnapshot().discarded).toBe(0);
    expect(await channel.next()).toEqual({ done: true, value: undefined });
  });

  test('internal drainWhile returns empty when a reader is parked or channel has failed', async () => {
    const { channel, drainWhile } = createDrainableBoundedChannel<number>({
      policy: 'ordered',
      maxItems: 4,
      maxBytes: 4,
      sizeOf: () => 1,
    });
    const parked = channel.next();
    expect(drainWhile(() => true)).toEqual([]);
    channel.offer(7);
    expect(await parked).toEqual({ done: false, value: 7 });

    channel.offer(8);
    channel.fail(new Error('boom'));
    expect(drainWhile(() => true)).toEqual([]);
  });
});

describe('credit window', () => {
  test('credits never overdraw and one lease replenishes exactly once', () => {
    const window = createCreditWindow({ capacityBytes: 10 });
    const six = window.acquire(6);
    expect(six.outcome).toBe('leased');
    expect(window.acquire(5)).toEqual({
      outcome: 'refused',
      reason: 'insufficient-credit',
    });
    expect(window.acquire(11)).toEqual({
      outcome: 'refused',
      reason: 'larger-than-window',
    });
    if (six.outcome === 'leased') {
      six.lease.release();
      six.lease.release();
    }
    expect(window.getSnapshot()).toMatchObject({
      capacityBytes: 10,
      availableBytes: 10,
      leasedBytes: 0,
      acquired: 1,
      refused: 2,
      replenishedBytes: 6,
    });
    window.close();
    expect(window.acquire(1)).toEqual({ outcome: 'refused', reason: 'closed' });
  });
});
