import { randomUUID } from 'node:crypto';
import { ChangeSchema, type Policy, serviceContract } from '@app/shared';
import type { LocalClient } from 'stitchkit/local-service';
import { AppError, extractReportedClient, implement } from 'stitchkit/server';
import type { Access } from './access';
import type { Switches } from './switches';

/** What programs may do, each with the key it was given. */
export function programService(access: Access, switches: Switches) {
  const { clients, journal, receipts } = access;
  const caller = (ctx: { req?: Request }): LocalClient<Policy> =>
    clients.authenticate(ctx.req ?? '');

  return implement(serviceContract, {
    connect: ({ input }) => {
      const { key, request } = clients.connect({
        name: input.name,
        ...(input.policy && { policy: input.policy }),
      });
      return { key, waitsForOwner: request !== null };
    },
    me: (ctx) => {
      const { id, name, policy } = caller(ctx);
      return { id, name, policy };
    },
    ask: (ctx) => ({
      waitsForOwner: clients.requestPolicy(caller(ctx).id, ctx.input) !== null,
    }),
    list: (ctx) => {
      caller(ctx);
      return switches.state();
    },
    watch: (ctx) => {
      caller(ctx);
      return switches.feed.open({
        // Asked again whenever the state is given, so a revoked program reads no further.
        state(state) {
          caller(ctx);
          return state;
        },
      });
    },
    set: async (ctx) => {
      const client = caller(ctx);
      const { requestId = randomUUID(), name, on } = ctx.input;
      const reported = ctx.req && extractReportedClient(ctx.req);
      const entry = journal.begin({
        operation: 'set',
        kind: 'change',
        target: name,
        client,
        origin: {
          ...(reported?.harness && { agent: reported.harness }),
          ...(reported?.session && { session: reported.session }),
        },
      });
      const outcome = await receipts.run(
        {
          clientId: client.id,
          requestId,
          operation: 'set',
          input: { name, on },
          result: ChangeSchema,
        },
        (command) => {
          if (!client.policy.control)
            throw new AppError('CONTROL_NOT_ALLOWED', {
              status: 403,
              message: 'The owner has not allowed this program to switch',
              retryable: false,
            });
          // From here on the device may have acted: call `sent` right before you talk to it.
          command.sent();
          return switches.set({ name, on });
        },
      );
      if (outcome.state === 'succeeded') {
        journal.finish(entry, { outcome: outcome.state });
        return outcome.result;
      }
      journal.finish(entry, { outcome: outcome.state, code: outcome.code });
      throw new AppError(outcome.code, {
        status: outcome.state === 'rejected' ? 403 : 502,
        message: outcome.message,
        retryable: outcome.retryable ?? false,
        details: { outcome: outcome.state },
      });
    },
  });
}
