/** One spoken command and the function that carries it out, declared in one place. */
import type { OperationEffect } from '../contract/operation-effect';
import { transportResult } from '../internal/typed';
import type { SpokenAnswer } from './manifest';
import type { NumberOfSlot, OneOfSlot, OneSlot, SpokenSlot } from './slots';

type NamedIn<TSlot> = TSlot extends { readonly named?: () => infer TNamed }
  ? TNamed
  : never;

/** What the function gets: every declared slot, `undefined` for an optional one that was left out. */
export type SpokenNamed<TSlots> = {
  readonly [K in keyof TSlots]: NamedIn<TSlots[K]>;
};

type Dependency<TSlot> =
  TSlot extends OneOfSlot<infer TOf, infer TChosen, infer _TNamed>
    ? { of: TOf; chosen: TChosen }
    : TSlot extends NumberOfSlot<infer TOf, infer TChosen, infer _TNamed>
      ? { of: TOf; chosen: TChosen }
      : never;

type CheckedDependency<TSlots, TSlot, TOf, TChosen> = TOf extends keyof TSlots
  ? TSlots[TOf] extends OneSlot<infer TParent>
    ? undefined extends TParent
      ? undefined extends NamedIn<TSlot>
        ? CheckedChoice<TSlot, Exclude<TParent, undefined>, TChosen>
        : 'stitchkit: a required slot cannot depend on an optional one'
      : CheckedChoice<TSlot, TParent, TChosen>
    : 'stitchkit: `of` has to name a slot made by spokenSlot.one'
  : 'stitchkit: `of` names no slot of this command';

type CheckedChoice<TSlot, TParent, TChosen> = TParent extends TChosen
  ? TSlot
  : 'stitchkit: this slot does not take every value of the slot it depends on';

/** The slots as declared, with a message in place of one that depends on a slot it cannot. */
export type CheckedSpokenSlots<TSlots> = {
  readonly [K in keyof TSlots]: [Dependency<TSlots[K]>] extends [never]
    ? TSlots[K]
    : Dependency<TSlots[K]> extends { of: infer TOf; chosen: infer TChosen }
      ? CheckedDependency<TSlots, TSlots[K], TOf, TChosen>
      : never;
};

/** What a call carries besides what was named. */
export interface SpokenCall {
  readonly signal?: AbortSignal;
  /** The request, for a product that decides by who is asking. */
  readonly request?: Request;
}

/** Configuration for {@link spokenCommand}. */
export interface SpokenCommandConfig<TSlots extends Record<string, SpokenSlot>> {
  /** When people ask for it: "Starts a programme of a device". */
  readonly when: string;
  /** What sounds like it and is something else. */
  readonly not?: string;
  /** What people say, in English: "dishwasher on eco". Examples, not a grammar. */
  readonly phrases: readonly string[];
  /** Whether it only tells (`read`) or changes something (`write`). */
  readonly effect: OperationEffect;
  /** A person has to confirm before it is carried out. Default `false`. */
  readonly confirm?: boolean;
  /** Whether it can be asked for now. Without it the slots alone decide. */
  readonly available?: () => boolean;
  /** What the person names. */
  readonly slots?: TSlots & CheckedSpokenSlots<TSlots>;
  /** Carries it out and returns what became of it. The client puts that in the person's language. */
  readonly run: (
    named: SpokenNamed<TSlots>,
    call: SpokenCall,
  ) => SpokenAnswer | Promise<SpokenAnswer>;
}

/** One declared command. Its id is its key in `createSpokenCommands`. */
export interface SpokenCommand {
  readonly when: string;
  readonly not?: string;
  readonly phrases: readonly string[];
  readonly effect: OperationEffect;
  readonly confirm: boolean;
  readonly available: () => boolean;
  readonly slots: Readonly<Record<string, SpokenSlot>>;
  readonly run: (
    named: Readonly<Record<string, string | number | undefined>>,
    call: SpokenCall,
  ) => SpokenAnswer | Promise<SpokenAnswer>;
}

/** Declare a command: when it is asked for, what is named in it, and the function that runs it. */
export function spokenCommand<
  const TSlots extends Record<string, SpokenSlot> = Record<never, never>,
>(config: SpokenCommandConfig<TSlots>): SpokenCommand {
  return {
    when: config.when,
    ...(config.not !== undefined && { not: config.not }),
    phrases: config.phrases,
    effect: config.effect,
    confirm: config.confirm ?? false,
    available: config.available ?? (() => true),
    slots: config.slots ?? {},
    // The names were checked against these very slots before the call.
    run: (named, call) => config.run(transportResult<SpokenNamed<TSlots>>(named), call),
  };
}
