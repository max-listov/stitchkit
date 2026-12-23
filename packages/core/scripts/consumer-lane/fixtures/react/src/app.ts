import { version } from 'react';
import { createCursorQuery, createQueryClientFactory } from 'stitchkit/react';

// The lowest React the package declares: the query client and the cursor query run on it.
interface Page {
  items: number[];
  nextCursor: string | null;
}

const queryClient = createQueryClientFactory({ server: () => false })();
const cursors: (string | undefined)[] = [];
const useFeed = createCursorQuery<{ tag: string }, Page>({
  queryKey: ['feed'],
  endpoint: async (args) => {
    cursors.push(args.cursor);
    return { items: [cursors.length], nextCursor: cursors.length < 2 ? 'next' : null };
  },
});
const first = await queryClient.fetchInfiniteQuery(
  useFeed.getFetchOptions({ tag: 'floor' }),
);
if (first.pages[0]?.items[0] !== 1 || cursors[0] !== undefined)
  throw new Error('the cursor query lost its first page');
queryClient.clear();
console.log(`react ${version} consumer: ok`);
