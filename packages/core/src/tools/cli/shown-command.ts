/** What the tools of a program say of themselves, as one command that needs no network and no key. */
import { z } from 'zod';
import { ToolDescriptionsSchema } from '../../contract/tool-shown';
import type { ServiceDef } from '../../server/types';
import type { SurfaceRuntimeToolDefinition } from '../internal/surface-projector';
import { toolDescriptions } from '../tool-descriptions';
import { type CliCommandDefinitionWithOutput, defineCliCommand } from './command';

const InputSchema = z.object({});

export interface ShownCommandOptions {
  /** The operations this program serves over MCP itself. */
  readonly services?: readonly ServiceDef[];
  readonly runtimeTools?: readonly SurfaceRuntimeToolDefinition[];
  /** The name of the command. Default: `shown`. */
  readonly name?: string;
  /**
   * The `tools/list` results the program keeps from its servers: `result` of each stored catalog. A
   * value that is no listing lists nothing, so a catalog that was never stored may be `undefined`.
   */
  readonly listed?: () => readonly unknown[] | Promise<readonly unknown[]>;
}

/**
 * `<program> shown`: every tool of the program with its description, as JSON. The environment that
 * started an agent reads it to tell a person about calls that went through MCP, where the log of the
 * conversation has the name, the arguments and the answer, and not the description.
 */
export function defineShownCommand({
  name = 'shown',
  listed,
  services,
  runtimeTools,
}: ShownCommandOptions): CliCommandDefinitionWithOutput<
  typeof InputSchema,
  typeof ToolDescriptionsSchema
> {
  return defineCliCommand({
    name,
    description: 'Print how a person is told about the calls of each tool, as JSON',
    input: InputSchema,
    output: ToolDescriptionsSchema,
    effect: 'read',
    handler: async () =>
      toolDescriptions({ services, runtimeTools, listed: (await listed?.()) ?? [] }),
    present: ({ result }) => `${JSON.stringify(result)}\n`,
  });
}
