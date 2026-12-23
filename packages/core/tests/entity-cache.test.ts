import { describe, expect, test } from 'bun:test';
import { type InfiniteData, QueryClient } from '@tanstack/react-query';
import type { Paginated } from '../src/entrypoints/contract';
import {
  type CacheBridgeContext,
  createEntityCacheHandlers,
  type EntityCacheEvent,
  type EntityCacheListShape,
  type EntityCacheMembership,
} from '../src/entrypoints/react';

interface Widget {
  id: string;
  workspaceId: string;
  name: string;
  rank: number;
  secret: string;
}

interface WidgetListItem {
  id: string;
  label: string;
  rank: number;
}

const one: Widget = {
  id: '1',
  workspaceId: 'a',
  name: 'one',
  rank: 1,
  secret: 's1',
};
const two: Widget = {
  id: '2',
  workspaceId: 'a',
  name: 'two',
  rank: 2,
  secret: 's2',
};

const item = (entity: Widget): WidgetListItem => ({
  id: entity.id,
  label: entity.name,
  rank: entity.rank,
});

function handlers(
  shape: EntityCacheListShape,
  updateMissing: 'skip' | 'insert' = 'skip',
  createAt: 'start' | 'end' = 'start',
) {
  return createEntityCacheHandlers<Widget, WidgetListItem>({
    getId: (entity) => entity.id,
    getListItemId: (entry) => entry.id,
    toListItem: item,
    list: {
      key: ['widgets'],
      shape,
      createAt,
      updateMissing,
      compare: (left, right) => left.rank - right.rank,
    },
    detailKey: (event) => ['widgets', event.id],
  });
}

function context(queryClient: QueryClient, fresh: string[] = []): CacheBridgeContext {
  const freshKeys = new Set(fresh.map((id) => JSON.stringify(['widgets', id])));
  return {
    queryClient,
    isFresh: (key) => freshKeys.has(JSON.stringify(key)),
  };
}

describe('createEntityCacheHandlers list-shape matrix', () => {
  test('array: projection, ordering, duplicate create and explicit missing-update policy', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<WidgetListItem[]>(['widgets'], [item(one), item(two)]);
    const cache = handlers('array');
    const zero = { ...one, id: '0', name: 'zero', rank: 0 };

    cache.created(zero, context(queryClient));
    cache.created({ ...zero, name: 'duplicate' }, context(queryClient));
    cache.updated({ ...two, name: 'TWO', rank: -1 }, context(queryClient));
    cache.updated({ ...one, id: 'missing', name: 'missing' }, context(queryClient));

    expect(queryClient.getQueryData<WidgetListItem[]>(['widgets'])).toEqual([
      { id: '2', label: 'TWO', rank: -1 },
      { id: '0', label: 'zero', rank: 0 },
      { id: '1', label: 'one', rank: 1 },
    ]);
    expect(queryClient.getQueryData<Widget>(['widgets', '2'])).toEqual({
      ...two,
      name: 'TWO',
      rank: -1,
    });

    const inserting = handlers('array', 'insert', 'end');
    inserting.updated({ ...one, id: '3', name: 'three', rank: 3 }, context(queryClient));
    expect(
      queryClient.getQueryData<WidgetListItem[]>(['widgets'])?.map((entry) => entry.id),
    ).toEqual(['2', '0', '1', '3']);
  });

  test('paginated: CRUD preserves cursor and extra envelope metadata', () => {
    const queryClient = new QueryClient();
    const page: Paginated<WidgetListItem> & { total: number } = {
      items: [item(one), item(two)],
      nextCursor: 'cursor',
      total: 19,
    };
    queryClient.setQueryData(['widgets'], page);
    const cache = handlers('paginated');

    cache.created({ ...one, id: '3', name: 'three', rank: 3 }, context(queryClient));
    cache.updated({ ...one, name: 'ONE', rank: 4 }, context(queryClient));
    cache.deleted({ id: '2' }, context(queryClient));

    expect(
      queryClient.getQueryData<Paginated<WidgetListItem> & { total: number }>([
        'widgets',
      ]),
    ).toEqual({
      items: [
        { id: '3', label: 'three', rank: 3 },
        { id: '1', label: 'ONE', rank: 4 },
      ],
      nextCursor: 'cursor',
      total: 19,
    });
  });

  test('infinite arrays: updates/deletes cross pages and insertion chooses one edge page', () => {
    const queryClient = new QueryClient();
    const data: InfiniteData<WidgetListItem[]> = {
      pages: [[item(one)], [item(two)]],
      pageParams: [undefined, 'cursor'],
    };
    queryClient.setQueryData(['widgets'], data);
    const cache = handlers('infinite-array', 'insert', 'end');

    cache.created({ ...one, id: '3', name: 'three', rank: 3 }, context(queryClient));
    cache.updated({ ...one, name: 'ONE', rank: 4 }, context(queryClient));
    cache.updated({ ...one, id: '0', name: 'zero', rank: 0 }, context(queryClient));
    cache.deleted(two, context(queryClient));

    expect(queryClient.getQueryData<InfiniteData<WidgetListItem[]>>(['widgets'])).toEqual(
      {
        pages: [
          [{ id: '1', label: 'ONE', rank: 4 }],
          [
            { id: '0', label: 'zero', rank: 0 },
            { id: '3', label: 'three', rank: 3 },
          ],
        ],
        pageParams: [undefined, 'cursor'],
      },
    );
  });

  test('infinite paginated: page envelopes and pageParams survive every mutation', () => {
    const queryClient = new QueryClient();
    const data: InfiniteData<Paginated<WidgetListItem> & { marker: string }> = {
      pages: [
        { items: [item(one)], nextCursor: 'c1', marker: 'first' },
        { items: [item(two)], nextCursor: null, marker: 'last' },
      ],
      pageParams: [undefined, 'c1'],
    };
    queryClient.setQueryData(['widgets'], data);
    const cache = handlers('infinite-paginated');

    cache.created({ ...one, id: '0', name: 'zero', rank: 0 }, context(queryClient));
    cache.updated({ ...two, name: 'TWO', rank: -1 }, context(queryClient));
    cache.deleted({ id: '1' }, context(queryClient));

    expect(
      queryClient.getQueryData<
        InfiniteData<Paginated<WidgetListItem> & { marker: string }>
      >(['widgets']),
    ).toEqual({
      pages: [
        {
          items: [{ id: '0', label: 'zero', rank: 0 }],
          nextCursor: 'c1',
          marker: 'first',
        },
        {
          items: [{ id: '2', label: 'TWO', rank: -1 }],
          nextCursor: null,
          marker: 'last',
        },
      ],
      pageParams: [undefined, 'c1'],
    });
  });
});

function workspaceKey(event: EntityCacheEvent<Widget>): readonly unknown[] {
  if (event.type !== 'deleted') return ['workspace', event.entity.workspaceId, 'widgets'];
  if ('workspaceId' in event.payload && typeof event.payload.workspaceId === 'string') {
    return ['workspace', event.payload.workspaceId, 'widgets'];
  }
  throw new Error('A scoped delete event must carry its entity');
}

describe('scoped keys, detail cache and echo guard', () => {
  test('dynamic keys patch only the event workspace', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<WidgetListItem[]>(
      ['workspace', 'a', 'widgets'],
      [item(one)],
    );
    queryClient.setQueryData<WidgetListItem[]>(
      ['workspace', 'b', 'widgets'],
      [{ id: 'b1', label: 'other', rank: 1 }],
    );
    const cache = createEntityCacheHandlers<Widget, WidgetListItem>({
      getId: (entity) => entity.id,
      getListItemId: (entry) => entry.id,
      toListItem: item,
      list: {
        key: workspaceKey,
        shape: 'array',
        createAt: 'start',
        updateMissing: 'skip',
      },
      detailKey: (event) => [...workspaceKey(event), event.id],
    });

    cache.updated({ ...one, name: 'ONE' }, context(queryClient));

    expect(
      queryClient.getQueryData<WidgetListItem[]>(['workspace', 'a', 'widgets']),
    ).toEqual([{ id: '1', label: 'ONE', rank: 1 }]);
    expect(
      queryClient.getQueryData<WidgetListItem[]>(['workspace', 'b', 'widgets']),
    ).toEqual([{ id: 'b1', label: 'other', rank: 1 }]);
    expect(queryClient.getQueryData<Widget>(['workspace', 'a', 'widgets', '1'])).toEqual({
      ...one,
      name: 'ONE',
    });
  });

  test('fresh detail key skips list and detail writes together', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<WidgetListItem[]>(['widgets'], [item(one)]);
    handlers('array').updated({ ...one, name: 'echo' }, context(queryClient, ['1']));

    expect(queryClient.getQueryData<WidgetListItem[]>(['widgets'])).toEqual([item(one)]);
    expect(queryClient.getQueryData(['widgets', '1'])).toBeUndefined();
  });

  test('custom deleted id remains authoritative', () => {
    interface LegacyEntity {
      key: string;
      name: string;
    }
    const queryClient = new QueryClient();
    queryClient.setQueryData<LegacyEntity[]>(['legacy'], [{ key: 'x', name: 'one' }]);
    const cache = createEntityCacheHandlers<LegacyEntity>({
      getId: (entity) => entity.key,
      getListItemId: (entry) => entry.key,
      toListItem: (entity) => entity,
      getDeletedId: (payload) => ('key' in payload ? payload.key : payload.id),
      list: {
        key: ['legacy'],
        shape: 'array',
        createAt: 'start',
        updateMissing: 'skip',
      },
    });

    cache.deleted({ key: 'x', name: 'one' }, context(queryClient));
    expect(queryClient.getQueryData<LegacyEntity[]>(['legacy'])).toEqual([]);
  });
});

interface Ticket {
  id: string;
  status: 'open' | 'closed';
  rank: number;
}

function ticketMembership(
  event: EntityCacheEvent<Ticket>,
  queryKey: readonly unknown[],
): EntityCacheMembership {
  let status: Ticket['status'];
  if (event.type === 'deleted') {
    if (!('status' in event.payload)) return 'unknown';
    status = event.payload.status;
  } else {
    status = event.entity.status;
  }
  const filter = queryKey[1];
  if (filter !== 'open' && filter !== 'closed') return 'include';
  return status === filter ? 'include' : 'exclude';
}

describe('entity cache membership and total policies', () => {
  test('moves an update across filtered query membership with an explicit total transition', () => {
    const queryClient = new QueryClient();
    const openKey = ['tickets', 'open'];
    const closedKey = ['tickets', 'closed'];
    queryClient.setQueryData(openKey, {
      items: [{ id: '1', status: 'open', rank: 1 }],
      nextCursor: null,
      total: 1,
    });
    queryClient.setQueryData(closedKey, { items: [], nextCursor: null, total: 0 });
    const cache = createEntityCacheHandlers<Ticket>({
      getId: (entity) => entity.id,
      getListItemId: (entity) => entity.id,
      toListItem: (entity) => entity,
      list: {
        key: ['tickets'],
        shape: 'paginated',
        createAt: 'start',
        updateMissing: 'insert',
        membership: { evaluate: ticketMembership },
        total: {
          mode: 'reconcile',
          delta: ({ event, present, membership }) => {
            if (event.type !== 'updated') return 'unknown';
            if (present && membership === 'exclude') return -1;
            if (!present && membership === 'include') return 1;
            return 0;
          },
        },
      },
    });

    cache.updated({ id: '1', status: 'closed', rank: 1 }, context(queryClient));

    expect(queryClient.getQueryData<unknown>(openKey)).toEqual({
      items: [],
      nextCursor: null,
      total: 0,
    });
    expect(queryClient.getQueryData<unknown>(closedKey)).toEqual({
      items: [{ id: '1', status: 'closed', rank: 1 }],
      nextCursor: null,
      total: 1,
    });
  });

  test('deduplicates creates/deletes and invalidates an unknowable unseen delta', () => {
    const queryClient = new QueryClient();
    const key = ['tickets', 'open'];
    queryClient.setQueryData(key, {
      items: [{ id: '1', status: 'open', rank: 1 }],
      nextCursor: 'more',
      total: 4,
    });
    const cache = createEntityCacheHandlers<Ticket>({
      getId: (entity) => entity.id,
      getListItemId: (entity) => entity.id,
      toListItem: (entity) => entity,
      list: {
        key: ['tickets'],
        shape: 'paginated',
        createAt: 'start',
        updateMissing: 'skip',
        membership: { evaluate: ticketMembership, unknown: 'invalidate' },
        total: { mode: 'reconcile', unknown: 'invalidate' },
      },
    });

    cache.created({ id: '1', status: 'open', rank: 1 }, context(queryClient));
    cache.deleted({ id: '1' }, context(queryClient));
    cache.deleted({ id: '1' }, context(queryClient));

    expect(queryClient.getQueryData<unknown>(key)).toEqual({
      items: [],
      nextCursor: 'more',
      total: 3,
    });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  test('updates multiple loaded cursor pages without moving page envelopes or pageParams', () => {
    const queryClient = new QueryClient();
    const key = ['tickets', 'open'];
    const data = {
      pages: [
        { items: [{ id: '1', status: 'open', rank: 1 }], nextCursor: 'c1', total: 2 },
        { items: [{ id: '2', status: 'open', rank: 2 }], nextCursor: null, total: 2 },
      ],
      pageParams: [undefined, 'c1'],
    };
    queryClient.setQueryData(key, data);
    const cache = createEntityCacheHandlers<Ticket>({
      getId: (entity) => entity.id,
      getListItemId: (entity) => entity.id,
      toListItem: (entity) => entity,
      list: {
        key: ['tickets'],
        shape: 'infinite-paginated',
        createAt: 'start',
        updateMissing: 'skip',
        membership: { evaluate: ticketMembership },
        total: { mode: 'reconcile' },
      },
    });

    cache.updated({ id: '2', status: 'closed', rank: 2 }, context(queryClient));
    expect(queryClient.getQueryData<unknown>(key)).toEqual({
      pages: [
        { items: [{ id: '1', status: 'open', rank: 1 }], nextCursor: 'c1', total: 1 },
        { items: [], nextCursor: null, total: 1 },
      ],
      pageParams: [undefined, 'c1'],
    });
  });
});

describe('insertCompare: an order that only a row entering the list needs', () => {
  const byRank = (incoming: WidgetListItem, existing: WidgetListItem) =>
    incoming.rank - existing.rank;
  const placing = (
    shape: EntityCacheListShape,
    createAt: 'start' | 'end',
    updateMissing: 'skip' | 'insert' = 'skip',
  ) =>
    createEntityCacheHandlers<Widget, WidgetListItem>({
      getId: (entity) => entity.id,
      getListItemId: (entry) => entry.id,
      toListItem: item,
      list: { key: ['widgets'], shape, createAt, updateMissing, insertCompare: byRank },
    });
  const widget = (id: string, rank: number): Widget => ({
    ...one,
    id,
    name: `w${id}`,
    rank,
  });
  const ids = (rows: readonly WidgetListItem[] | undefined) => rows?.map((row) => row.id);

  test('a created row goes before the first row it sorts ahead of; no other row moves', () => {
    const queryClient = new QueryClient();
    // The server's order is not rank order: owner-first, then the rest by name.
    const stored = [item(widget('a', 9)), item(widget('b', 1)), item(widget('c', 5))];
    queryClient.setQueryData<WidgetListItem[]>(['widgets'], stored);
    placing('array', 'start').created(widget('n', 3), context(queryClient));
    // 3 sorts ahead of 9 first: it goes to the front, and a, b, c keep their order.
    expect(ids(queryClient.getQueryData<WidgetListItem[]>(['widgets']))).toEqual([
      'n',
      'a',
      'b',
      'c',
    ]);

    queryClient.setQueryData<WidgetListItem[]>(['widgets'], stored);
    placing('array', 'end').created(widget('m', 10), context(queryClient));
    // 10 sorts ahead of none of 9, 1 and 5: it goes last.
    expect(ids(queryClient.getQueryData<WidgetListItem[]>(['widgets']))).toEqual([
      'a',
      'b',
      'c',
      'm',
    ]);
  });

  test('on a list already in the order the result is the one compare gives, ties by createAt', () => {
    const rows = [
      item(widget('a', 1)),
      item(widget('b', 3)),
      item(widget('c', 3)),
      item(widget('d', 7)),
    ];
    for (const createAt of ['start', 'end'] as const) {
      const queryClient = new QueryClient();
      queryClient.setQueryData<WidgetListItem[]>(['widgets'], rows);
      placing('array', createAt).created(widget('n', 3), context(queryClient));
      const sorted = createEntityCacheHandlers<Widget, WidgetListItem>({
        getId: (entity) => entity.id,
        getListItemId: (entry) => entry.id,
        toListItem: item,
        list: {
          key: ['widgets'],
          shape: 'array',
          createAt,
          updateMissing: 'skip',
          compare: (left, right) => left.rank - right.rank,
        },
      });
      const reference = new QueryClient();
      reference.setQueryData<WidgetListItem[]>(['widgets'], rows);
      sorted.created(widget('n', 3), context(reference));
      expect(ids(queryClient.getQueryData<WidgetListItem[]>(['widgets']))).toEqual(
        ids(reference.getQueryData<WidgetListItem[]>(['widgets'])),
      );
    }
  });

  test('an updated row that is already there keeps its place, whatever its new rank', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<WidgetListItem[]>(
      ['widgets'],
      [item(widget('a', 9)), item(widget('b', 1)), item(widget('c', 5))],
    );
    placing('array', 'start').updated(widget('a', 7), context(queryClient));
    // Sorted by rank it would now be b, c, a; the row stays first.
    expect(queryClient.getQueryData<WidgetListItem[]>(['widgets'])).toEqual([
      item(widget('a', 7)),
      item(widget('b', 1)),
      item(widget('c', 5)),
    ]);
  });

  test('an update that finds nothing is placed like a create when updateMissing says insert', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<WidgetListItem[]>(
      ['widgets'],
      [item(widget('a', 2)), item(widget('b', 8))],
    );
    placing('array', 'end', 'insert').updated(widget('z', 5), context(queryClient));
    expect(ids(queryClient.getQueryData<WidgetListItem[]>(['widgets']))).toEqual([
      'a',
      'z',
      'b',
    ]);
  });

  test('in a paged list only the page a create goes to is touched', () => {
    const queryClient = new QueryClient();
    const pages: WidgetListItem[][] = [
      [item(widget('a', 9)), item(widget('b', 1))],
      [item(widget('c', 5)), item(widget('d', 2))],
    ];
    queryClient.setQueryData<InfiniteData<WidgetListItem[]>>(['widgets'], {
      pages,
      pageParams: [0, 1],
    });
    placing('infinite-array', 'end').created(widget('n', 4), context(queryClient));
    const after = queryClient.getQueryData<InfiniteData<WidgetListItem[]>>(['widgets']);
    expect(after?.pages[0]).toBe(pages[0]);
    expect(ids(after?.pages[1])).toEqual(['n', 'c', 'd']);
    expect(after?.pageParams).toEqual([0, 1]);
  });

  test('compare and insertCompare are two answers to one question and are refused together', () => {
    expect(() =>
      createEntityCacheHandlers<Widget, WidgetListItem>({
        getId: (entity) => entity.id,
        getListItemId: (entry) => entry.id,
        toListItem: item,
        // Both at once is a mistake the runtime refuses; the type keeps one shape.
        list: {
          key: ['widgets'],
          shape: 'array',
          createAt: 'start',
          updateMissing: 'skip',
          compare: (left: WidgetListItem, right: WidgetListItem) =>
            left.rank - right.rank,
          insertCompare: byRank,
        },
      }),
    ).toThrow('compare or insertCompare');
  });
});
