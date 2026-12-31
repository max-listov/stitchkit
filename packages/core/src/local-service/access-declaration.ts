/**
 * What a program can be allowed to do, said once: the places of the product, its abilities and the
 * actions of each. The service checks with it, and its contract and its clients read the same words.
 *
 * Every right has one shape: who, where, which ability, which action and for how long. An ability is
 * a value, so a new one is one more line of `abilities` and nothing else.
 */
import { z } from 'zod';
import {
  type DefinedErrors,
  defineErrors,
  type ErrorVocabularyCode,
} from '../contract/errors-factory';
import { LocalClientRequestStateSchema } from './client-request-state';

/** How many rights one request or one answer of the owner names. */
const MAX_WANTS = 40;
const MAX_REASON = 200;

const retryable = false;
const definitions = {
  /** Nothing allows it: it was never given, is over, or was taken back. */
  ACCESS_REQUIRED: { status: 403, retryable },
  /** The program has the right, and the machine it works on does not. */
  ACCESS_OVER_MACHINE: { status: 403, retryable },
  /** The right is for one use, and that use goes on. */
  ACCESS_IN_USE: { status: 409, retryable },
  /** The owner took the right back while it was used. */
  ACCESS_REVOKED: { status: 403, retryable },
  /** The time of the right was over while it was used. */
  ACCESS_EXPIRED: { status: 403, retryable },
  /** There is no right with this ID. */
  ACCESS_NOT_FOUND: { status: 404, retryable },
  /** The end that the owner chose has passed already. */
  ACCESS_TERM_PAST: { status: 409, retryable },
  /** Too many questions of this program wait for the owner. */
  ACCESS_REQUESTS_FULL: { status: 429, retryable },
} as const;

/** Why a program may not do something, for `refuses` of a contract and for a client. */
export const accessErrors: DefinedErrors<typeof definitions> = defineErrors(definitions);

/** Why a program may not do something. */
export type AccessErrorCode = ErrorVocabularyCode<typeof definitions>;

/** One action of an ability. */
export interface AccessAction {
  /** What the program does then, for the sentence “Player can … on Desk board”. */
  readonly words: string;
  /** The product writes no journal entry for it, so its use is `null` and not zero. */
  readonly uncounted?: boolean;
}

/** One ability of the product and what can be done with it. */
export interface AccessAbility {
  readonly title: string;
  readonly actions: Readonly<Record<string, AccessAction>>;
}

/** The abilities of a product by name. An ability may carry fields of the product's own. */
export type AccessAbilities = Readonly<Record<string, AccessAbility>>;

/** An ability together with one of its own actions. */
export type AccessNeed<TAbilities extends AccessAbilities> = {
  [Name in keyof TAbilities & string]: {
    readonly ability: Name;
    readonly action: keyof TAbilities[Name]['actions'] & string;
  };
}[keyof TAbilities & string];

/** One thing a program wants to do, as it is stored and sent: the names are plain words. */
export interface AccessWant<TWhere> {
  readonly where: TWhere;
  readonly ability: string;
  readonly action: string;
}

/** For how long. A stream is one use, and it ends when the program itself stops. */
export interface AccessTerm {
  readonly once: boolean;
  /** Milliseconds since the epoch; `null` until the owner takes it back. */
  readonly until: number | null;
}

/** One right of one program. */
export interface AccessGrant<TWhere> extends AccessWant<TWhere>, AccessTerm {
  readonly id: string;
  readonly clientId: string;
  /** Why the program has it, in its own words or in those of the owner. */
  readonly reason: string | null;
  /** How the owner said yes, in a word of the product such as `touch-id`. `null`: not told. */
  readonly confirmedBy: string | null;
  readonly createdAt: number;
}

/** A right as the owner and the program see it. */
export interface AccessGrantView<TWhere> extends AccessGrant<TWhere> {
  /** `false`: the machine the program works on does not have it, so it opens nothing now. */
  readonly open: boolean;
  /** By the journal; `null` for an action nobody writes down. */
  readonly used: { readonly lastDay: number; readonly lastAt: number | null } | null;
}

/** Where a request for access stands. */
export type AccessRequestState = Exclude<
  z.infer<typeof LocalClientRequestStateSchema>,
  'replaced'
>;

/** What a program asked the owner for. */
export interface AccessRequest<TWhere> {
  readonly id: string;
  readonly clientId: string;
  readonly wants: readonly AccessWant<TWhere>[];
  /** The owner reads it as it is. */
  readonly reason: string;
  /** What the program asked for; the owner decides. `null`: it did not say. */
  readonly term: AccessTerm | null;
  readonly state: AccessRequestState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedAt: number | null;
  /** The rights the owner gave with the answer. They may be other ones than the wants. */
  readonly grantIds: readonly string[];
}

/** Rights that hold and requests with their answers: of one program, or of all for the owner. */
export interface AccessState<TWhere> {
  readonly grants: readonly AccessGrantView<TWhere>[];
  readonly requests: readonly AccessRequest<TWhere>[];
}

/** What {@link defineAccess} is told. */
export interface AccessConfig<TWhere, TAbilities extends AccessAbilities> {
  /** The places of the product: a device, a phone and a contact, an account and a chat. */
  readonly where: z.ZodType<TWhere, TWhere>;
  readonly abilities: TAbilities;
  /** `false` refuses an ability in a place it does not belong to. Without it any place will do. */
  readonly fits?: (want: AccessWant<TWhere>) => boolean;
}

/** The declaration of a product's access, returned by {@link defineAccess}. */
export interface AccessDeclaration<TWhere, TAbilities extends AccessAbilities> {
  readonly where: z.ZodType<TWhere, TWhere>;
  readonly abilities: TAbilities;
  /** For the contract of the product. */
  readonly schemas: {
    /** One thing to do: refuses an ability or an action that is not declared. */
    readonly want: z.ZodType<AccessWant<TWhere>, AccessWant<TWhere>>;
    readonly wants: z.ZodType<readonly AccessWant<TWhere>[], AccessWant<TWhere>[]>;
    readonly reason: z.ZodType<string, string>;
    readonly term: z.ZodType<AccessTerm, AccessTerm>;
    /** What is read: also a right of a newer service, whose ability this program does not know. */
    readonly grant: z.ZodType<AccessGrantView<TWhere>, AccessGrantView<TWhere>>;
    readonly request: z.ZodType<AccessRequest<TWhere>, AccessRequest<TWhere>>;
    readonly state: z.ZodType<AccessState<TWhere>, AccessState<TWhere>>;
  };
  /** The words of an action, or `undefined` when it is not declared. */
  action(ability: string, action: string): AccessAction | undefined;
}

/** The own member of a record that is asked for by a name from outside. */
const own = <T>(record: Readonly<Record<string, T>>, name: string): T | undefined =>
  Object.hasOwn(record, name) ? record[name] : undefined;

/**
 * Declares where and what a program can be allowed. Keep it in the package that the service and its
 * clients share, build the contract from `schemas`, and give it to `createLocalAccessStore`.
 */
export function defineAccess<TWhere, const TAbilities extends AccessAbilities>(
  config: AccessConfig<TWhere, TAbilities>,
): AccessDeclaration<TWhere, TAbilities> {
  const { abilities, where, fits } = config;
  const action = (ability: string, name: string): AccessAction | undefined => {
    const found = own<AccessAbility>(abilities, ability);
    return found && own(found.actions, name);
  };
  const listed = Object.entries<AccessAbility>(abilities).map(
    ([name, { actions }]) => `${name} (${Object.keys(actions).join(', ')})`,
  );
  if (listed.length === 0)
    throw new TypeError('[stitchkit] defineAccess: abilities are empty');
  const plain = {
    where,
    ability: z.string().min(1).max(64),
    action: z.string().min(1).max(64),
  };
  const wanted = z
    .strictObject({
      ...plain,
      ability: plain.ability.describe(
        `An ability with its actions: ${listed.join('; ')}`,
      ),
    })
    .refine((want) => action(want.ability, want.action) !== undefined, {
      message: 'There is no such ability, or it has no such action',
    })
    .refine((want) => fits?.(want) ?? true, {
      message: 'This ability does not belong to this place',
    });
  const instant = z.number().int().nonnegative();
  const term = { once: z.boolean(), until: instant.nullable() };
  const grant = z.object({
    id: z.string(),
    clientId: z.string(),
    ...plain,
    ...term,
    reason: z.string().nullable(),
    confirmedBy: z.string().nullable(),
    createdAt: instant,
    open: z.boolean(),
    used: z
      .object({ lastDay: z.number().int().nonnegative(), lastAt: instant.nullable() })
      .nullable(),
  });
  const request = z.object({
    id: z.string(),
    clientId: z.string(),
    wants: z.array(z.object(plain)),
    reason: z.string(),
    term: z.object(term).nullable(),
    state: LocalClientRequestStateSchema.exclude(['replaced']),
    createdAt: instant,
    expiresAt: instant,
    decidedAt: instant.nullable(),
    grantIds: z.array(z.string()),
  });
  return {
    where,
    abilities,
    schemas: {
      want: wanted,
      wants: z.array(wanted).min(1).max(MAX_WANTS),
      reason: z.string().trim().min(1).max(MAX_REASON),
      term: z.strictObject(term),
      grant,
      request,
      state: z.object({ grants: z.array(grant), requests: z.array(request) }),
    },
    action,
  };
}
