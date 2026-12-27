import { env } from '@app/config';
import { webOrigins } from '@app/config/addresses';
import { createSocketIOServer, createTrustFenceFromEnv } from 'stitchkit/server';
import type { CleanupStep } from './cleanup';
import { openFeatures } from './features';
import { bindLive } from './lib/live';
import { openSystem } from './lib/system';

/** Everything the API role offers, before anything listens. */
export async function createSurface() {
  // The fence this deployment answers behind, or nothing.
  //
  // `TRUSTED_HOSTS` has no default and cannot have one: a fence can compare the
  // authority a request addressed against a list, and it cannot invent the list.
  // Unset means no fence, which is honest for a checkout on a laptop and wrong for
  // anything a network can reach.
  //
  // The browser origins are the web role's addresses, which the deployment already
  // names. A request the web
  // role forwards arrives with the public address as `Origin` and the internal one
  // as `Host`, and only those names tell it from a forged page.
  const origins = webOrigins(env);
  const fence = createTrustFenceFromEnv({
    TRUSTED_HOSTS: env.TRUSTED_HOSTS,
    CORS_ORIGIN: origins.join(','),
    PUBLIC_WEB_HOSTS: env.PUBLIC_WEB_HOSTS,
  });

  const socket = await createSocketIOServer({
    // Named only when the browser genuinely lives elsewhere. Without it no other
    // origin may open the socket, and this app's own needs no permission.
    ...(origins.length > 0 && { cors: { origin: origins } }),
    // The socket's own admission point, and the reason the fence has two halves:
    // `/socket.io/*` never reaches a lifecycle hook on either runtime, so a
    // fence installed only in `hooks` would leave open the lane this app pushes
    // its live data over.
    ...(fence && { allowRequest: fence.allowRequest }),
  });

  const system = openSystem();
  const features = [system, ...(await openFeatures({ socket }))];
  const hub = bindLive(features, socket);

  // The order they close in: the hub stops asking before the features it asks go.
  const closers: CleanupStep[] = [
    { name: 'watch hub', close: async () => hub.close() },
    ...features.flatMap(({ service, close }) =>
      close ? [{ name: service.name, close }] : [],
    ),
  ];

  return {
    socket,
    fence,
    system,
    features,
    services: features.map(({ service }) => service),
    closers,
    /** For a program that only looks at the surface and never listens. */
    async close(): Promise<void> {
      await Promise.allSettled(closers.map(({ close }) => close()));
      await socket.close();
    },
  };
}
