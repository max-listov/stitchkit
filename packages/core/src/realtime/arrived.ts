/**
 * How each side of a socket reads what the other one sent.
 *
 * A client reads forgivingly: a released app outlives the server it was built with, and a field
 * that server gained later must not cost the app the whole event. A server reads its clients by the
 * author's schema. → ADR 0404.
 */
import type { z } from 'zod';
import { forgivingSchema } from '../internal/forgiving-schema';
import type { RealtimeEventDefinition, RealtimeRejectDirection } from './contract';

export function parseArrived<TSchema extends z.ZodType>(
  schema: TSchema,
  value: unknown,
  direction: RealtimeRejectDirection,
): z.ZodSafeParseResult<z.output<TSchema>> {
  const read = direction === 'client-inbound' ? forgivingSchema(schema) : schema;
  return read.safeParse(value);
}

/**
 * An event that asks for an answer is a question to the client. It is read by the author's schema:
 * acting on a question with a part of it ignored is worse than refusing it, and the refusal is read
 * by whoever asked.
 */
export function parseArrivedArguments(
  definition: RealtimeEventDefinition,
  values: unknown[],
  direction: RealtimeRejectDirection,
): z.ZodSafeParseResult<unknown[]> {
  return definition.ack
    ? definition.args.safeParse(values)
    : parseArrived(definition.args, values, direction);
}
