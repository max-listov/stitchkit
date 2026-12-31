/** The shapes of the store of rights: what it is made of and what it does. */
import type { StitchLogger } from '../internal/logger';
import type { SqliteDatabase } from '../internal/sqlite';
import type { LiveFeedItem } from '../live/feed-contract';
import type {
  AccessAbilities,
  AccessDeclaration,
  AccessGrant,
  AccessNeed,
  AccessRequest,
  AccessState,
  AccessTerm,
  AccessWant,
} from './access-declaration';
import type { ActivityJournal } from './activity-journal';

/** Who can hold rights. For most services it is the store of clients. */
export interface AccessClients {
  /**
   * The program behind an ID, or `undefined` for one the owner has stopped. `machineId` is the
   * client that stands for the machine it works on, and the limit of what it may do; `null` is the
   * machine of the service.
   */
  find(clientId: string): { readonly machineId: string | null } | undefined;
  /** Called after a program was stopped: what it had ends then. */
  onChange(listener: () => void): () => void;
}

/**
 * Whose rights are asked for: one ID, or all that a program comes under, its own first. A product
 * that gives rights to a project or to a whole machine names them after the program:
 * `[session, project, machine]`. One of them is enough. The first one is the program: its machine
 * is the limit, and when the owner stops it none of the others opens anything for it.
 */
export type AccessHolders = string | readonly [string, ...string[]];

/** Configuration for {@link createLocalAccessStore}. */
export interface LocalAccessStoreConfig<TWhere, TAbilities extends AccessAbilities> {
  /** The application's database, with `LOCAL_SERVICE_MIGRATIONS` applied. */
  readonly db: SqliteDatabase;
  readonly access: AccessDeclaration<TWhere, TAbilities>;
  readonly clients: AccessClients;
  /** Where the calls are written with their `grantId`; the uses of a right are counted by it. */
  readonly journal: ActivityJournal;
  /**
   * Whether a right for one place holds in another, such as “all devices” for one of them. It is
   * asked for the same ability and action only. Without it a right holds in its own place alone.
   */
  readonly covers?: (given: AccessWant<TWhere>, wanted: AccessWant<TWhere>) => boolean;
  /** How long a request waits for the owner. Default seven days. */
  readonly requestTtlMs?: number;
  /** How long the same request is answered with the refusal it got. Default ten minutes. */
  readonly deniedForMs?: number;
  readonly logger?: StitchLogger;
  readonly now?: () => number;
}

/** What a program asks for. */
export interface AccessAsk<TWhere> {
  readonly wants: readonly AccessWant<TWhere>[];
  /** The owner reads it as it is. */
  readonly reason: string;
  readonly term?: AccessTerm;
}

/** What the owner gives: exactly these rights, for exactly this time. */
export interface AccessGiven<TWhere> extends AccessTerm {
  readonly wants: readonly AccessWant<TWhere>[];
  readonly reason?: string;
  /** How the owner said yes, in a word of the product such as `touch-id`. The right keeps it. */
  readonly confirmedBy?: string;
}

/** The owner's yes to a request. Without `wants` it is what the program asked for. */
export interface AccessAnswer<TWhere> extends AccessTerm {
  readonly wants?: readonly AccessWant<TWhere>[];
  readonly reason?: string;
  /** How the owner said yes, as in {@link AccessGiven}. */
  readonly confirmedBy?: string;
  /** Who gets it, when that is not the program that asked: its project, or its whole machine. */
  readonly clientId?: string;
}

/** A right that is used now. End it with `run`, `follow` or `end`. */
export interface AccessUse<TWhere> {
  /**
   * The right that allowed it, of the program or of another of its holders. Give its ID to the
   * journal as `grantId`.
   */
  readonly grant: AccessGrant<TWhere>;
  /** Aborts when the right ends, with the `AppError` the program is to get. */
  readonly signal: AbortSignal;
  /** A command: it spends a right for one use when it succeeds, and not when it throws. */
  run<T>(work: (signal: AbortSignal) => T | Promise<T>): Promise<T>;
  /**
   * A stream: it breaks off when the right ends. A right for one use is spent when the reader
   * leaves or the source is at its end, and not when the source fails or the service stops.
   */
  follow<T>(source: AsyncIterable<T>): AsyncIterable<T>;
  /** Ends the use by hand. Only the first end counts. */
  end(how: { readonly spent: boolean }): void;
}

/** The rights of the programs of a local service, returned by {@link createLocalAccessStore}. */
export interface LocalAccessStore<TWhere, TAbilities extends AccessAbilities> {
  /**
   * The one question before an action: which right allows it. Throws `ACCESS_REQUIRED`,
   * `ACCESS_OVER_MACHINE` or `ACCESS_IN_USE`.
   */
  use(
    holders: AccessHolders,
    want: { readonly where: TWhere } & AccessNeed<TAbilities>,
  ): AccessUse<TWhere>;
  /** The right that would allow it, for what a program may see. It uses nothing. */
  find(
    holders: AccessHolders,
    want: { readonly where: TWhere } & AccessNeed<TAbilities>,
  ): AccessGrant<TWhere> | undefined;

  /**
   * A program asks: the first of the holders. `null`: one of them has each of it already. The same question again answers with the
   * request that waits, and for a while with the one that was denied.
   */
  ask(holders: AccessHolders, ask: AccessAsk<TWhere>): AccessRequest<TWhere> | null;
  request(requestId: string): AccessRequest<TWhere>;
  /** Waits until the owner answered or `timeoutMs` is over, then answers with the request. */
  waitForAnswer(
    requestId: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<AccessRequest<TWhere>>;

  /**
   * The owner's yes: to what was asked, to less of it, or to another place. It only adds: a right
   * that already gives more stays as it is, and the answer names it.
   */
  accept(requestId: string, answer: AccessAnswer<TWhere>): AccessRequest<TWhere>;
  deny(requestId: string): AccessRequest<TWhere>;
  /** The owner gives rights without a request. The same right again changes its time, also to a shorter one. */
  allow(clientId: string, given: AccessGiven<TWhere>): readonly AccessGrant<TWhere>[];
  /**
   * What of it the program does not have yet, or not for that long. The owner confirms this part;
   * when it is empty there is nothing to confirm.
   */
  adds(
    clientId: string,
    given: AccessTerm & { readonly wants: readonly AccessWant<TWhere>[] },
  ): readonly AccessWant<TWhere>[];
  /** Takes a right back. What goes on by it breaks off at once. */
  revoke(grantId: string): void;

  /** A right by its ID, also one that is over: for the words of a journal entry. */
  grant(grantId: string): AccessGrant<TWhere>;
  /** What one program and its other holders have, and what it asked for. */
  state(holders: AccessHolders): AccessState<TWhere>;
  /** The same of all programs. Never offer this call or the next one to a program. */
  overview(): AccessState<TWhere>;
  watchOverview(): AsyncIterable<LiveFeedItem<AccessState<TWhere>, AccessState<TWhere>>>;
  /** The live feed of one program. It ends with `ACCESS_REVOKED` when the owner stops it. */
  watch(
    holders: AccessHolders,
  ): AsyncIterable<LiveFeedItem<AccessState<TWhere>, AccessState<TWhere>>>;

  /** Asks again for all that goes on. Call it when `covers` would answer otherwise than before. */
  recheck(): void;
  /** Calls `listener` after a right or a request changed. Returns the way to stop. */
  onChange(listener: () => void): () => void;
  /**
   * For the stop of the service, before its server closes: breaks off what goes on without spending
   * a right for one use, and ends the feeds.
   */
  close(): void;
}
