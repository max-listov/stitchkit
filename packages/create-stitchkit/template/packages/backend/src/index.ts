import { env } from '@app/config';
import { apiRole, appDeclaration, appVersion } from '@app/config/declaration';
import { serviceSurfacesAreOpen } from '@app/config/variables';
import { wrapInRequestContext } from 'stitchkit/observability';
import {
  bindProcessSignals,
  composeLifecycleHooks,
  createServer,
  generateOpenApiDocument,
  openApiRoute,
} from 'stitchkit/server';
import { createMcpHandler, createMcpHttpRoute } from 'stitchkit/tools/mcp';
import { closeWithinBudget, concludeShutdown } from './cleanup';
import { prisma } from './lib/db';
import { createSurface } from './surface';
import { onError } from './transport/errors';

async function main(): Promise<void> {
  const { services, socket, fence, board, hub } = await createSurface();
  const mcp = createMcpHandler({
    serverInfo: {
      name: appDeclaration.identity.slug,
      version: appVersion,
    },
    auth: () => ({ scope: 'public' }),
    // Every starter contract is public; replace with `{ gate: { beforeHandle } }`
    // when adding authenticated scopes so MCP enforces the same gate as HTTP.
    access: { open: 'public' },
    services,
  });
  const openApi = generateOpenApiDocument({
    info: {
      title: `${appDeclaration.identity.name} API`,
      version: appVersion,
    },
    groups: [{ pathPrefix: '/api', services }],
  });

  const port = env.PORT ?? env.API_PORT;
  if (port === undefined) {
    throw new Error('Set PORT or API_PORT before starting the API role.');
  }

  const server = createServer({
    groups: [{ pathPrefix: '/api', services }],
    port,
    hostname: env.BIND_HOST,
    cors: env.CORS_ORIGIN ? { origin: env.CORS_ORIGIN } : undefined,
    // The fence FIRST: hook composition stops at the first hook that answers,
    // so a fence behind anything that can respond is a fence that sometimes
    // does not run.
    hooks: fence ? composeLifecycleHooks(fence.hooks, { onError }) : { onError },
    logging: { format: env.LOG_FORMAT },
    socket,
    rawRoutes: [
      ...(serviceSurfacesAreOpen(env) ? [openApiRoute('/openapi.json', openApi)] : []),
      createMcpHttpRoute({ path: '/mcp', handler: mcp }),
      {
        method: 'GET',
        path: '/health',
        handler: () => Response.json({ status: 'ok' }),
      },
    ],
    wrapFetch: (fetch) => wrapInRequestContext(fetch),
  });

  // The server owns HTTP and Socket.IO; MCP, Prisma and the exit code are the
  // application's and close after the drain. A second signal forces this same
  // shutdown, a third hands the signal back to its default disposition.
  bindProcessSignals(server, {
    // The FLOOR comes from the declaration, which is where a supervisor reads
    // it too — one number, not two that can disagree. It is a property of the
    // code: whatever supervises this process must allow at least this much
    // before sending SIGKILL, or the drain never finishes.
    shutdown: { gracePeriodMs: apiRole.drainFloorMs },
    onComplete: async (result) => {
      // Bounded on purpose. The supervisor's kill timeout is derived from this
      // budget, so a close that hangs past it turns an orderly shutdown into a
      // SIGKILL — the one ending that runs no cleanup at all.
      const cleanup = await closeWithinBudget([
        { name: 'MCP', close: () => mcp.close() },
        // Stops re-reading for browsers that are already gone, then lets the
        // board finish the writes it accepted and say how many it could not.
        { name: 'watch hub', close: async () => hub.close() },
        { name: 'board', close: () => board.close() },
        { name: 'database', close: () => prisma.$disconnect() },
      ]);
      // Say how the drain ended. Without this an operator sees a process that
      // vanished and an exit code, and cannot tell a clean drain from one the
      // deadline or a second signal cut short.
      console.log(
        `Shutdown ${result.outcome}${result.reason ? ` (${result.reason})` : ''} in ${result.durationMs}ms — ${result.completedRequests} requests completed, ${result.abortedRequests} aborted, ${result.forcedWebSockets} sockets forced`,
      );
      // Sets the code, reports any close that threw, and — if a step is still
      // holding something — ends the process here rather than waiting for a
      // handle that already missed its deadline. Nothing follows it.
      concludeShutdown(cleanup, result.outcome === 'clean');
    },
    onError: (phase, error) => {
      console.error(`Shutdown failed during ${phase}`, error);
      process.exitCode = 1;
    },
  });

  console.log(`API listening on http://${env.BIND_HOST}:${port}`);
}

main().catch((error: unknown) => {
  console.error('API startup failed', error);
  process.exit(1);
});
