/**
 * `grammySignal` against the grammY a bot runs: its own `Api` over a `fetch` that stands in for
 * the network and records the signal grammY hands it. grammY links the caller's signal into a
 * controller of its own and gives that one to `fetch`, so the test reads what `fetch` saw, not
 * what the caller holds.
 */
import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { Api, HttpError } from 'grammy';
import {
  classifyTelegramSendFailure,
  TelegramNotDispatchedError,
} from '../src/entrypoints/telegram';
import {
  grammySignal,
  type PlatformSignal,
  platformSignal,
} from '../src/entrypoints/telegram/grammy';

// Bun resolves the bare package name to its native controller. Load the polyfill
// grammY actually declares from its own dependency, including under isolated installs.
const fromGrammy = createRequire(createRequire(import.meta.url).resolve('grammy'));
const {
  AbortController: Polyfill,
}: {
  AbortController: new () => {
    readonly signal: NonNullable<Parameters<Api['getMe']>[0]>;
    abort(): void;
  };
} = fromGrammy('abort-controller/dist/abort-controller.js');

describe('platformSignal', () => {
  test('a native signal keeps its identity and abort reason', () => {
    const request = new AbortController();
    const caller: PlatformSignal<AbortSignal> = platformSignal(
      grammySignal(request.signal),
    );
    const reason = new Error('request cancelled');
    expect(caller.signal).toBe(request.signal);
    request.abort(reason);
    expect(caller.signal.reason).toBe(reason);
    caller.release();
  });

  test('a polyfill participates in AbortSignal.any alongside shutdown', () => {
    const request = new Polyfill();
    expect(request.signal).not.toBeInstanceOf(AbortSignal);
    const caller = platformSignal(request.signal);
    const shutdown = new AbortController();
    const combined = AbortSignal.any([caller.signal, shutdown.signal]);
    expect(combined.aborted).toBe(false);
    request.abort();
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toMatchObject({ name: 'AbortError' });
    caller.release();
  });

  test('an already-aborted polyfill cancels immediately', () => {
    const request = new Polyfill();
    request.abort();
    const caller = platformSignal(request.signal);
    expect(caller.signal.aborted).toBe(true);
    caller.release();
  });

  test('release detaches before the polyfill aborts', () => {
    const request = new Polyfill();
    const caller = platformSignal(request.signal);
    caller.release();
    request.abort();
    expect(caller.signal.aborted).toBe(false);
  });

  test('an absent caller signal can still be released', () => {
    const caller: PlatformSignal = platformSignal(undefined);
    expect(caller.signal).toBeUndefined();
    caller.release();
  });
});

interface FetchCall {
  readonly url: string;
  readonly signal: AbortSignal | null | undefined;
}

/** A grammY client whose requests stay open until the signal grammY gave `fetch` aborts. */
function hangingClient(): { api: Api; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const respond = (url: unknown, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), signal: init?.signal });
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('fetch aborted')), {
        once: true,
      });
    });
  };
  const fetchBotApi = Object.assign(respond, { preconnect: () => undefined });
  return { api: new Api('123456:fixture-token', { fetch: fetchBotApi }), calls };
}

const STILL_RUNNING = 'still running';

describe('grammySignal', () => {
  test('aborting the platform signal cancels the grammY call in flight', async () => {
    const { api, calls } = hangingClient();
    const controller = new AbortController();

    const call = api
      .sendMessage(1, 'maybe delivered', undefined, grammySignal(controller.signal))
      .catch((error: unknown) => error);
    await Bun.sleep(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal?.aborted).toBe(false);

    controller.abort(new Error('operator stopped'));
    const outcome = await Promise.race([
      call,
      Bun.sleep(1_000).then(() => STILL_RUNNING),
    ]);

    expect(outcome).toBeInstanceOf(HttpError);
    expect(calls[0]?.signal?.aborted).toBe(true);
    expect(calls).toHaveLength(1);
    // In flight, the request may have arrived: the outcome is unknown, not "never sent".
    expect(outcome).not.toBeInstanceOf(TelegramNotDispatchedError);
    expect(classifyTelegramSendFailure(outcome).reason).toBe('unknown');
  });

  test('a signal already aborted refuses the call before grammY sees it', async () => {
    const { api, calls } = hangingClient();
    const controller = new AbortController();
    const reason = new Error('deadline passed');
    controller.abort(reason);

    let refused: unknown;
    try {
      await api.sendMessage(1, 'never sent', undefined, grammySignal(controller.signal));
    } catch (error) {
      refused = error;
    }

    expect(refused).toBeInstanceOf(TelegramNotDispatchedError);
    expect(refused).toMatchObject({ code: 'TELEGRAM_NOT_DISPATCHED', stage: 'request' });
    expect(Reflect.get(Object(refused), 'cause')).toBe(reason);
    expect(classifyTelegramSendFailure(refused)).toMatchObject({
      reason: 'not-dispatched',
      retryable: true,
    });
    expect(calls).toHaveLength(0);
  });

  test('no signal is no signal: the call is made without one', async () => {
    const calls: FetchCall[] = [];
    const respond = (url: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), signal: init?.signal });
      return Promise.resolve(Response.json({ ok: true, result: { message_id: 8 } }));
    };
    const api = new Api('123456:fixture-token', {
      fetch: Object.assign(respond, { preconnect: () => undefined }),
    });
    const absent: AbortSignal | undefined = undefined;

    expect(grammySignal(absent)).toBeUndefined();
    await expect(
      api.sendMessage(1, 'sent', undefined, grammySignal(absent)),
    ).resolves.toMatchObject({ message_id: 8 });
    expect(calls).toHaveLength(1);
  });

  test('a call that finishes leaves the signal as it was', async () => {
    const calls: FetchCall[] = [];
    const respond = (url: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), signal: init?.signal });
      return Promise.resolve(Response.json({ ok: true, result: { message_id: 7 } }));
    };
    const api = new Api('123456:fixture-token', {
      fetch: Object.assign(respond, { preconnect: () => undefined }),
    });
    const controller = new AbortController();

    const sent = await api.sendMessage(
      1,
      'sent',
      undefined,
      grammySignal(controller.signal),
    );

    expect(sent).toMatchObject({ message_id: 7 });
    expect(calls).toHaveLength(1);
    controller.abort();
    expect(calls[0]?.signal?.aborted).toBe(false);
  });
});

/** Compiled, never run: grammY's declarations refuse the platform signal, and the bridge is accepted. */
export function grammySignalTypes(
  api: Api,
  signal: AbortSignal,
  optional: AbortSignal | undefined,
): void {
  // @ts-expect-error grammY declares the `abort-controller` polyfill's signal, not the platform's
  void api.getMe(signal);
  void api.getMe(grammySignal(signal));
  void api.getMe(grammySignal(optional));
  // A signal in is a signal out; only an optional one may come back `undefined`.
  const bridged: NonNullable<Parameters<Api['getMe']>[0]> = grammySignal(signal);
  // @ts-expect-error an optional signal may be `undefined`
  const maybe: NonNullable<Parameters<Api['getMe']>[0]> = grammySignal(optional);
  void bridged;
  void maybe;
}
