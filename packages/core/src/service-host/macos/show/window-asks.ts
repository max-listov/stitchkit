import { isDeepStrictEqual } from 'node:util';
import { assertTimerMs } from '../../../internal/deadline';
import { windowRefusal } from './refusals';
import type { MacosWindowStands } from './window-contract';

/** What the app is asked for. Without a place it only says what it shows. */
export interface MacosWindowAsk<TPlace> {
  readonly request: string;
  readonly place: TPlace | null;
  readonly front: boolean;
}

/** What the window shows. */
export interface MacosWindowShown<TPlace> {
  readonly stands: MacosWindowStands;
  /** `null`: nothing is open. */
  readonly place: TPlace | null;
}

/** The app's answer to one ask. */
export interface MacosWindowTold<TPlace> extends MacosWindowShown<TPlace> {
  readonly request: string;
  /** A person fills in a sheet of the window, so nothing was changed. */
  readonly busy: boolean;
}

/** Options for {@link createMacosWindowAsks}. */
export interface MacosWindowAsksOptions<TPlace> {
  /** The words for a place in a refusal: “devices: Desk lamp”. */
  readonly describe: (place: TPlace) => string;
  /** How a person gets the app to run, for example `Start it: home app install`. */
  readonly startHint?: string;
  /**
   * How long the app may take. Default twelve seconds, which is longer than `StitchShow` of
   * `stitchkit-macos` waits until a place is there.
   */
  readonly answerMs?: number;
}

/** Carries what somebody wants to see to the app, and its answer back. */
export interface MacosWindowAsks<TPlace> {
  /**
   * Opens a place in the window and answers what is really open then; a window that shows something
   * else is the refusal `WINDOW_ELSEWHERE`. With `null` and without `front` nothing changes, and a
   * window whose app does not run is `closed`.
   */
  show(
    place: TPlace | null,
    options?: { readonly front?: boolean },
  ): Promise<MacosWindowShown<TPlace>>;
  /** What the app hears as long as it listens. Nothing is kept for an app that comes later. */
  listen(signal: AbortSignal): AsyncGenerator<MacosWindowAsk<TPlace>>;
  /** The app answers. One that nobody waits for any more is no mistake of the app. */
  tell(told: MacosWindowTold<TPlace>): void;
}

const ANSWER_MS = 12_000;

/**
 * The service's side of a command that shows a person a place in the window of the app. The app opens
 * the stream of `listen` and answers with `tell`; `defineMacosWindow` of
 * `stitchkit/service-host/macos/contract` declares the three operations.
 *
 *     const window = createMacosWindowAsks<Place>({ describe: ({ screen }) => screen });
 *     implement(contract, {
 *       show: ({ input }) => window.show(input.place, { front: input.front }),
 *       asks: ({ signal }) => window.listen(signal),
 *       tell: ({ input }) => window.tell(input),
 *     });
 */
export function createMacosWindowAsks<TPlace>({
  describe,
  startHint,
  answerMs = ANSWER_MS,
}: MacosWindowAsksOptions<TPlace>): MacosWindowAsks<TPlace> {
  assertTimerMs('createMacosWindowAsks answerMs', answerMs);
  const apps = new Set<(ask: MacosWindowAsk<TPlace>) => void>();
  const waiting = new Map<string, (told: MacosWindowTold<TPlace>) => void>();

  async function ask(place: TPlace | null, front: boolean) {
    const request = crypto.randomUUID();
    const answer = Promise.withResolvers<MacosWindowTold<TPlace>>();
    const late = setTimeout(
      () =>
        answer.reject(
          windowRefusal('APP_SILENT', 'The app did not say what its window shows.'),
        ),
      answerMs,
    );
    waiting.set(request, answer.resolve);
    try {
      for (const hear of apps) hear({ request, place, front });
      return await answer.promise;
    } finally {
      clearTimeout(late);
      waiting.delete(request);
    }
  }

  return {
    async show(place, { front = false } = {}) {
      if (apps.size === 0) {
        if (place === null && !front) return { stands: 'closed', place: null };
        throw windowRefusal('APP_NOT_OPEN', 'The app does not run on this Mac.', {
          hint: startHint,
        });
      }
      const told = await ask(place, front);
      if (told.busy)
        throw windowRefusal(
          'WINDOW_BUSY',
          'Somebody fills in a sheet of the window now.',
          { hint: 'Nothing was changed. Try again when the sheet is closed.' },
        );
      if (place !== null && !isDeepStrictEqual(told.place, place))
        throw windowRefusal(
          'WINDOW_ELSEWHERE',
          `The window did not open it. It shows ${told.place === null ? 'nothing' : describe(told.place)}.`,
        );
      return { stands: told.stands, place: told.place };
    },
    async *listen(signal) {
      const asked: MacosWindowAsk<TPlace>[] = [];
      let wake = Promise.withResolvers<void>();
      const hear = (next: MacosWindowAsk<TPlace>) => {
        asked.push(next);
        wake.resolve();
      };
      const stop = () => wake.resolve();
      signal.addEventListener('abort', stop);
      apps.add(hear);
      try {
        while (!signal.aborted) {
          const next = asked.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          wake = Promise.withResolvers();
          await wake.promise;
        }
      } finally {
        signal.removeEventListener('abort', stop);
        apps.delete(hear);
      }
    },
    tell(told) {
      waiting.get(told.request)?.(told);
    },
  };
}
