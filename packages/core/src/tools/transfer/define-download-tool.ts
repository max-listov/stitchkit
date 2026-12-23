import type { ZodObject, z } from 'zod';
import { AppError } from '../../contract/errors';
import { ManagedFileRefSchema } from '../../contract/file-ref';
import type { ManagedFileBoundary } from '../../files/boundary';
import { assertTimerMs } from '../../internal/deadline';
import { assertNoLegacyTransports } from '../internal/expose';
import {
  type ManagedNativeToolConfig,
  managedNativeIdentity,
} from '../native-definition';
import {
  defineRuntimeTool,
  type RuntimeToolDefinitionWithOutput,
  type RuntimeToolHandlerContext,
  type RuntimeToolPresenters,
} from '../runtime-tool';
import { DownloadOperationError, runDownloadOperation } from './download-core';
import { managedFileAppError } from './managed-file-error';

export interface DefineDownloadToolConfig<TInput extends ZodObject>
  extends ManagedNativeToolConfig {
  input: TInput;
  resolveUrl: (
    input: z.output<TInput>,
    context: RuntimeToolHandlerContext<TInput>,
  ) => string | null | Promise<string | null>;
  files: ManagedFileBoundary;
  pathFromInput?: (input: z.output<TInput>) => string | undefined;
  allowPrivateHosts?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  present?: RuntimeToolPresenters<z.output<typeof ManagedFileRefSchema>>;
}

/** Define one guarded managed download operation. */
export function defineDownloadTool<TInput extends ZodObject>(
  config: DefineDownloadToolConfig<TInput>,
): RuntimeToolDefinitionWithOutput<
  TInput,
  typeof ManagedFileRefSchema,
  undefined,
  RuntimeToolPresenters<z.output<typeof ManagedFileRefSchema>>
> {
  assertNoLegacyTransports(config, 'defineDownloadTool');
  assertTimerMs('defineDownloadTool timeoutMs', config.timeoutMs);
  return defineRuntimeTool({
    name: config.name ?? 'download',
    description: config.description,
    identity: managedNativeIdentity(config.identity, 'POST'),
    input: config.input,
    output: ManagedFileRefSchema,
    expose: config.expose,
    annotations: config.annotations,
    present: config.present,
    handler: async (context) => {
      const url = await config.resolveUrl(context.input, context);
      if (!url) {
        throw new AppError('DOWNLOAD_NOT_FOUND', {
          message: 'Nothing to download',
          status: 404,
        });
      }
      try {
        return await runDownloadOperation({
          url,
          files: config.files,
          path: config.pathFromInput?.(context.input),
          allowPrivateHosts: config.allowPrivateHosts,
          maxBytes: config.maxBytes,
          timeoutMs: config.timeoutMs,
          signal: context.signal,
        });
      } catch (error) {
        if (error instanceof DownloadOperationError) {
          throw new AppError(error.code, {
            message: `Download failed: ${error.message}`,
            status: error.status,
          });
        }
        const managedError = managedFileAppError(error);
        if (managedError) throw managedError;
        throw error;
      }
    },
  });
}
