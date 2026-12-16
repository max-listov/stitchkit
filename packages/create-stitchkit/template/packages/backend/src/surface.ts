import { env } from '@app/config';
import { createSocketIOServer, createTrustFenceFromEnv } from 'stitchkit/server';
import { type BoardRuntime, openBoard } from './lib/board';
import { bindLive } from './lib/live';
import { createBoardService } from './transport/board-service';
import { createSystemService } from './transport/system-service';

export async function createSurface() {
  const board: BoardRuntime = await openBoard();
  // The fence this deployment answers behind, or nothing.
  //
  // `TRUSTED_HOSTS` has no default and cannot have one: a fence can compare the
  // authority a request addressed against a list, and it cannot invent the list.
  // Unset means no fence, which is honest for a checkout on a laptop and wrong for
  // anything a network can reach.
  //
  // The browser origins are read from `CORS_ORIGIN`, `PUBLIC_WEB_ORIGIN` and
  // `PUBLIC_WEB_HOSTS`, where the deployment already names them. A request the web
  // role forwards arrives with the public address as `Origin` and the internal one
  // as `Host`, and only those names tell it from a forged page.
  const fence = createTrustFenceFromEnv(env);

  const socket = await createSocketIOServer({
    // Named only when the browser genuinely lives elsewhere. Without it no other
    // origin may open the socket, and this app's own needs no permission.
    ...(env.CORS_ORIGIN && { cors: { origin: env.CORS_ORIGIN } }),
    // The socket's own admission point, and the reason the fence has two halves:
    // `/socket.io/*` never reaches a lifecycle hook on either runtime, so a
    // fence installed only in `hooks` would leave open the lane this app pushes
    // its live data over.
    ...(fence && { allowRequest: fence.allowRequest }),
  });

  const live = bindLive(board, socket);

  return {
    socket,
    fence,
    board,
    hub: live.hub,
    services: [createSystemService(), createBoardService(board)],
  };
}
