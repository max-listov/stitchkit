import type { ZodObject } from 'zod';
import {
  type ForeignSchemaOptions,
  listedInputSchema,
  listedOutputSchema,
} from '../../src/tools/connections/runtime';

/** The Zod schema a listed tool's input becomes, built now. */
export const zodObjectFromJsonSchema = (
  schema: Record<string, unknown> | undefined,
  options?: ForeignSchemaOptions,
): ZodObject => listedInputSchema(schema, options).read();

/** The Zod schema a listed tool's output becomes, built now. */
export const zodOutputFromJsonSchema = (
  schema: Record<string, unknown>,
  options?: ForeignSchemaOptions,
): ZodObject => listedOutputSchema(schema, options).read();
