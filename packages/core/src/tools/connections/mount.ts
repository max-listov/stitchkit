import { listedSchemaOf } from '../internal/listed-schema';
import type { RuntimeToolDefinition } from '../runtime-tool';
import { ConnectionBudgetExceededError } from './errors';
import { connectionInstanceId } from './instance';
import { mountMcpConnection } from './mcp';
import { isMcpStdioTransport } from './mcp-stdio-process';
import { mountOpenApiConnection } from './openapi';
import { reportSkippedConnectionTool } from './runtime';
import type {
  ConnectionDefinition,
  ConnectionMountOptions,
  MountedConnections,
} from './types';

async function closeAll(closers: readonly (() => Promise<void>)[]): Promise<void> {
  const results = await Promise.allSettled(closers.map((close) => close()));
  const rejected = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (rejected) throw rejected.reason;
}

/**
 * Mount external MCP servers and OpenAPI specs as the same
 * `RuntimeToolDefinition`s our own operations produce, so `mountAgent` runs
 * them through the canonical lifecycle, hooks and approval path.
 *
 * Discovery reads each server's `tools/list` or OpenAPI document; for local stdio
 * MCP connections, the spawned server process stays alive until `close()` is called.
 */
export async function mountConnections(
  connections: readonly ConnectionDefinition[],
  options: ConnectionMountOptions = {},
): Promise<MountedConnections> {
  const tools: RuntimeToolDefinition[] = [];
  const closers: Array<() => Promise<void>> = [];
  const onSkipped = options.onSkippedTool ?? reportSkippedConnectionTool;
  try {
    for (const connection of connections) {
      const instanceId = instanceIdOf(connection);
      if (connection.kind === 'mcp') {
        const mounted = await mountMcpConnection(connection, instanceId, onSkipped);
        closers.push(mounted.close);
        tools.push(...mounted.tools);
      } else {
        const mounted = await mountOpenApiConnection(connection, instanceId, onSkipped);
        tools.push(...mounted);
      }
    }
    const limit = options.budget?.maxTools;
    if (limit !== undefined && tools.length > limit) {
      throw new ConnectionBudgetExceededError(limit, tools.length);
    }
    const schemaLimit = options.budget?.maxSchemaBytes;
    if (schemaLimit !== undefined) {
      const schemaBytes = tools.reduce(
        (total, tool) => total + (listedSchemaOf(tool)?.bytes ?? 0),
        0,
      );
      if (schemaBytes > schemaLimit) {
        throw new ConnectionBudgetExceededError(schemaLimit, schemaBytes, 'schema bytes');
      }
    }
  } catch (error) {
    await closeAll(closers).catch(() => undefined);
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    tools,
    close: () => {
      closing ??= closeAll(closers);
      return closing;
    },
  };
}

function instanceIdOf(connection: ConnectionDefinition): string {
  let target: string;
  if (connection.kind === 'mcp') {
    target = isMcpStdioTransport(connection.transport)
      ? `stdio:${connection.transport.command}:${connection.transport.cwd}`
      : connection.transport.url;
  } else if (connection.baseUrl) {
    target = connection.baseUrl;
  } else if (typeof connection.spec === 'string') {
    target = connection.spec;
  } else {
    target = JSON.stringify(connection.spec);
  }
  return connectionInstanceId(connection.name, target, connection.instanceKey);
}
