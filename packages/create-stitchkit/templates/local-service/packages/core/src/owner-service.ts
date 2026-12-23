import { identity, ownerContract } from '@app/shared';
import { implement, type UnixPeer, unixPeerOf } from 'stitchkit/node';
import { AppError } from 'stitchkit/server';
import { verifyPeerApp } from 'stitchkit/service-host/macos';
import type { Access } from './access';

/** Refuses a caller that is not the owner. */
export type OwnerCheck = (ctx: { req?: Request }) => Promise<void>;

/**
 * With a Team ID only the menu bar app signed by it is the owner. Without one it is every program
 * of this user: enough while you develop, not for a service other people install.
 */
export function ownerCheck(teamIdentifier: string | undefined): OwnerCheck {
  if (teamIdentifier === undefined) return async () => undefined;
  // One answer for each connection: `unixPeerOf` gives the same object for all its requests.
  const verified = new WeakSet<UnixPeer>();
  return async (ctx) => {
    const peer = unixPeerOf(ctx);
    if (peer && verified.has(peer)) return;
    try {
      if (!peer) throw new Error('The caller is not known');
      await verifyPeerApp(peer, { bundleIdentifier: identity.appBundle, teamIdentifier });
      verified.add(peer);
    } catch (cause) {
      throw new AppError('OWNER_APP_REQUIRED', {
        status: 403,
        message: `Only the ${identity.name} app may do this`,
        retryable: false,
        cause,
      });
    }
  };
}

/** What the owner decides. */
export function ownerService(access: Access, requireOwner: OwnerCheck) {
  const { clients, journal, overview, feed } = access;
  return implement(ownerContract, {
    overview: async (ctx) => {
      await requireOwner(ctx);
      return overview();
    },
    watch: async (ctx) => {
      await requireOwner(ctx);
      return feed.open();
    },
    allow: async (ctx) => {
      await requireOwner(ctx);
      clients.accept(ctx.input.id);
      return overview();
    },
    deny: async (ctx) => {
      await requireOwner(ctx);
      clients.deny(ctx.input.id);
      return overview();
    },
    revoke: async (ctx) => {
      await requireOwner(ctx);
      clients.revoke(ctx.input.id);
      return overview();
    },
    activity: async (ctx) => {
      await requireOwner(ctx);
      const { before } = ctx.input;
      const page = journal.list(before === undefined ? {} : { before });
      return {
        total: page.total,
        nextBefore: page.nextBefore,
        entries: page.entries.map(({ at, operation, target, outcome, code, client }) => ({
          at,
          operation,
          target,
          outcome,
          code,
          program: client?.name ?? null,
        })),
      };
    },
  });
}
