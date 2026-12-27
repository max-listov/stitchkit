import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { ApiError } from '../src/browser/api-error';
import {
  createContractFactory,
  defineContract,
  type Transport,
} from '../src/entrypoints/contract';
import { createHandler, implement } from '../src/entrypoints/handler';
import { createClient } from '../src/entrypoints/http';
import {
  createMacosWindowAsks,
  findMacosWindowItem,
} from '../src/entrypoints/service-host/macos';
import {
  defineMacosWindow,
  MACOS_WINDOW_STANDS,
  macosWindowErrors,
} from '../src/entrypoints/service-host/macos/contract';
import { instanceOf } from './support/narrow';

const home = defineMacosWindow({
  screens: { home: null, devices: 'a device or a board', camera: 'a camera' },
  place: { device: z.string().nullable() },
  item: { startedAt: z.string().nullable() },
});
const contract = defineContract({ prefix: 'window', scope: 'owner' }, home.endpoints);
type Place = z.infer<typeof home.place>;

const devices = [
  { id: 'd1', name: 'Desk lamp' },
  { id: 'd2', name: 'Hall lamp' },
];

/** The service of a product, the app that listens to it, and whoever asks. */
function running({ busy = false } = {}) {
  const asks = createMacosWindowAsks<Place>({ describe: ({ screen }) => screen });
  const named = (id: string | null | undefined) =>
    devices.find((device) => device.id === id);
  const handler = createHandler({
    services: [
      implement(contract, {
        async show({ input }) {
          const { screen, item, front } = input;
          const opensOne = item !== undefined || screen === 'camera';
          const device = opensOne ? findMacosWindowItem(devices, item).id : null;
          const shown = await asks.show(screen ? { screen, device } : null, { front });
          const open = named(shown.place?.device);
          return {
            stands: shown.stands,
            screen: shown.place?.screen ?? null,
            item: open ? { ...open, startedAt: null } : null,
          };
        },
        asks: ({ signal }) => asks.listen(signal),
        tell({ input }) {
          asks.tell(input);
          return { ok: true };
        },
      }),
    ],
  });
  const client = createClient(contract, {
    baseUrl: 'http://home.local',
    fetch: async (input, init) => handler(new Request(input, init)),
  });
  const end = new AbortController();
  const app = async () => {
    let now: Place = { screen: 'home', device: null };
    for await (const { request, place, front } of await client.asks.withOptions({
      signal: end.signal,
    })) {
      if (!busy) now = place ?? now;
      await client.tell({
        request,
        place: now,
        busy,
        stands: front ? 'front' : 'behind',
      });
    }
  };
  return { client, app, close: () => end.abort() };
}

/** The product's service hears the app once its stream is open. */
async function withApp<T>(
  service: ReturnType<typeof running>,
  work: () => Promise<T>,
): Promise<T> {
  const listening = service.app().catch(() => undefined);
  try {
    for (let tries = 0; tries < 200; tries += 1) {
      const { stands } = await service.client.show({}).catch(() => ({ stands: null }));
      if (stands !== null && stands !== 'closed') break;
      await Bun.sleep(5);
    }
    return await work();
  } finally {
    service.close();
    await listening;
  }
}

async function refused(work: Promise<unknown>): Promise<ApiError> {
  return instanceOf(
    await work.then(
      () => null,
      (error: unknown) => error,
    ),
    ApiError,
  );
}

describe('defineMacosWindow', () => {
  test('carries a place to the app and what is open then back', async () => {
    const service = running();
    const shown = await withApp(service, () =>
      service.client.show({ screen: 'devices', item: 'desk', front: true }),
    );
    expect(shown).toEqual({
      stands: 'front',
      screen: 'devices',
      item: { id: 'd1', name: 'Desk lamp', startedAt: null },
    });
  });

  test('a look finds a window that is closed', async () => {
    expect(await running().client.show({})).toEqual({
      stands: 'closed',
      screen: null,
      item: null,
    });
  });

  test('every refusal reaches the caller under its own code', async () => {
    const codeOf = async (
      service: ReturnType<typeof running>,
      input: Parameters<typeof service.client.show>[0],
    ) => {
      const { code, status } = await refused(service.client.show(input));
      return [code, status];
    };
    expect(await codeOf(running(), { screen: 'home' })).toEqual(['APP_NOT_OPEN', 503]);
    expect(await codeOf(running(), { screen: 'camera' })).toEqual(['ITEM_NEEDED', 400]);
    expect(await codeOf(running(), { screen: 'devices', item: 'fan' })).toEqual([
      'ITEM_NOT_FOUND',
      404,
    ]);
    expect(await codeOf(running(), { screen: 'devices', item: 'lamp' })).toEqual([
      'ITEM_NOT_CLEAR',
      409,
    ]);
    const busy = running({ busy: true });
    expect(await withApp(busy, () => codeOf(busy, { screen: 'devices' }))).toEqual([
      'WINDOW_BUSY',
      409,
    ]);
  });

  test('a name goes only with a screen that opens something by its name', () => {
    const { input } = home.endpoints.show;
    const messages = (asked: unknown) =>
      input.safeParse(asked).error?.issues.map(({ message }) => message);
    expect(messages({ screen: 'devices', item: 'lamp' })).toBeUndefined();
    expect(messages({ item: 'lamp' })).toEqual([
      'Name the screen of this item: home, devices, camera',
    ]);
    expect(messages({ screen: 'home', item: 'lamp' })).toEqual([
      'The screen home opens nothing by its name',
    ]);
    expect(messages({ screen: 'garden' })).toHaveLength(1);
  });

  test('the help says what each screen opens', () => {
    const { item } = home.endpoints.show.input.shape;
    expect(item.description).toBe(
      'What to open there, by its name or ID. devices: a device or a board; camera: a camera',
    );
    const bare = defineMacosWindow({ screens: { chats: null }, place: {}, item: {} });
    expect(bare.endpoints.show.input.shape.item.description).toBe(
      'No screen opens anything by its name',
    );
  });

  test('show is a command whatever the contracts of the product expose', () => {
    const exposedBy = (standard: readonly Transport[]): (readonly string[])[] => {
      const factory = createContractFactory<'owner'>().configure({
        toolExposure: { default: standard },
      });
      const { endpoints } = factory.defineContract(
        { prefix: 'window', scope: 'owner' },
        home.endpoints,
      );
      return [endpoints.show.expose, endpoints.asks.expose, endpoints.tell.expose];
    };
    const expected = [['HTTP', 'CLI'], ['HTTP'], ['HTTP']];
    expect(exposedBy(['HTTP'])).toEqual(expected);
    expect(exposedBy(['HTTP', 'MCP'])).toEqual(expected);
  });

  test('a product cannot give the names that are taken', () => {
    const define = (place: z.ZodRawShape, item: z.ZodRawShape) => () =>
      defineMacosWindow({ screens: { home: null }, place, item });
    expect(define({ screen: z.string() }, {})).toThrow('a place has its own screen');
    expect(define({}, { id: z.string() })).toThrow('an item has its own id');
    expect(define({}, { name: z.string() })).toThrow('an item has its own name');
    expect(define({ device: z.string() }, { startedAt: z.string() })).not.toThrow();
  });

  test('declares each code that the service side can refuse with', () => {
    const declared = home.endpoints.show.refuses.map(({ code }) => code);
    // The command itself says this one: no service is asked for it.
    const ofCommand: string[] = [macosWindowErrors.codes.APP_NOT_STARTED];
    expect([...declared, ...ofCommand].sort()).toEqual(
      Object.keys(macosWindowErrors.codes).sort(),
    );
    expect(home.endpoints.tell.input.shape.stands.options).toEqual([
      ...MACOS_WINDOW_STANDS,
    ]);
  });
});
