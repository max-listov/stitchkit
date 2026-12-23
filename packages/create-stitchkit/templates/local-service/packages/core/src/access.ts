import type { Database } from 'bun:sqlite';
import { type Overview, type Policy, PolicySchema } from '@app/shared';
import { createLiveFeed } from 'stitchkit/live';
import {
  createActivityJournal,
  createCommandReceipts,
  createLocalClientStore,
} from 'stitchkit/local-service';
import type { Log } from './log';

/** Who may call, what ran once, and what happened. */
export function createAccess(db: Database, logger: Log) {
  const clients = createLocalClientStore<Policy>({
    db,
    policySchema: PolicySchema,
    // A new program may look. To show it nothing before you have seen it, narrow this.
    defaults: { control: false },
    widens: (current, next) => next.control && !current.control,
    keyPrefix: 'svc_',
    logger,
  });
  const receipts = createCommandReceipts({ db, logger });
  const journal = createActivityJournal({ db, logger });

  const overview = (): Overview => ({
    programs: clients.list().map(({ id, name, policy, lastUsedAt }) => ({
      id,
      name,
      policy,
      lastUsedAt,
    })),
    questions: clients.waiting().map(({ id, client, policy, expiresAt }) => ({
      id,
      program: client.name,
      policy,
      expiresAt,
    })),
  });
  const feed = createLiveFeed<Overview, Overview>({ state: overview });
  clients.onChange(() => feed.publish(overview()));

  return { clients, receipts, journal, overview, feed };
}

export type Access = ReturnType<typeof createAccess>;
