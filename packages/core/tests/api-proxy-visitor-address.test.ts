/**
 * The visitor's address behind a web role: what the API role believes, asked over real
 * sockets with a header the visitor forged.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { forwardToApi } from '../src/entrypoints/http';
import { createServer, implement, isLoopbackAddress } from '../src/entrypoints/server';

const contract = defineContract(
  { prefix: 'visitor' },
  {
    address: {
      method: 'GET',
      path: '/address',
      desc: 'The address the API sees',
      output: z.object({ address: z.string() }),
    },
  },
);
const api = createServer({
  groups: [
    {
      pathPrefix: '/api',
      services: [
        implement(contract, {
          address: async (ctx) => ({ address: ctx.ipAddress ?? '' }),
        }),
      ],
    },
  ],
  port: 0,
  hostname: '127.0.0.1',
  trustProxy: { trustedPeer: isLoopbackAddress },
});
const apiUrl = `http://127.0.0.1:${api.port}`;

/** A web role: it sees the header as it arrives and no address of its connection. */
function web(trustedProxies?: number) {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => forwardToApi(request, apiUrl, { trustedProxies }),
  });
}
const direct = web();
const behindOne = web(1);
const behindTwo = web(2);
afterAll(async () => {
  await Promise.all([direct.stop(true), behindOne.stop(true), behindTwo.stop(true)]);
  await api.shutdown();
});

/** What the API answers when the header that reached the web role is this one. */
async function seen(server: Bun.Server<undefined>, forwardedFor?: string) {
  const response = await fetch(new URL('/api/visitor/address', server.url), {
    headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
  });
  return z.object({ address: z.string() }).parse(await response.json()).address;
}

describe('the address of a visitor behind the web role', () => {
  test('without a named proxy the word of a visitor never becomes an address', async () => {
    expect(await seen(direct)).toBe('127.0.0.1');
    expect(await seen(direct, '203.0.113.9')).toBe('127.0.0.1');
  });

  test('trustedProxies takes the entry the proxy wrote and nothing left of it', async () => {
    // The proxy was called from 198.51.100.7 and appended it to what the visitor sent.
    expect(await seen(behindOne, '198.51.100.7')).toBe('198.51.100.7');
    expect(await seen(behindOne, '203.0.113.9, 198.51.100.7')).toBe('198.51.100.7');
    expect(await seen(behindOne, '127.0.0.1, 2001:db8::7')).toBe('2001:db8::7');
    expect(await seen(behindTwo, '203.0.113.9, 198.51.100.7, 10.0.0.2')).toBe(
      '198.51.100.7',
    );
  });

  test('a chain that did not pass every proxy names nobody', async () => {
    expect(await seen(behindOne)).toBe('127.0.0.1');
    expect(await seen(behindOne, 'unknown')).toBe('127.0.0.1');
    expect(await seen(behindTwo, '203.0.113.9')).toBe('127.0.0.1');
  });

  test('a count that is not a positive integer is refused', () => {
    for (const trustedProxies of [0, -1, 1.5]) {
      expect(() =>
        forwardToApi(new Request('http://web.test/api'), apiUrl, { trustedProxies }),
      ).toThrow('trustedProxies');
    }
  });
});
