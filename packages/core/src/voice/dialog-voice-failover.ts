import type {
  VoiceDialogVoice,
  VoiceDialogVoiceHandlers,
  VoiceDialogVoiceOpenOptions,
  VoiceDialogVoiceSession,
} from './dialog-contract';

/**
 * Fallback voice synthesis and automatic failover for a live voice conversation: wraps a
 * streaming primary voice with a fallback voice so a provider failure ends any already-begun
 * phrase cleanly and replays remaining owed phrases on the fallback for the rest of the session.
 */

/** Synthesize one complete phrase into mono PCM16 LE bytes at the audio sink's sample rate. */
export type VoicePhraseSynthesizer = (
  text: string,
  signal: AbortSignal,
) => Promise<Uint8Array>;

/** Default backoff delays (ms) before retrying a transient phrase synthesis failure. */
export const DEFAULT_PHRASE_RETRY_DELAYS_MS: readonly number[] = [200, 600];

/** Options for {@link createPhraseDialogVoice}. */
export interface CreatePhraseDialogVoiceOptions {
  /** Backoff delays in milliseconds for transient failures (default `[200, 600]`). */
  readonly retryDelaysMs?: readonly number[] | undefined;
  /** Predicate deciding whether a synthesis error is transient (default {@link isRetryableVoiceError}). */
  readonly isRetryable?: ((error: unknown) => boolean) | undefined;
}

function readOptionalStatusCode(error: Error): {
  readonly present: boolean;
  readonly value: number | undefined;
} {
  if (!('statusCode' in error)) return { present: false, value: undefined };
  const raw: unknown = Reflect.get(error, 'statusCode');
  return { present: true, value: typeof raw === 'number' ? raw : undefined };
}

/**
 * Default retryability predicate for phrase synthesis: retries transient 5xx provider errors,
 * status-less provider network resets, `TimeoutError`, and `TypeError`, while failing fast on
 * application errors (`AppError`) and 4xx refusals (such as quota or rate-limit errors).
 */
export function isRetryableVoiceError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const name: unknown = Reflect.get(error, 'name');
    if (name === 'TimeoutError') return true;
    if (name === 'AppError') return false;
  }
  if (!(error instanceof Error)) return false;
  const status = readOptionalStatusCode(error);
  if (status.present) {
    return status.value === undefined || status.value >= 500;
  }
  return error instanceof TypeError;
}

function sleepAbortable(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function synthesizeWithRetries(
  synthesize: VoicePhraseSynthesizer,
  text: string,
  signal: AbortSignal,
  retryDelaysMs: readonly number[],
  isRetryable: (error: unknown) => boolean,
): Promise<Uint8Array> {
  for (const delayMs of retryDelaysMs) {
    try {
      return await synthesize(text, signal);
    } catch (error) {
      if (signal.aborted || !isRetryable(error)) throw error;
      await sleepAbortable(delayMs, signal);
      if (signal.aborted) throw error;
    }
  }
  return synthesize(text, signal);
}

/**
 * Build a sequential phrase-at-a-time {@link VoiceDialogVoice} from a single-phrase synthesizer,
 * retrying transient failures with bounded backoff and closing on terminal errors.
 */
export function createPhraseDialogVoice(
  synthesize: VoicePhraseSynthesizer,
  options?: CreatePhraseDialogVoiceOptions,
): VoiceDialogVoice {
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_PHRASE_RETRY_DELAYS_MS;
  const isRetryable = options?.isRetryable ?? isRetryableVoiceError;
  return {
    async open(handlers) {
      const abort = new AbortController();
      let closed = false;
      let next = 1;
      let queue: Promise<void> = Promise.resolve();
      const fail = (error: unknown): void => {
        if (closed) return;
        closed = true;
        abort.abort();
        handlers.onError(error instanceof Error ? error : new Error(String(error)));
      };
      return {
        get closed() {
          return closed;
        },
        say(text) {
          if (closed) throw new Error('The phrase voice is closed');
          const utterance = next++;
          queue = queue.then(async () => {
            if (closed) return;
            try {
              const bytes = await synthesizeWithRetries(
                synthesize,
                text,
                abort.signal,
                retryDelaysMs,
                isRetryable,
              );
              if (closed) return;
              if (bytes.byteLength > 0) handlers.onAudio(utterance, bytes);
              handlers.onUtteranceEnd(utterance);
            } catch (error) {
              fail(error);
            }
          });
          return utterance;
        },
        async close() {
          closed = true;
          abort.abort();
        },
      };
    },
  };
}

interface OwedPhrase {
  readonly text: string;
  readonly newTurn: boolean;
  begun: boolean;
}

function letGoSession(session: VoiceDialogVoiceSession): void {
  session.close().catch(() => {
    // Closing an abandoned voice session is best-effort.
  });
}

function combineVoiceErrors(first: Error, fallbackError: unknown): Error {
  const why =
    fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
  return new Error(`${first.message}; the fallback voice failed too: ${why}`, {
    cause: first,
  });
}

async function openFailoverSession(
  primary: VoiceDialogVoice,
  fallback: VoiceDialogVoice,
  handlers: VoiceDialogVoiceHandlers,
  openOptions: VoiceDialogVoiceOpenOptions | undefined,
  reportFailover: (error: Error) => void,
): Promise<VoiceDialogVoiceSession> {
  const requestedLanguage = openOptions?.language;
  let next = 1;
  let closed = false;
  let target: 'primary' | 'opening' | 'fallback' = 'primary';
  const owed = new Map<number, OwedPhrase>();
  const ours = {
    primary: new Map<number, number>(),
    fallback: new Map<number, number>(),
  };
  let primarySession: VoiceDialogVoiceSession | null = null;
  let primaryFailure: Error | null = null;
  let fallbackSession: VoiceDialogVoiceSession | null = null;

  const routed = (
    via: 'primary' | 'fallback',
    utterance: number,
  ): { readonly id: number; readonly owing: OwedPhrase } | null => {
    if (closed || (via === 'primary' && target !== 'primary')) return null;
    const id = ours[via].get(utterance);
    const owing = id === undefined ? undefined : owed.get(id);
    return id === undefined || !owing ? null : { id, owing };
  };

  const sayOnFallback = (
    session: VoiceDialogVoiceSession,
    id: number,
    owing: OwedPhrase,
  ): void => {
    ours.fallback.set(session.say(owing.text, { newTurn: owing.newTurn }), id);
  };

  const relay = (via: 'primary' | 'fallback'): VoiceDialogVoiceHandlers => ({
    onAudio(utterance, bytes) {
      const hit = routed(via, utterance);
      if (!hit) return;
      hit.owing.begun = true;
      handlers.onAudio(hit.id, bytes);
    },
    onUtteranceEnd(utterance) {
      const hit = routed(via, utterance);
      if (!hit) return;
      owed.delete(hit.id);
      handlers.onUtteranceEnd(hit.id);
    },
    onError(error) {
      if (closed) return;
      if (via === 'primary') failOver(error);
      else handlers.onError(combineVoiceErrors(primaryFailure ?? error, error));
    },
  });

  function failOver(error: Error): void {
    if (target !== 'primary') return;
    target = 'opening';
    primaryFailure = error;
    reportFailover(error);
    if (primarySession) letGoSession(primarySession);
    for (const [id, owing] of owed) {
      if (!owing.begun) continue;
      owed.delete(id);
      handlers.onUtteranceEnd(id);
    }
    fallback.open(relay('fallback'), openOptions).then(
      (session) => {
        if (closed) {
          letGoSession(session);
          return;
        }
        fallbackSession = session;
        target = 'fallback';
        for (const [id, owing] of owed) sayOnFallback(session, id, owing);
      },
      (fallbackError: unknown) => {
        closed = true;
        handlers.onError(combineVoiceErrors(error, fallbackError));
      },
    );
  }

  try {
    primarySession = await primary.open(relay('primary'), openOptions);
  } catch (error) {
    failOver(error instanceof Error ? error : new Error(String(error)));
  }

  return {
    get closed() {
      if (closed) return true;
      if (target === 'fallback') return fallbackSession?.closed ?? false;
      return target === 'primary' && (primarySession?.closed ?? true);
    },
    get language() {
      if (target === 'fallback') return fallbackSession?.language ?? requestedLanguage;
      return primarySession?.language ?? requestedLanguage;
    },
    say(text, { newTurn }) {
      if (closed) throw new Error('The voice is closed');
      const id = next++;
      const owing: OwedPhrase = { text, newTurn, begun: false };
      owed.set(id, owing);
      if (target === 'fallback' && fallbackSession) {
        sayOnFallback(fallbackSession, id, owing);
      } else if (target === 'primary' && primarySession) {
        try {
          ours.primary.set(primarySession.say(text, { newTurn }), id);
        } catch (error) {
          failOver(error instanceof Error ? error : new Error(String(error)));
        }
      }
      return id;
    },
    async close() {
      closed = true;
      await Promise.all([primarySession?.close(), fallbackSession?.close()]);
    },
  };
}

/**
 * Wrap `primary` with a `fallback` voice: on the first primary error, `onFailover` is notified
 * once, any already-begun phrase ends cleanly, remaining owed phrases replay on `fallback`, and
 * every subsequent session opens `fallback` directly.
 */
export function withVoiceDialogFailover(
  primary: VoiceDialogVoice,
  fallback: VoiceDialogVoice,
  onFailover: (error: Error) => void,
): VoiceDialogVoice {
  let failedOver: Error | null = null;
  const reportFailover = (error: Error): void => {
    if (failedOver) return;
    failedOver = error;
    onFailover(error);
  };
  return {
    open(handlers, openOptions) {
      const first = failedOver;
      if (first) {
        return fallback.open(
          {
            ...handlers,
            onError: (error) => handlers.onError(combineVoiceErrors(first, error)),
          },
          openOptions,
        );
      }
      return openFailoverSession(
        primary,
        fallback,
        handlers,
        openOptions,
        reportFailover,
      );
    },
  };
}
