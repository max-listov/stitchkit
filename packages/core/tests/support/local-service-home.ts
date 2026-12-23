/** A small local service, as the guide builds one: clients, one lamp state and its live feed. */
import { z } from 'zod';
import { defineContract } from '../../src/entrypoints/contract';
import { createLiveFeed, liveFeedStream } from '../../src/entrypoints/live';
import { createLocalClientStore } from '../../src/entrypoints/local-service';
import { createServer, implement } from '../../src/entrypoints/server';
import { localServiceDatabase } from './local-service-database';

const HomeSchema = z.object({ lamp: z.boolean() });

export const homeContract = defineContract(
  { prefix: 'home' },
  {
    connect: {
      method: 'POST',
      path: '/connect',
      desc: 'Become a client',
      input: z.object({ name: z.string() }),
      output: z.object({ key: z.string() }),
    },
    whoami: {
      method: 'GET',
      path: '/whoami',
      desc: 'The calling client',
      output: z.object({ id: z.string(), session: z.string().nullable() }),
    },
    set: {
      method: 'POST',
      path: '/set',
      desc: 'Switch the lamp',
      input: z.object({ on: z.boolean() }),
      output: HomeSchema,
    },
    watch: {
      method: 'GET',
      path: '/watch',
      desc: 'The lamp, and each change',
      stream: liveFeedStream({ state: HomeSchema, change: z.boolean() }),
    },
  },
);

export function serveHome(socketPath: string, database = localServiceDatabase()) {
  let lamp = false;
  let switched = 0;
  const clients = createLocalClientStore({
    db: database,
    policySchema: z.object({}),
    defaults: {},
    widens: () => false,
    keyPrefix: 'home_',
  });
  const feed = createLiveFeed<z.infer<typeof HomeSchema>, boolean>({
    state: () => ({ lamp }),
  });
  const caller = (ctx: { req?: Request }) => clients.authenticate(ctx.req ?? '');
  const server = createServer({
    unix: { path: socketPath, mode: 0o600 },
    services: [
      implement(homeContract, {
        connect: ({ input }) => ({ key: clients.connect(input).key }),
        whoami: (ctx) => ({
          id: caller(ctx).id,
          session: ctx.req?.headers.get('x-client-session') ?? null,
        }),
        set: (ctx) => {
          caller(ctx);
          switched += 1;
          lamp = ctx.input.on;
          feed.publish(lamp);
          return { lamp };
        },
        watch: (ctx) => {
          caller(ctx);
          return feed.open();
        },
      }),
    ],
  });
  return {
    database,
    clients,
    switched: () => switched,
    async stop() {
      feed.close();
      await server.shutdown({ gracePeriodMs: 100 });
    },
  };
}
