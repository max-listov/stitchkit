import { afterAll, describe, expect, test } from 'bun:test';
import { createServer } from 'stitchkit/server';
import { createSurface } from '../packages/backend/src/surface';
import { assertLiveSocket, watchStatus } from './live-smoke';

const surface = await createSurface();
const server = createServer({
  groups: [{ pathPrefix: '/api', services: surface.services }],
  port: 0,
  hostname: '127.0.0.1',
  socket: surface.socket,
});
const origin = `http://127.0.0.1:${server.port}`;
afterAll(async () => {
  await server.shutdown({ gracePeriodMs: 100 });
  await surface.close();
});

describe('the socket of the API role', () => {
  test('sends the first value, then every change, to a page that asked once', async () => {
    const [first, second] = [watchStatus(origin, origin), watchStatus(origin, origin)];
    try {
      expect(await first.next()).toEqual({ status: 'ok' });
      expect(await second.next()).toEqual({ status: 'ok' });
      surface.system.stopping();
      expect(await first.next()).toEqual({ status: 'stopping' });
      expect(await second.next()).toEqual({ status: 'stopping' });
    } finally {
      first.close();
      second.close();
    }
  });

  test('a deployment that says anything but ok fails the smoke', async () => {
    await expect(assertLiveSocket(origin, origin)).rejects.toThrow('says stopping');
  });
});
