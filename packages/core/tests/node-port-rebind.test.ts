/**
 * The 0.59.2 fix: `serveNode({ port: 0 })` must not expose a port that Fetch
 * refuses to connect to. The kernel hands one out rarely, so a test that waits
 * for that to happen proves nothing — the only honest way to pin the rebind is
 * to make the first allocation look blocked and watch the server move.
 */

import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { loadOnDemand } from './support/load-on-demand';

// Capture the real module namespace dynamically before mock.module replaces its export.
const realFetchPortModule = {
  ...(await loadOnDemand(() => import('../src/internal/fetch-port'))),
};
const realIsFetchBlockedPort = realFetchPortModule.isFetchBlockedPort;

const seenPorts: number[] = [];
let active = false;
let blockNext = true;

mock.module('../src/internal/fetch-port', () => ({
  ...realFetchPortModule,
  isFetchBlockedPort: (port: number): boolean => {
    if (!active) return realIsFetchBlockedPort(port);
    seenPorts.push(port);
    if (!blockNext) return realIsFetchBlockedPort(port);
    blockNext = false;
    return true;
  },
}));

const { serveNode } = await loadOnDemand(() => import('../src/server/node'));

afterEach(() => {
  active = false;
  seenPorts.length = 0;
  blockNext = true;
});

afterAll(() => {
  active = false;
  mock.module('../src/internal/fetch-port', () => ({ ...realFetchPortModule }));
});

test('a Fetch-blocked ephemeral allocation is rebound before the handle is exposed', async () => {
  active = true;
  let server: Awaited<ReturnType<typeof serveNode>> | undefined;
  try {
    server = await serveNode({ services: [], port: 0 });
    active = false;
    // Two candidates inspected: the blocked one was closed, the second kept.
    expect(seenPorts.length).toBeGreaterThanOrEqual(2);
    expect(seenPorts[0]).not.toBe(server.port);
    expect(seenPorts.at(-1)).toBe(server.port);

    // And the surviving allocation is a real, reachable listener.
    const response = await fetch(`http://127.0.0.1:${server.port}/does-not-exist`);
    expect(response.status).toBe(404);
  } finally {
    active = false;
    await server?.shutdown({ gracePeriodMs: 0 });
  }
});
