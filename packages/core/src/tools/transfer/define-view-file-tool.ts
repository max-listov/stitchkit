import type { z } from 'zod';
import type { AgentToolModelOutput } from '../../agent-parts/model';
import { assertTimerMs } from '../../internal/deadline';
import { assertNoLegacyTransports } from '../internal/expose';
import {
  type ManagedNativeToolConfig,
  managedNativeIdentity,
} from '../native-definition';
import {
  defineRuntimeTool,
  type RuntimeMcpPresentation,
  type RuntimeToolDefinitionWithOutput,
  type RuntimeToolPresenters,
} from '../runtime-tool';
import { runViewFileOperation, type ViewFileOptions } from './view-file';
import { ViewFileInputSchema, ViewFileOutputSchema } from './view-file-contract';

export interface DefineViewFileToolConfig
  extends ManagedNativeToolConfig,
    ViewFileOptions {
  present?: RuntimeToolPresenters<z.output<typeof ViewFileOutputSchema>>;
}

/** Define one protected managed multimodal media-inspection operation. */
export function defineViewFileTool(
  config: DefineViewFileToolConfig,
): RuntimeToolDefinitionWithOutput<
  typeof ViewFileInputSchema,
  typeof ViewFileOutputSchema,
  undefined,
  RuntimeToolPresenters<z.output<typeof ViewFileOutputSchema>>
> {
  assertNoLegacyTransports(config, 'defineViewFileTool');
  assertTimerMs('defineViewFileTool timeoutMs', config.timeoutMs);
  const defaults: RuntimeToolPresenters<z.output<typeof ViewFileOutputSchema>> = {
    mcp: (output): RuntimeMcpPresentation => ({ content: output.content }),
    agent: (output): AgentToolModelOutput => ({
      type: 'content',
      value: output.content.map((part) => {
        if (part.type === 'text') return part;
        return {
          type: 'file',
          data: { type: 'data', data: part.data },
          mediaType: part.mimeType,
        };
      }),
    }),
  };

  return defineRuntimeTool({
    name: config.name ?? 'view_file',
    description: config.description,
    identity: managedNativeIdentity(config.identity, 'GET'),
    input: ViewFileInputSchema,
    output: ViewFileOutputSchema,
    expose: config.expose,
    annotations: config.annotations ?? {
      title: 'View Media',
      readOnlyHint: true,
      idempotentHint: true,
    },
    present: { ...defaults, ...config.present },
    handler: (context) =>
      runViewFileOperation(
        context.input.paths,
        {
          files: config.files,
          allowPrivateHosts: config.allowPrivateHosts,
          timeoutMs: config.timeoutMs,
        },
        context.signal,
      ),
  });
}
