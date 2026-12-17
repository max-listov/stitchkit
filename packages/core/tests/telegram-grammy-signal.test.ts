/**
 * `grammySignal` against the grammY a bot runs: its own `Api` over a `fetch` that stands in for
 * the network and records the signal grammY hands it. grammY links the caller's signal into a
 * controller of its own and gives that one to `fetch`, so the test reads what `fetch` saw, not
 * what the caller holds.
 */
import { describe, expect, test } from 'bun:test';
import { Api, HttpError } from 'grammy';
import {
  classifyTelegramSendFailure,
  TelegramNotDispatchedError,
} from '../src/entrypoints/telegram';
import { grammySignal } from '../src/entrypoints/telegram/grammy';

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
    const outcome = await Promise.race([call, Bun.sleep(1_000).then(() => STILL_RUNNING)]);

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

    const sent = await api.sendMessage(1, 'sent', undefined, grammySignal(controller.signal));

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
