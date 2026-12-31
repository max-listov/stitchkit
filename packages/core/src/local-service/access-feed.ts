/** What the owner and the programs see of the rights, as it is and as it changes. */
import { createLiveFeed, type LiveFeedReaderView } from '../live/feed';
import type { LiveFeedItem } from '../live/feed-contract';
import { idsOf } from './access-check';
import type { AccessHolders } from './access-contract';
import type {
  AccessGrant,
  AccessGrantView,
  AccessRequest,
  AccessState,
} from './access-declaration';
import type { ActivityJournal } from './activity-journal';

const DAY_MS = 24 * 60 * 60_000;
/** A program may call several times a second, and the count is read by a person. */
const COUNT_EVERY_MS = 500;

/** The state of the rights and its live feeds. */
export function createAccessFeed<TWhere>(parts: {
  access: {
    action(ability: string, action: string): { uncounted?: boolean } | undefined;
  };
  journal: ActivityJournal;
  now: () => number;
  grants: (clientIds?: readonly string[]) => readonly AccessGrant<TWhere>[];
  requests: (clientId?: string) => readonly AccessRequest<TWhere>[];
  /** Whether it opens anything now, for its own holder or for a program that comes under it. */
  isOpen: (holders: AccessHolders, grant: AccessGrant<TWhere>) => boolean;
  isStopped: (clientId: string) => boolean;
  stopped: () => Error;
}) {
  type State = AccessState<TWhere>;
  function state(holders?: AccessHolders): State {
    const ids = holders === undefined ? undefined : idsOf(holders);
    const uses = parts.journal.uses(parts.now() - DAY_MS);
    const view = (grant: AccessGrant<TWhere>): AccessGrantView<TWhere> => {
      const isCounted =
        parts.access.action(grant.ability, grant.action)?.uncounted !== true;
      const use = uses.get(grant.id);
      return {
        ...grant,
        open: parts.isOpen(holders ?? grant.clientId, grant),
        used: isCounted
          ? { lastDay: use?.count ?? 0, lastAt: use?.lastAt ?? null }
          : null,
      };
    };
    return {
      grants: parts.grants(ids).map(view),
      requests: parts.requests(ids?.[0]),
    };
  }

  // A reader that is slow gets the last state and none of those between.
  const feed = createLiveFeed<State, State>({ state, key: () => 'state' });
  const changed = (): void => {
    if (feed.readers > 0) feed.publish(state());
  };
  let counting: ReturnType<typeof setTimeout> | undefined;
  const stopCounting = parts.journal.onChange(() => {
    if (counting !== undefined || feed.readers === 0) return;
    counting = setTimeout(() => {
      counting = undefined;
      changed();
    }, COUNT_EVERY_MS);
    counting.unref();
  });

  /** One program sees what is its own, and nothing when only something else changed. */
  function viewOf(holders: AccessHolders): LiveFeedReaderView<State, State> {
    const ids = idsOf(holders);
    let last = '';
    const own = (all: State): State => {
      if (parts.isStopped(ids[0])) throw parts.stopped();
      return {
        grants: all.grants
          .filter((grant) => ids.includes(grant.clientId))
          .map((grant) => ({ ...grant, open: parts.isOpen(holders, grant) })),
        requests: all.requests.filter((request) => request.clientId === ids[0]),
      };
    };
    return {
      state(all) {
        const seen = own(all);
        last = JSON.stringify(seen);
        return seen;
      },
      change(all) {
        const seen = own(all);
        const text = JSON.stringify(seen);
        if (text === last) return undefined;
        last = text;
        return seen;
      },
    };
  }

  return {
    state,
    changed,
    open: (holders?: AccessHolders): AsyncIterable<LiveFeedItem<State, State>> =>
      holders === undefined ? feed.open() : feed.open(viewOf(holders)),
    close(): void {
      stopCounting();
      clearTimeout(counting);
      feed.close();
    },
  };
}
