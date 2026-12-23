/**
 * The client IP behind a proxy is the first address a trusted proxy did not
 * write, read from the right of `x-forwarded-for`. The left end is whatever
 * the client sent: a client that writes `127.0.0.1` there must not pass a
 * loopback-only rule.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import {
  createServer,
  extractIp,
  implement,
  isLoopbackAddress,
} from '../src/entrypoints/server';

function forwarded(value: string, extra: Record<string, string> = {}): Request {
  return new Request('http://app.test/', {
    headers: { 'x-forwarded-for': value, ...extra },
  });
}

const ingress = { trustedPeer: (address: string) => address === '10.0.0.2' };

describe('extractIp behind a trusted proxy', () => {
  test('a client-written loopback at the left of the chain is not the client', () => {
    // nginx `$proxy_add_x_forwarded_for` appends the real peer to what the client sent.
    const ip = extractIp(forwarded('127.0.0.1, 203.0.113.9'), {
      trustProxy: ingress,
      socketIp: '10.0.0.2',
    });
    expect(ip).toBe('203.0.113.9');
    expect(isLoopbackAddress(ip)).toBe(false);
  });

  test('trusted hops are skipped from the right to the first untrusted one', () => {
    const chain = { trustedPeer: (address: string) => address.startsWith('10.') };
    expect(
      extractIp(forwarded('1.1.1.1, 203.0.113.9, 10.0.0.3'), {
        trustProxy: chain,
        socketIp: '10.0.0.2',
      }),
    ).toBe('203.0.113.9');
    // Every hop trusted: the leftmost is where the request entered.
    expect(
      extractIp(forwarded('10.0.0.5, 10.0.0.3'), {
        trustProxy: chain,
        socketIp: '10.0.0.2',
      }),
    ).toBe('10.0.0.5');
  });

  test('the header is ignored unless the socket peer itself is a trusted proxy', () => {
    expect(
      extractIp(forwarded('127.0.0.1'), {
        trustProxy: ingress,
        socketIp: '198.51.100.7',
      }),
    ).toBe('198.51.100.7');
    // No socket peer known: nothing vouches for the header.
    expect(extractIp(forwarded('203.0.113.9'), { trustProxy: ingress })).toBe('');
    // No policy: the socket peer, whatever the header says.
    expect(extractIp(forwarded('127.0.0.1'), { socketIp: '10.0.0.2' })).toBe('10.0.0.2');
  });

  test('a hop that is not an address is unknown, never a guess', () => {
    expect(
      extractIp(forwarded('203.0.113.9, not-an-ip'), {
        trustProxy: ingress,
        socketIp: '10.0.0.2',
      }),
    ).toBe('');
    expect(
      extractIp(forwarded(' , '), { trustProxy: ingress, socketIp: '10.0.0.2' }),
    ).toBe('');
  });

  test('x-real-ip is never read, and a trusted peer without the header is itself', () => {
    const request = new Request('http://app.test/', {
      headers: { 'x-real-ip': '127.0.0.1' },
    });
    expect(extractIp(request, { trustProxy: ingress, socketIp: '10.0.0.2' })).toBe(
      '10.0.0.2',
    );
  });
});

const whoami = implement(
  defineContract(
    { prefix: '' },
    {
      whoami: {
        method: 'GET',
        path: '/whoami',
        desc: 'Report the resolved client IP and whether a loopback rule admits it',
        output: z.object({ ip: z.string(), local: z.boolean() }),
      },
    },
  ),
  {
    whoami: (ctx) => {
      const ip = ctx.ipAddress ?? '';
      return { ip, local: isLoopbackAddress(ip) };
    },
  },
);

describe('createServer trustProxy over a real socket', () => {
  test('a spoofed loopback is refused by a loopback rule; a direct loopback request passes', async () => {
    const server = createServer({
      hostname: '127.0.0.1',
      port: 0,
      trustProxy: { trustedPeer: isLoopbackAddress },
      services: [whoami],
    });
    try {
      // The ingress on this host appended the visitor's real address.
      const viaProxy = await fetch(new URL('/whoami', server.url), {
        headers: { 'x-forwarded-for': '127.0.0.1, 203.0.113.9' },
      });
      expect(await viaProxy.json()).toEqual({ ip: '203.0.113.9', local: false });
      // Positive control: a request from this machine with no forwarding.
      const direct = await fetch(new URL('/whoami', server.url));
      expect(await direct.json()).toEqual({ ip: '127.0.0.1', local: true });
    } finally {
      await server.shutdown();
    }
  });
});
