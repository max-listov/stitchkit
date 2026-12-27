/**
 * One Bot API request through a grammY client by its method name, with the payload as an object.
 *
 * `api.raw` runs the same transformers as the named methods. grammY's own types may not know a
 * newer method, and its named methods take positional arguments, so a caller that holds a method
 * and a payload goes through here. grammY is named in the declarations and never imported.
 */

import type { Api, RawApi } from 'grammy';
import type { TelegramAnswerCall } from './answer-delivery';
import { grammySignal } from './grammy-signal';

/** Hand one request to the client's transformer chain, unless it is cancelled already. */
export async function callGrammy(
  api: Pick<Api<RawApi>, 'raw'>,
  method: string,
  payload: Readonly<Record<string, unknown>>,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  // First: an aborted signal refuses the call as not dispatched before anything else is looked at.
  const bridged = grammySignal(signal);
  const call: unknown = Reflect.get(api.raw, method);
  if (typeof call !== 'function') {
    throw new TypeError(`This grammY client has no ${method} method`);
  }
  return await Reflect.apply(call, api.raw, [payload, bridged]);
}

/**
 * The `call` of `openTelegramAnswer` over a grammY client. The client may carry
 * `telegramBudgetTransformer` of the same budget: a message is still counted once.
 */
export function telegramAnswerCall(api: Pick<Api<RawApi>, 'raw'>): TelegramAnswerCall {
  return (method, payload) => callGrammy(api, method, payload, undefined);
}
