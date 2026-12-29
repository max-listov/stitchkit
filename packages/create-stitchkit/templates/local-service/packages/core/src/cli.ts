#!/usr/bin/env bun
import {
  createAppClient,
  identity,
  ownerContract,
  serviceContract,
  statePaths,
} from '@app/shared';
import { type ClientFetch, createHttpClient } from 'stitchkit';
import { createCli, defineCliCommand } from 'stitchkit/cli';
import { connectLocalService } from 'stitchkit/local-service';
import { implementRemote } from 'stitchkit/remote';
import { z } from 'zod';
import packageJson from '../../../package.json';
import { readEnvironment, readStateDirectory } from './env';
import { loadOnDemand } from './load-on-demand';

/** A client over the socket; the host of the URL only fills the place. */
const http = (fetch: ClientFetch) =>
  createHttpClient({ baseUrl: 'http://service', fetch });

/** The client every other product gets from `@app/sdk`; the command line and the agents use it too. */
const connectAs = (name: string) =>
  createAppClient({
    name,
    policy: { control: true },
    stateDirectory: readStateDirectory(),
  });

/** Runs until a signal stops it: what launchd, systemd or you start. */
async function runService(): Promise<void> {
  // load-on-demand: the service takes 160 ms to load, and one command of the program runs it.
  const { serve } = await loadOnDemand(() => import('./serve'));
  const service = await serve(readEnvironment());
  const stopped = Promise.withResolvers<void>();
  const stop = () => {
    service.stop().then(stopped.resolve, stopped.reject);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  await stopped.promise;
}

/** The same operations as tools for an agent, over standard input and output. */
async function runMcp(): Promise<void> {
  // load-on-demand: the protocol takes 120 ms to load, and only this command speaks it.
  const { createStdioMcpServer, bindStdioProcessSignals } = await loadOnDemand(
    () => import('stitchkit/tools/mcp'),
  );
  const client = connectAs('mcp');
  const stdio = await createStdioMcpServer({
    serverInfo: { name: identity.slug, version: packageJson.version },
    auth: undefined,
    services: [implementRemote(serviceContract, http(client.fetch))],
    access: { open: 'remote' },
  });
  await bindStdioProcessSignals(stdio, {}).promise.finally(client.close);
}

const long = (name: string, description: string, run: () => Promise<void>) =>
  defineCliCommand({
    name,
    description,
    input: z.object({}),
    output: z.object({ stopped: z.literal(true) }),
    handler: async () => {
      await run();
      return { stopped: true as const };
    },
  });

const [command] = process.argv.slice(2);
if (command === 'serve' || command === 'mcp') {
  // Neither answers with a result, so neither goes through the command runner.
  await (command === 'serve' ? runService() : runMcp());
  process.exit();
}

// Neither opens anything before a command calls, so `--help` works without the service.
const program = connectAs('cli');
/** The mode of this socket's file guards it, so it asks for no key. */
const owner = connectLocalService({
  socketPath: statePaths(readStateDirectory()).ownerSocket,
  contracts: {},
  key: null,
});

try {
  await createCli({
    name: identity.slug,
    version: packageJson.version,
    commands: [
      long('serve', 'Run the service until it is stopped', runService),
      long(
        'mcp',
        'Serve the operations as MCP tools over standard input and output',
        runMcp,
      ),
    ],
    access: { open: 'remote' },
    services: [
      implementRemote(serviceContract, http(program.fetch)),
      implementRemote(ownerContract, http(owner.fetch)),
    ],
  });
} finally {
  await Promise.all([program.close(), owner.close()]);
}
