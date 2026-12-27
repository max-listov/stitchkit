import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import { AppError } from '../../../contract/errors';
import { assertTimerMs } from '../../../internal/deadline';
import type { UnixPeer } from '../../../internal/local-peer';
import { createLiveFeed } from '../../../live/feed';
import type { LiveFeedItem } from '../../../live/feed-contract';
import type { MacosAppPlace } from '../app-install';
import { startMacosAppQuietly } from '../app-start';
import { MacosCodesignError } from '../codesign';
import { verifyPeerApp } from '../peer-app';
import {
  type MacosOwnerAnswer,
  type MacosOwnerAskState,
  OwnerWordsSchema,
} from './owner-contract';
import { type MacosOwnerErrorCode, macosOwnerErrors } from './owner-errors';

/** A person needs a moment to find the finger. */
const ANSWER_MS = 2 * 60_000;
const START_MS = 20_000;
const LOOK_MS = 100;
/** They turn the text around them, so a question could read as another one. */
const TURNS_TEXT = /[\u202a-\u202e\u2066-\u2069]/g;

/** What the owner is asked, in the words of the service. */
export interface MacosOwnerQuestion {
  /** What macOS shows after the name of the app: “Home wants to <reason>”. Up to 300 characters. */
  readonly reason: string;
  /** What an app with a window of its own shows besides. */
  readonly details?: readonly { readonly label: string; readonly value: string }[];
  /**
   * What the question is about, for example the ID of a request. While it stands, the same key is
   * not asked again, and `isAsking` knows it.
   */
  readonly key?: string;
}

/**
 * What came of a question. Only `confirmed` allows anything. `declined`: the owner said no.
 * `expired`: nobody answered in time. `withdrawn`: whoever asked has left, or the service stops.
 * `already-asked`: the same key stands already, and its answer belongs to the call that asked first.
 */
export type MacosOwnerDecision =
  | 'confirmed'
  | 'declined'
  | 'expired'
  | 'withdrawn'
  | 'already-asked';

/** Options for {@link createMacosOwnerAsks}. */
export interface MacosOwnerAsksOptions {
  /** The app that asks the owner. Only a process that runs from this very place may answer. */
  readonly app: MacosAppPlace;
  /** The Team ID the app has to be signed with, or a function that finds it out when it is needed. */
  readonly teamIdentifier: string | (() => Promise<string>);
  /** What a closed app is started with. Default `['--menu-only']`. */
  readonly quietArgs?: readonly string[];
  /** How a person gets the app, for example `Install it: home app install`. */
  readonly installHint?: string;
  /** How long a question stands, the start of the app included. Default two minutes. */
  readonly answerMs?: number;
  /** How long the app may take before it listens. Default twenty seconds. */
  readonly startMs?: number;
}

/** Asks the owner of the Mac through the app, and holds the call until there is an answer. */
export interface MacosOwnerAsks {
  /**
   * Asks and waits. One `confirmed` allows one action, so do it in the same call. With the `signal`
   * of the request a caller that leaves takes its question along. Throws a code of
   * `macosOwnerErrors` when the owner cannot be asked.
   */
  ask(
    question: MacosOwnerQuestion,
    options?: { readonly signal?: AbortSignal },
  ): Promise<MacosOwnerDecision>;
  /** Whether the owner is asked about this key now. */
  isAsking(key: string): boolean;
  /** Hears that a question came or went. Returns what ends it. */
  onChange(listener: () => void): () => void;
  /** Refuses with `OWNER_APP_REQUIRED` a caller that is not the app. */
  requireApp(peer: UnixPeer | undefined): Promise<void>;
  /** The handler of `asks`. Only the app hears a question. */
  asks(
    peer: UnixPeer | undefined,
  ): Promise<AsyncIterable<LiveFeedItem<MacosOwnerAskState, MacosOwnerAskState>>>;
  /** The handler of `answer`. An answer that nobody waits for any more is no mistake of the app. */
  answer(peer: UnixPeer | undefined, answer: MacosOwnerAnswer): Promise<{ ok: true }>;
  /** Withdraws every question and ends the stream. For the shutdown of the service. */
  close(): void;
}

interface Standing {
  readonly ask: NonNullable<MacosOwnerAskState['ask']>;
  readonly key: string | undefined;
  readonly end: PromiseWithResolvers<MacosOwnerDecision>;
}

function refusal(
  code: MacosOwnerErrorCode,
  message: string,
  options: { hint?: string; cause?: unknown } = {},
): AppError<MacosOwnerErrorCode> {
  const { status, retryable } = macosOwnerErrors.definitions[code];
  return new AppError(code, { message, status, retryable, ...options });
}

function wordsOf({
  reason,
  details = [],
}: MacosOwnerQuestion): z.infer<typeof OwnerWordsSchema> {
  const straight = (text: string) => text.replace(TURNS_TEXT, '');
  return OwnerWordsSchema.parse({
    // A line of its own could look like the words of macOS.
    reason: straight(reason).replace(/\s+/g, ' ').trim(),
    details: details.map(({ label, value }) => ({
      label: straight(label),
      value: straight(value),
    })),
  });
}

/**
 * The service's side of a decision that only the owner may make. A command asks for something; the
 * service asks the owner through the signed app, and goes on in the same call:
 *
 *     const owner = createMacosOwnerAsks({ app, teamIdentifier: 'A1B2C3D4E5' });
 *     const decision = await owner.ask({ reason: 'remove Wall panel' }, { signal });
 *     if (decision === 'confirmed') await removePanel();
 *
 * The app follows `asks` and answers with `answer`; `macosOwnerEndpoints` of
 * `stitchkit/service-host/macos/contract` declares both.
 */
export function createMacosOwnerAsks({
  app,
  teamIdentifier,
  quietArgs,
  installHint,
  answerMs = ANSWER_MS,
  startMs = START_MS,
}: MacosOwnerAsksOptions): MacosOwnerAsks {
  assertTimerMs('createMacosOwnerAsks answerMs', answerMs);
  assertTimerMs('createMacosOwnerAsks startMs', startMs);
  const standing: Standing[] = [];
  const listeners = new Set<() => void>();
  /** Why the app at its place was not let in, for the words of a question that waits for it. */
  let turnedAway: unknown;
  let coming: Promise<void> | undefined;
  let closed = false;

  // One at a time: two questions over each other, and a person answers the wrong one.
  const state = (): MacosOwnerAskState => ({ ask: standing[0]?.ask ?? null });
  const feed = createLiveFeed<MacosOwnerAskState, MacosOwnerAskState>({
    state,
    key: () => 'ask',
  });
  function changed() {
    feed.publish(state());
    for (const listener of [...listeners]) listener();
  }
  const isAsking = (key: string) => standing.some((one) => one.key === key);

  async function requireApp(peer: UnixPeer | undefined): Promise<void> {
    const place = await realpath(app.bundlePath).catch(() => app.bundlePath);
    const programs = join(place, 'Contents', 'MacOS');
    if (!peer?.executable || dirname(peer.executable) !== programs)
      throw refusal('OWNER_APP_REQUIRED', 'Only the app of the owner may do this.', {
        hint: installHint,
      });
    try {
      const team =
        typeof teamIdentifier === 'string' ? teamIdentifier : await teamIdentifier();
      await verifyPeerApp(peer, {
        bundleIdentifier: app.bundleIdentifier,
        teamIdentifier: team,
        runner: app.runner,
      });
    } catch (cause) {
      turnedAway = refusal(
        'OWNER_APP_REQUIRED',
        cause instanceof MacosCodesignError && cause.code === 'VERIFICATION_FAILED'
          ? 'The app is not signed by the developer of this service.'
          : 'The signature of the app could not be checked.',
        { hint: installHint, cause },
      );
      throw turnedAway;
    }
  }

  /** Until the app listens. A question that stands reaches it by itself then. */
  async function bringApp(): Promise<void> {
    turnedAway = undefined;
    const start = await startMacosAppQuietly(app, quietArgs);
    if (start.state === 'missing')
      throw refusal('OWNER_APP_MISSING', 'The app is not installed on this Mac.', {
        hint: installHint,
      });
    if (start.state === 'failed') throw refusal('OWNER_APP_SILENT', start.reason);
    const until = performance.now() + startMs;
    while (feed.readers === 0) {
      if (closed || standing.length === 0) return;
      if (performance.now() >= until)
        throw (
          turnedAway ??
          refusal(
            'OWNER_APP_SILENT',
            start.state === 'runs'
              ? 'The app runs and does not listen to questions.'
              : 'The app was started and does not listen to questions.',
            { hint: installHint },
          )
        );
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
    }
  }

  return {
    async ask(question, { signal } = {}) {
      const { key } = question;
      const words = wordsOf(question);
      if (closed || signal?.aborted) return 'withdrawn';
      if (key !== undefined && isAsking(key)) return 'already-asked';
      const end = Promise.withResolvers<MacosOwnerDecision>();
      const one: Standing = { ask: { id: crypto.randomUUID(), ...words }, key, end };
      const late = setTimeout(() => end.resolve('expired'), answerMs);
      const leave = () => end.resolve('withdrawn');
      signal?.addEventListener('abort', leave, { once: true });
      standing.push(one);
      changed();
      if (feed.readers === 0) {
        coming ??= bringApp().finally(() => {
          coming = undefined;
        });
        coming.catch(end.reject);
      }
      try {
        return await end.promise;
      } finally {
        clearTimeout(late);
        signal?.removeEventListener('abort', leave);
        standing.splice(standing.indexOf(one), 1);
        changed();
      }
    },
    isAsking,
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    requireApp,
    async asks(peer) {
      await requireApp(peer);
      return feed.open();
    },
    async answer(peer, { id, answer }) {
      await requireApp(peer);
      const end = standing.find(({ ask }) => ask.id === id)?.end;
      if (answer === 'failed')
        end?.reject(refusal('OWNER_NOT_ASKED', 'macOS could not ask the owner.'));
      else end?.resolve(answer);
      return { ok: true };
    },
    close() {
      closed = true;
      for (const { end } of standing) end.resolve('withdrawn');
      feed.close();
    },
  };
}
