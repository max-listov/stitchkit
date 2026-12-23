import type { Database } from 'bun:sqlite';
import type { Change, State } from '@app/shared';
import { createLiveFeed } from 'stitchkit/live';

/**
 * The product. These switches are rows of a table; a real service talks to a device here.
 * Whatever it is, the state changes and is published in one turn, without an `await` between.
 */
export function createSwitches(db: Database) {
  const rows = db.query<{ name: string; is_on: number }, []>(
    'SELECT name, is_on FROM switches',
  );
  const state = (): State => ({
    switches: Object.fromEntries(rows.all().map((row) => [row.name, row.is_on === 1])),
  });
  const feed = createLiveFeed<State, Change>({ state });
  const write = db.query(
    `INSERT INTO switches (name, is_on) VALUES ($name, $on)
      ON CONFLICT (name) DO UPDATE SET is_on = excluded.is_on`,
  );
  return {
    state,
    feed,
    set(change: Change): Change {
      write.run({ name: change.name, on: change.on ? 1 : 0 });
      feed.publish(change);
      return change;
    },
  };
}

export type Switches = ReturnType<typeof createSwitches>;
