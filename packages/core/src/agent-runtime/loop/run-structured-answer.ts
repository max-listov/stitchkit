/** What `completeObject` asks a model for, and whether an answer is that object. */
import type { z } from 'zod';
import {
  type AgentModelResponseFormat,
  AgentModelResponseFormatSchema,
} from '../../agent-parts/model';
import { isRecord } from '../../internal/typed';
import { mapSubschemas } from '../../json-schema/keywords';
import { zodToAgentInputJsonSchema } from '../../tools/define-agent-tool';
import type { AgentModelFinishReason } from '../providers/models-driver';
import type { AgentStepResult } from '../providers/models-driver-step';
import { stripStrictOptionalNulls } from '../providers/provider-json-schema';
import { isObjectSchemaType } from '../providers/provider-json-schema-strip';
import type { AgentUsage } from '../schemas';
import {
  AgentStructuredOutputError,
  type AgentStructuredOutputErrorReason,
} from './run-complete-types';

/** The text a model finished with, and what it cost to get there. */
export interface FinishedAnswer {
  readonly finishReason: AgentModelFinishReason;
  readonly text: string;
  readonly usage: AgentUsage;
  readonly steps: readonly AgentStepResult[];
}

export interface StructuredAnswer<TOutput> {
  readonly responseFormat: AgentModelResponseFormat;
  /** The object of the answer, or the refusal `completeObject` ends with. */
  read(
    answer: FinishedAnswer,
  ): { readonly object: TOutput } | { readonly refusal: AgentStructuredOutputError };
}

/** A finish that leaves no whole object, whatever text came before it. */
const UNFINISHED: Partial<
  Record<AgentModelFinishReason, readonly [AgentStructuredOutputErrorReason, string]>
> = {
  length: ['truncated', 'was truncated before completion'],
  'tool-calls': ['tool-calls', 'did not complete before step limit or stop policy'],
  'content-filter': ['content-filter', 'was blocked by content filter'],
  error: ['provider-error', 'stopped due to a provider error'],
  interrupted: ['interrupted', 'was interrupted before completion'],
};

function closeStrictObjectNodes(node: Record<string, unknown>): Record<string, unknown> {
  const out = mapSubschemas(node, { schema: closeStrictObjectNodes });
  if (
    isObjectSchemaType(out.type) &&
    isRecord(out.properties) &&
    out.additionalProperties === undefined
  ) {
    out.additionalProperties = false;
  }
  return out;
}

export function createStructuredAnswer<TSchema extends z.ZodType>(input: {
  readonly schema: TSchema;
  readonly schemaName: string | undefined;
  readonly schemaDescription: string | undefined;
  readonly strict: boolean;
}): StructuredAnswer<z.infer<TSchema>> {
  const jsonSchema = zodToAgentInputJsonSchema(input.schema);
  return {
    responseFormat: AgentModelResponseFormatSchema.parse({
      type: 'json-schema',
      name: input.schemaName ?? 'output',
      schema: input.strict ? closeStrictObjectNodes(jsonSchema) : jsonSchema,
      ...(input.schemaDescription !== undefined && {
        description: input.schemaDescription,
      }),
      strict: input.strict,
    }),
    read({ finishReason, text, usage, steps }) {
      const refuse = (
        reason: AgentStructuredOutputErrorReason,
        message: string,
        cause?: unknown,
      ) => ({
        refusal: new AgentStructuredOutputError(`Structured output ${message}`, {
          reason,
          finishReason,
          rawText: text,
          usage,
          steps,
          ...(cause !== undefined && { cause }),
        }),
      });
      const unfinished = UNFINISHED[finishReason];
      if (unfinished) {
        const [reason, message] = unfinished;
        return refuse(reason, `${message} (finishReason: ${finishReason})`);
      }
      const trimmed = text.trim();
      if (trimmed.length === 0) return refuse('empty', 'was empty');
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (cause) {
        return refuse('invalid-json', 'is not valid JSON', cause);
      }
      const validated = input.schema.safeParse(
        input.strict ? stripStrictOptionalNulls(parsed, jsonSchema) : parsed,
      );
      return validated.success
        ? { object: validated.data }
        : refuse('schema-mismatch', 'failed schema validation', validated.error);
    },
  };
}
