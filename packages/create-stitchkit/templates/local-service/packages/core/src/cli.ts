#!/usr/bin/env bun
import {
  connect,
  identity,
  ownerContract,
  serviceContract,
  statePaths,
} from '@app/shared';
import { type ClientFetch, createHttpClient } from 'stitchkit';
import { createCli, defineCliCommand } from 'stitchkit/cli';
import { implementRemote } from 'stitchkit/remote';
import { createUnixClientTransport } from 'stitchkit/server';
import { z } from 'zod';
import packageJson from '../../../package.json';
import { readEnvironment } from './env';
import { loadOnDemand } from './load-on-demand';

/** Closed after the command, whichever way it ends. */
const closing: (() => Promise<void>)[] = [];

/** A client over the socket; the host of the URL only fills the place. */
const http = (fetch: ClientFetch) =>
  createHttpClient({ baseUrl: 'http://service', fetch });

function once<Value>(make: () => Promise<Value>): () => Promise<Value> {
  let made: Promise<Value> | undefined;
  return () => {
    made ??= make();
    return made;
  };
}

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
  const { fetch, close } = await connect({ program: 'mcp', policy: { control: true } });
  closing.push(close);
  const stdio = await createStdioMcpServer({
    serverInfo: { name: identity.slug, version: packageJson.version },
    auth: undefined,
    services: [implementRemote(serviceContract, http(fetch))],
    access: { open: 'remote' },
  });
  await bindStdioProcessSignals(stdio, {}).promise;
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
  await (command === 'serve' ? runService() : runMcp()).finally(() =>
    Promise.all(closing.map((close) => close())),
  );
  process.exit();
}

/** Connects when the first command needs it, so `--help` works without the service. */
const program = once(async () => {
  const connection = await connect({ program: 'cli', policy: { control: true } });
  closing.push(connection.close);
  return connection.fetch;
});
const owner = once(async () => {
  const transport = createUnixClientTransport({ socketPath: statePaths().ownerSocket });
  closing.push(transport.close);
  return transport.fetch;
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
      implementRemote(
        serviceContract,
        http(async (...call) => (await program())(...call)),
      ),
      implementRemote(
        ownerContract,
        http(async (...call) => (await owner())(...call)),
      ),
    ],
  });
} finally {
  await Promise.all(closing.map((close) => close()));
}
