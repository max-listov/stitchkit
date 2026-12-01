/**
 * `VALIDATION_ERROR` 400 belongs to the caller's input at the contract boundary.
 * A `ZodError` thrown by the handler's own parsing (an upstream answer, a stored
 * row) is a server fault: 500, no internal schema paths on the wire, and the
 * cause in observability.
 */
import { expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { createObservability, type RequestEvent } from '../src/entrypoints/observability';
import { createHandler, implement } from '../src/entrypoints/server';

const UpstreamSchema = z.object({ billingTier: z.enum(['free', 'pro']) });

const contract = defineContract(
  { prefix: '' },
  {
    lookup: {
      method: 'POST',
      path: '/lookup',
      desc: 'Look a customer up through an upstream service',
      input: z.object({ customerId: z.string() }),
      output: z.object({ tier: z.string() }),
    },
  },
);

function auditedHandler() {
  const events: RequestEvent[] = [];
  const observability = createObservability({
    request: { write: (event) => void events.push(event) },
  });
  const handler = createHandler({
    services: [
      implement(contract, {
        // The upstream answered a shape this server's schema refuses.
        lookup: () => ({
          tier: UpstreamSchema.parse({ billingTier: 'legacy-gold' }).billingTier,
        }),
      }),
    ],
    observability: observability.request,
  });
  return { events, handler, flush: () => observability.flush() };
}

const post = (body: unknown) =>
  new Request('http://localhost/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('invalid caller input is VALIDATION_ERROR 400 with its issues', async () => {
  const { handler } = auditedHandler();
  const res = await handler(post({ customerId: 42 }));
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error.code).toBe('VALIDATION_ERROR');
  expect(body.error.details.issues).toEqual([
    { path: 'customerId', code: 'invalid_type', message: expect.any(String) },
  ]);
});

test('a ZodError from the handler parsing upstream data is a 500 without issues, cause in observability', async () => {
  const { events, handler, flush } = auditedHandler();
  const res = await handler(post({ customerId: 'c-1' }));
  expect(res.status).toBe(500);
  const text = await res.text();
  expect(JSON.parse(text)).toEqual({
    error: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
  });
  expect(text).not.toContain('billingTier');
  await flush();
  expect(events).toHaveLength(1);
  expect(events[0]?.errorCode).toBe('INTERNAL_SERVER_ERROR');
  expect(events[0]?.errorMessage).toContain('billingTier');
});
