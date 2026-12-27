import { type Board, boardContract, type Note } from '@app/shared';
import { implement } from 'stitchkit/server';
import { database } from './db';
import type { Feature } from './feature';

const SHOWN = 50;

/**
 * One reader for the plain `GET` and for the watched read, so a watching page and a
 * fetching one never disagree.
 */
function read(): Board {
  const items = database()
    .query<Note, [number]>(
      'SELECT id, body, posted_at AS postedAt FROM notes ORDER BY id DESC LIMIT ?',
    )
    .all(SHOWN);
  const count = database()
    .query<{ total: number }, []>('SELECT count(*) AS total FROM notes')
    .get();
  return { items, total: count?.total ?? 0 };
}

export function openBoard(): Feature {
  const listeners = new Set<() => void>();
  return {
    service: implement(boardContract, {
      list: read,
      post: ({ input }) => {
        database()
          .query('INSERT INTO notes (id, body, posted_at) VALUES ($id, $body, $postedAt)')
          .run({
            id: Bun.randomUUIDv7(),
            body: input.body,
            postedAt: new Date().toISOString(),
          });
        // After the write is stored, never before: whoever wakes up reads at once.
        for (const changed of listeners) changed();
        return read();
      },
    }),
    reads: ['list'],
    watched: [
      {
        action: 'list',
        read,
        onChange: (changed) => {
          listeners.add(changed);
          return () => listeners.delete(changed);
        },
      },
    ],
  };
}
