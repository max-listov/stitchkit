/**
 * The half of a program that answers its host: what agents do in it, and what they ask their person
 * for. It keeps nothing. The program has the actions, the questions and the permissions; what is the
 * same in every program is here: who may call, the feeds, and asking the owner before a yes counts.
 */
import { serializeCanonicalJson } from '../internal/canonical-json';
import type { UnixPeer } from '../internal/local-peer';
import { createLiveFeed, type LiveFeed } from '../live/feed';
import type { LiveFeedItem } from '../live/feed-contract';
import type { RequestIngressSource } from '../server/request-ingress';
import { unixPeerOf } from '../server/unix-peer-ingress';
import type { MacosOwnerPhoneChallenge } from '../service-host/macos/owner/owner-phone-contract';
import {
  PROGRAM_PAGE,
  type ProgramAsk,
  type ProgramEntry,
  type ProgramPermission,
  type ProgramWaiting,
} from './activity';
import type {
  ProgramConversation,
  ProgramDecided,
  ProgramDecideInput,
  ProgramListInput,
  ProgramPicture,
  ProgramSound,
} from './contract';
import { programHostErrors } from './errors';
import { type ProgramGrantChoice, programGrantProblem } from './grant';
import {
  createOwnerAsking,
  type ProgramOwner,
  type ProgramOwnerQuestion,
} from './owner-asking';
import type { ProgramId } from './values';

/** A question that stands now. What can be done with it is found out from the configuration of the host. */
export interface ProgramOpenAsk
  extends Omit<ProgramAsk, 'deciding' | 'signable' | 'showable'> {
  /** The conversations whose agents wait for this answer; none when they are not known. */
  readonly conversations: readonly string[];
}

/** How the owner said yes. `keyId` names the phone, as the list of the app does. */
export type ProgramConfirmation =
  | { readonly how: 'computer' }
  | { readonly how: 'phone'; readonly keyId: string };

/** What the person said, once the owner has confirmed it. `caller` is the process that brought it. */
export type ProgramAnswer<TContent = unknown> =
  | { readonly allow: false; readonly caller: UnixPeer }
  | {
      readonly allow: true;
      readonly caller: UnixPeer;
      readonly confirmedBy: ProgramConfirmation;
      /** The `content` of the question that the owner confirmed. */
      readonly content: TContent;
      readonly grant?: ProgramGrantChoice;
    };

/** The questions of a program. */
export interface ProgramHostAsks<TContent = unknown> {
  /** Every question that stands now. */
  readonly open: () => readonly ProgramOpenAsk[];
  /** Brings a question to the front; `false` when it is gone. */
  readonly show?: (id: ProgramId) => boolean | Promise<boolean>;
  /** Without it a person answers in the program only, as for a question with `decidable: false`. */
  readonly decide?: {
    readonly owner: ProgramOwner;
    /**
     * What the owner is asked. `grant` is there when the next times are allowed too, and has to be
     * named. Check and complete the choice here; an `AppError` it throws is the answer of the call.
     */
    readonly question: (
      ask: ProgramOpenAsk,
      grant: ProgramGrantChoice | undefined,
    ) => ProgramOwnerQuestion<TContent>;
    /**
     * Takes the answer and keeps the permission. `false` when the question is gone. The host waits for
     * it, so start what takes long and return.
     */
    readonly take: (
      id: ProgramId,
      answer: ProgramAnswer<TContent>,
    ) => boolean | Promise<boolean>;
  };
}

/** What agents may do without asking again. */
export interface ProgramHostPermissions {
  /**
   * What holds for this conversation now, also what holds for its project, its machine or all. They
   * are named only when the host knows them.
   */
  readonly of: (whose: ProgramConversation) => readonly ProgramPermission[];
  /** Takes it back, and answers once that is written down. `false` when it was gone. */
  readonly revoke: (id: ProgramId, caller: UnixPeer) => boolean | Promise<boolean>;
}

/** Configuration for {@link createProgramHost}. */
export interface ProgramHostConfig<
  TEntry extends ProgramEntry = ProgramEntry,
  TList extends ProgramListInput = ProgramListInput,
  TContent = unknown,
> {
  /** What was done last in one conversation, the newest first and no more than `limit`. */
  readonly entries: (conversation: string, limit: number) => readonly TEntry[];
  /** A page of older actions. `limit` is always there. */
  readonly list: (
    input: TList & { readonly limit: number },
  ) => ProgramPage<TEntry> | Promise<ProgramPage<TEntry>>;
  readonly asks?: ProgramHostAsks<TContent>;
  /** Without it the host is not told what is allowed. */
  readonly permissions?: ProgramHostPermissions;
  /** A picture by its digest, or `undefined` when there is none. */
  readonly picture?: (
    sha256: string,
  ) => ProgramPicture | undefined | Promise<ProgramPicture | undefined>;
  /**
   * The sound of an attachment by its `sound`, or `undefined` when it is gone. `signal` ends when the
   * person no longer waits, so give it to what fetches the sound.
   */
  readonly sound?: (
    ref: string,
    call: { readonly signal?: AbortSignal | undefined },
  ) => ProgramSound | undefined | Promise<ProgramSound | undefined>;
  /** Brings the place of an action to the front; `false` when it is gone. */
  readonly show?: (id: ProgramId) => boolean | Promise<boolean>;
  /** Brings a place to the front by the `ref` it was brought with; `false` when it is gone. */
  readonly open?: (ref: string) => boolean | Promise<boolean>;
}

/** A page of actions, the newest first. */
export interface ProgramPage<TEntry extends ProgramEntry = ProgramEntry> {
  entries: TEntry[];
  /** The `before` of the next page; absent on the last one. */
  nextBefore?: ProgramId | undefined;
}

/** What one conversation does and asks for in the program, whole. */
export interface ProgramState<TEntry extends ProgramEntry = ProgramEntry> {
  entries: TEntry[];
  asks: ProgramAsk[];
  permissions?: ProgramPermission[] | undefined;
}

/** What a handler is given: the input, and the request that says who calls. */
export interface ProgramCall<TInput> extends RequestIngressSource {
  readonly input: TInput;
}

/** The half of a program that answers its host, returned by {@link createProgramHost}. */
export interface ProgramHost<
  TEntry extends ProgramEntry = ProgramEntry,
  TList extends ProgramListInput = ProgramListInput,
> {
  /**
   * For `implement` with the contracts of `programActivityEndpoints`, `programAskEndpoints` and
   * `programPermissionEndpoints`.
   */
  readonly handlers: {
    readonly activity: {
      follow(
        call: ProgramCall<{ conversation: string }>,
      ): AsyncIterable<LiveFeedItem<ProgramState<TEntry>, ProgramState<TEntry>>>;
      waiting(
        call: RequestIngressSource,
      ): AsyncIterable<LiveFeedItem<ProgramWaiting, ProgramWaiting>>;
      list(call: ProgramCall<TList>): Promise<ProgramPage<TEntry>>;
      picture(call: ProgramCall<{ sha256: string }>): Promise<ProgramPicture>;
      sound(
        call: ProgramCall<{ ref: string }> & { readonly signal?: AbortSignal },
      ): Promise<ProgramSound>;
      show(call: ProgramCall<{ id: ProgramId }>): Promise<{ shown: boolean }>;
      open(call: ProgramCall<{ ref: string }>): Promise<{ shown: boolean }>;
    };
    readonly asks: {
      show(call: ProgramCall<{ id: ProgramId }>): Promise<{ shown: boolean }>;
      decide(
        call: ProgramCall<ProgramDecideInput> & { readonly signal?: AbortSignal },
      ): Promise<ProgramDecided>;
      challenge(call: ProgramCall<{ id: ProgramId }>): MacosOwnerPhoneChallenge;
    };
    readonly permissions: {
      revoke(call: ProgramCall<{ id: ProgramId }>): Promise<{ revoked: boolean }>;
    };
  };
  /**
   * Call it when an action, a question or a permission came, changed or went. A reader is told only what is new to
   * it, so calling it too often costs one reading of what is followed. A question that is gone takes
   * back what the owner is being asked about it.
   */
  changed(): void;
  /** Ends every reader and takes back what the owner is asked. For the shutdown of the service. */
  close(): void;
}

const { errors } = programHostErrors;

/** Any process of this user can call the socket, and nobody else. */
function requireUser(call: RequestIngressSource): UnixPeer {
  const peer = unixPeerOf(call);
  if (!peer || peer.uid !== globalThis.process?.getuid?.())
    throw errors.PROGRAM_CALLER_REFUSED();
  return peer;
}

type Feed<TState> = AsyncIterable<LiveFeedItem<TState, TState>>;

/** A state that is told whole, and only when it is another one than before. */
function wholeFeed<TState>(state: () => TState) {
  const feed: LiveFeed<TState, TState> = createLiveFeed({ state, key: () => 'state' });
  let told: string | undefined;
  return {
    feed,
    open(): Feed<TState> {
      // Only the first reader sets it: a later one may see what the others were not told of yet.
      if (feed.readers === 0) told = serializeCanonicalJson(state());
      return feed.open();
    },
    tell() {
      if (feed.readers === 0) return;
      const now = state();
      const text = serializeCanonicalJson(now);
      if (text === told) return;
      told = text;
      feed.publish(now);
    },
  };
}

/** Answer a host for one program. It opens no socket: put the handlers into the server you have. */
export function createProgramHost<
  TEntry extends ProgramEntry = ProgramEntry,
  TList extends ProgramListInput = ProgramListInput,
  TContent = unknown,
>(config: ProgramHostConfig<TEntry, TList, TContent>): ProgramHost<TEntry, TList> {
  const { asks } = config;
  const decide = asks?.decide;
  const deciding = decide && createOwnerAsking(decide.owner);
  const followed = new Map<string, ReturnType<typeof wholeFeed<ProgramState<TEntry>>>>();
  let closed = false;

  const open = () => asks?.open() ?? [];
  const find = (id: ProgramId) => open().find((one) => one.id === id);
  /** The owner may be asked about it elsewhere in the program too, under the same key. */
  const keyOf = (id: ProgramId) => String(id);
  const canDecide = (ask: Pick<ProgramAsk, 'decidable'>) =>
    decide !== undefined && ask.decidable !== false;
  /** A phone allows this once, and that is no answer to a question about a permission. */
  const phoneFor = (ask: Pick<ProgramAsk, 'decidable' | 'grant'>) =>
    canDecide(ask) && ask.grant?.mode !== 'only' ? decide?.owner.phone : undefined;

  const told = ({ conversations: _, ...ask }: ProgramOpenAsk): ProgramAsk => ({
    ...ask,
    showable: asks?.show !== undefined,
    decidable: canDecide(ask),
    deciding: decide?.owner.isAsking(keyOf(ask.id)) ?? false,
    signable: phoneFor(ask) !== undefined,
  });

  const waiting = wholeFeed<ProgramWaiting>(() => ({
    waiting: open().flatMap(({ conversations, request }) =>
      conversations.map((conversation) => ({ conversation, request })),
    ),
  }));

  function follow(whose: ProgramConversation): Feed<ProgramState<TEntry>> {
    const { conversation } = whose;
    const key = serializeCanonicalJson(whose);
    const known = followed.get(key);
    if (known) return known.open();
    const one = wholeFeed<ProgramState<TEntry>>(() => ({
      entries: [...config.entries(conversation, PROGRAM_PAGE)],
      asks: open()
        .filter((ask) => ask.conversations.includes(conversation))
        .map(told),
      ...(config.permissions && {
        permissions: [...config.permissions.of(whose)],
      }),
    }));
    followed.set(key, one);
    return one.open();
  }

  function changed(): void {
    if (closed) return;
    waiting.tell();
    for (const [key, one] of followed) {
      if (one.feed.readers > 0) one.tell();
      else followed.delete(key);
    }
    deciding?.keep(() => open().map(({ id }) => keyOf(id)));
  }
  // The question says that its owner is asked right now.
  const stopHearing = decide?.owner.onChange(changed);

  async function answer(
    input: ProgramDecideInput,
    caller: UnixPeer,
    leaves: AbortSignal | undefined,
  ): Promise<ProgramDecided> {
    const { id, allow } = input;
    const ask = find(id);
    if (!ask || !decide || !deciding || !canDecide(ask)) return { asked: false };
    if (!allow) return { asked: await decide.take(id, { allow: false, caller }) };
    const { grant, proof } = input;
    // A signed yes to a question about a permission is a plain yes to it too.
    const problem = programGrantProblem(ask.grant, grant);
    if (problem !== undefined) throw errors.PROGRAM_GRANT_REFUSED({ message: problem });
    const asked = decide.question(ask, grant);
    const before = serializeCanonicalJson(asked);
    const decision = await deciding.ask({ key: keyOf(id), ...asked }, proof, leaves);
    if (decision !== 'confirmed') return { asked: true, decision };
    // Minutes may have passed: what the owner has read has to be what is carried out.
    const now = find(id);
    if (!now) return { asked: false };
    if (
      programGrantProblem(now.grant, grant) !== undefined ||
      serializeCanonicalJson(decide.question(now, grant)) !== before
    )
      return { asked: true, decision: 'changed' };
    // Nothing is awaited between the look and this call.
    const taken = await decide.take(id, {
      allow: true,
      caller,
      confirmedBy: proof ? { how: 'phone', keyId: proof.keyId } : { how: 'computer' },
      content: asked.content,
      ...(grant && { grant }),
    });
    return taken ? { asked: true, decision } : { asked: false };
  }

  const shown = async (isShown: boolean | Promise<boolean> | undefined) => ({
    shown: (await isShown) ?? false,
  });

  return {
    handlers: {
      activity: {
        follow(call) {
          requireUser(call);
          return follow(call.input);
        },
        waiting(call) {
          requireUser(call);
          return waiting.open();
        },
        async list(call) {
          requireUser(call);
          const limit = call.input.limit ?? PROGRAM_PAGE;
          return await config.list({ ...call.input, limit });
        },
        async picture(call) {
          requireUser(call);
          const picture = await config.picture?.(call.input.sha256);
          if (!picture) throw errors.PROGRAM_PICTURE_GONE();
          return picture;
        },
        async sound(call) {
          requireUser(call);
          const sound = await config.sound?.(call.input.ref, { signal: call.signal });
          if (!sound) throw errors.PROGRAM_SOUND_GONE();
          return sound;
        },
        async show(call) {
          requireUser(call);
          return shown(config.show?.(call.input.id));
        },
        async open(call) {
          requireUser(call);
          return shown(config.open?.(call.input.ref));
        },
      },
      asks: {
        async show(call) {
          requireUser(call);
          return shown(asks?.show?.(call.input.id));
        },
        async decide(call) {
          return answer(call.input, requireUser(call), call.signal);
        },
        challenge(call) {
          requireUser(call);
          const ask = find(call.input.id);
          const phone = ask && phoneFor(ask);
          if (!ask || !phone || !decide) throw errors.PROGRAM_ASK_NOT_SIGNABLE();
          return phone.challenge({
            key: keyOf(ask.id),
            ...decide.question(ask, undefined),
          });
        },
      },
      permissions: {
        async revoke(call) {
          const caller = requireUser(call);
          const revoked = await config.permissions?.revoke(call.input.id, caller);
          return { revoked: revoked ?? false };
        },
      },
    },
    changed,
    close() {
      closed = true;
      stopHearing?.();
      deciding?.keep(() => []);
      waiting.feed.close();
      for (const one of followed.values()) one.feed.close();
    },
  };
}
