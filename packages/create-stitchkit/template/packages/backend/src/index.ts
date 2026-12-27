import { env } from '@app/config';
import { webOrigins } from '@app/config/addresses';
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
import { authorize } from './lib/access';
import { openStorage } from './lib/storage';
import { createSurface } from './surface';
import { onError } from './transport/errors';

async function main(): Promise<void> {
  const storage = await openStorage();
  const { services, socket, fence, system, closers } = await createSurface();
  const mcp = createMcpHandler({
    serverInfo: {
      name: appDeclaration.identity.slug,
      version: appVersion,
    },
    auth: () => ({ scope: 'public' }),
    // MCP serves the public operations and no other. To offer one behind a scope, pass
    // `{ gate: { beforeHandle: authorize } }` with an identity MCP can carry.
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

  const origins = webOrigins(env);
  const server = createServer({
    groups: [{ pathPrefix: '/api', services }],
    port,
    hostname: env.BIND_HOST,
    cors: origins.length > 0 ? { origin: origins } : undefined,
    // The fence FIRST: hook composition stops at the first hook that answers,
    // so a fence behind anything that can respond is a fence that sometimes
    // does not run.
    hooks: fence
      ? composeLifecycleHooks(fence.hooks, { authorize, onError })
      : { authorize, onError },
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

  // The server owns HTTP and Socket.IO; MCP, the database and the exit code are the
  // application's and close after the drain. A second signal forces this same
  // shutdown, a third hands the signal back to its default disposition.
  bindProcessSignals(server, {
    // The FLOOR comes from the declaration, which is where a supervisor reads
    // it too — one number, not two that can disagree. It is a property of the
    // code: whatever supervises this process must allow at least this much
    // before sending SIGKILL, or the drain never finishes.
    shutdown: { gracePeriodMs: apiRole.drainFloorMs },
    onShutdown: () => system.stopping(),
    onComplete: async (result) => {
      // Bounded on purpose. The supervisor's kill timeout is derived from this
      // budget, so a close that hangs past it turns an orderly shutdown into a
      // SIGKILL — the one ending that runs no cleanup at all.
      const cleanup = await closeWithinBudget([
        { name: 'MCP', close: () => mcp.close() },
        ...closers,
        ...storage,
      ]);
      // Say how the drain ended. Without this an operator sees a process that
      // vanished and an exit code, and cannot tell a clean drain from one the
      // deadline or a second signal cut short.
      console.log(
        `Shutdown ${result.outcome}${result.reason ? ` (${result.reason})` : ''} in ${result.durationMs}ms — ${result.completedRequests} requests completed, ${result.abortedRequests} aborted, ${result.forcedWebSockets} sockets forced`,
      );
      // Reports any close that threw or ran out of time, and ends the process
      // with the code that says so. Nothing follows it.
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
