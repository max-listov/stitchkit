/**
 * The bridge between a platform `AbortSignal` and the signal grammY declares, both ways.
 *
 * grammY's Node declaration (`out/shim.node.d.ts`) types every signal it takes or hands a
 * transformer as the `abort-controller` package's, which is neither assignable to the platform
 * `AbortSignal` nor from it. The difference is only in the declaration: grammY's client reads a
 * caller's signal through `aborted`, `addEventListener('abort')` and `removeEventListener`
 * (`createAbortControllerFromSignal` in `out/core/client.js`), and accepts any object whose
 * `addEventListener` is a function (`validateSignal`). This module is the one place that crosses
 * it; grammY is named in the declarations and never imported at run time.
 */

import type { Transformer } from 'grammy';
import { abortReason } from '../internal/abort-race';
import { TelegramNotDispatchedError } from './not-dispatched';

/**
 * A platform signal as the signal a grammY call accepts — the type grammY's declarations name, the
 * `abort-controller` polyfill's, not the platform's; `undefined` stays `undefined`. Throws
 * `TelegramNotDispatchedError` when it is already aborted: the call it was meant for is never made.
 */
export function grammySignal(
  signal: AbortSignal,
): NonNullable<Parameters<Transformer>[3]>;
export function grammySignal(signal: AbortSignal | undefined): Parameters<Transformer>[3];
export function grammySignal(
  signal: AbortSignal | undefined,
): Parameters<Transformer>[3] {
  if (signal === undefined) return undefined;
  if (signal.aborted) {
    throw new TelegramNotDispatchedError(
      'request',
      'the Telegram request was cancelled before it was sent',
      { cause: signal.reason },
    );
  }
  // Named boundary: grammY consumes the abort-event protocol every platform signal implements and
  // declares the polyfill's type for it (see the module comment); no conversion exists to make.
  // biome-ignore lint/plugin/no-type-assertions: grammY names a polyfill's type for the same protocol, see above.
  return signal as unknown as NonNullable<Parameters<Transformer>[3]>;
}

/** A platform signal that follows grammY's, and the way to stop following it. */
export interface PlatformSignal<
  S extends AbortSignal | undefined = AbortSignal | undefined,
> {
  readonly signal: S;
  /** Detach from the caller's signal once the call has settled. */
  release(): void;
}

/**
 * The platform signal for a signal grammY hands a transformer, which may not be one. A platform
 * signal is used as it is, so its `reason` reaches the caller intact; a polyfill's is followed
 * through a listener, with the reason it states or an `AbortError`.
 */
export function platformSignal(
  signal: NonNullable<Parameters<Transformer>[3]>,
): PlatformSignal<AbortSignal>;
export function platformSignal(signal: Parameters<Transformer>[3]): PlatformSignal;
export function platformSignal(signal: Parameters<Transformer>[3]): PlatformSignal {
  if (signal === undefined) return { signal: undefined, release: () => undefined };
  if (signal instanceof AbortSignal) return { signal, release: () => undefined };
  const controller = new AbortController();
  const abort = (): void => controller.abort(abortReason(signal));
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort);
  return {
    signal: controller.signal,
    release: () => signal.removeEventListener('abort', abort),
  };
}
