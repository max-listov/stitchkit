import { describe, expect, test } from 'bun:test';
import { mapConcurrently } from '../src/entrypoints/primitives';

/** Work that ends when the test says so. */
function gate() {
  const open = new Map<number, PromiseWithResolvers<string>>();
  return {
    started: () => [...open.keys()],
    run: (item: number) => {
      const waits = Promise.withResolvers<string>();
      open.set(item, waits);
      return waits.promise;
    },
    end: async (item: number) => {
      open.get(item)?.resolve(`done ${item}`);
      await Bun.sleep(0);
    },
    fail: async (item: number, error: unknown) => {
      open.get(item)?.reject(error);
      await Bun.sleep(0);
    },
  };
}

describe('mapConcurrently', () => {
  test('no more than the limit runs at once, and the answers keep the order', async () => {
    const work = gate();
    const done = mapConcurrently([10, 20, 30, 40], { limit: 2, run: work.run });
    expect(work.started()).toEqual([10, 20]);
    await work.end(20);
    expect(work.started()).toEqual([10, 20, 30]);
    await work.end(30);
    await work.end(40);
    expect(work.started()).toEqual([10, 20, 30, 40]);
    await work.end(10);
    expect(await done).toEqual(['done 10', 'done 20', 'done 30', 'done 40']);
  });

  test('every item runs once, an undefined one and an undefined answer included', async () => {
    const seen: number[] = [];
    const answers = await mapConcurrently([undefined, 'a', undefined], {
      limit: 8,
      run: async (item, { index }) => {
        seen.push(index);
        return item;
      },
    });
    expect(seen).toEqual([0, 1, 2]);
    expect(answers).toEqual([undefined, 'a', undefined]);
    expect(await mapConcurrently([], { limit: 1, run: async () => 1 })).toEqual([]);
  });

  test('a failure stops the later items, and the first item of the list that fails is the answer', async () => {
    const work = gate();
    const signals: AbortSignal[] = [];
    let settled = false;
    const done = mapConcurrently([1, 2, 3, 4], {
      limit: 3,
      run: (item, { signal }) => {
        signals.push(signal);
        return work.run(item);
      },
    });
    const watched = done.catch((error: unknown) => error).finally(() => (settled = true));
    await work.fail(2, new Error('the second one broke first'));
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false, true]);
    await work.fail(3, new Error('stopped because of it'));
    expect(settled).toBe(false);
    const cause = new Error('a loop would have stopped here');
    await work.fail(1, cause);
    expect(await watched).toBe(cause);
    expect(work.started()).toEqual([1, 2, 3]);
  });

  test('a stopped item does not hide the failure that stopped it', async () => {
    const work = gate();
    const done = mapConcurrently([1, 2, 3], { limit: 3, run: work.run });
    const watched = done.catch((error: unknown) => error);
    const cause = new Error('the second one broke');
    await work.fail(2, cause);
    await work.fail(3, new Error('process stopped'));
    await work.end(1);
    expect(await watched).toBe(cause);
  });

  test('the caller stops the work and gets its own reason', async () => {
    const work = gate();
    const caller = new AbortController();
    const done = mapConcurrently([1, 2], {
      limit: 1,
      signal: caller.signal,
      run: work.run,
    });
    const reason = new Error('the person closed the window');
    const refused = done.catch((error: unknown) => error);
    caller.abort(reason);
    await work.end(1);
    expect(await refused).toBe(reason);
    expect(work.started()).toEqual([1]);

    const late = gate();
    await expect(
      mapConcurrently([1], { limit: 1, signal: caller.signal, run: late.run }),
    ).rejects.toBe(reason);
    expect(late.started()).toEqual([]);
  });

  test('a limit that is not a count is refused before anything runs', async () => {
    const work = gate();
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(mapConcurrently([1], { limit, run: work.run })).rejects.toThrow(
        'mapConcurrently limit must be a positive safe integer',
      );
    }
    expect(work.started()).toEqual([]);
  });
});
