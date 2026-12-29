/** What a person can name in a command, declared so that the function gets exactly that. */
import type { SpokenOption, SpokenRange } from './manifest';

/** One thing that can be named, with the value the function gets. */
export interface NamedOption<TValue extends string> extends SpokenOption {
  readonly value: TValue;
}

/** What the function gets for a slot: `undefined` as well when it may be left out. */
export type SlotValue<TValue, TOptional extends boolean> = TOptional extends true
  ? TValue | undefined
  : TValue;

/** What every slot has. */
export interface SlotBase<TNamed> {
  /** What is asked for, for a reader that has to ask the person: "Which device". */
  readonly asks: string;
  readonly optional: boolean;
  /** Carries the type the function gets. It is never set. */
  readonly named?: () => TNamed;
}

/** One of the things that are there now. */
export interface OneSlot<TNamed> extends SlotBase<TNamed> {
  readonly kind: 'one';
  options(): readonly SpokenOption[];
}

/** One of the things another slot decides: the modes of the chosen device. */
export interface OneOfSlot<TOf extends string, TChosen extends string, TNamed>
  extends SlotBase<TNamed> {
  readonly kind: 'one-of';
  readonly of: TOf;
  options(chosen: TChosen): readonly SpokenOption[];
}

/** A number within bounds. */
export interface NumberSlot<TNamed> extends SlotBase<TNamed> {
  readonly kind: 'number';
  range(): SpokenRange | undefined;
}

/** A number whose bounds another slot decides: what the chosen heater can be set to. */
export interface NumberOfSlot<TOf extends string, TChosen extends string, TNamed>
  extends SlotBase<TNamed> {
  readonly kind: 'number-of';
  readonly of: TOf;
  range(chosen: TChosen): SpokenRange | undefined;
}

/** Free words: the text of a message. */
export interface WordsSlot<TNamed> extends SlotBase<TNamed> {
  readonly kind: 'words';
}

/** Any slot, as made by `spokenSlot`. */
export type SpokenSlot =
  | OneSlot<string | undefined>
  | OneOfSlot<string, string, string | undefined>
  | NumberSlot<number | undefined>
  | NumberOfSlot<string, string, number | undefined>
  | WordsSlot<string | undefined>;

/** What every slot is told. */
export interface SpokenSlotConfig<TOptional extends boolean> {
  /** What is asked for, for a reader that has to ask the person: "Which device". */
  readonly asks: string;
  /** The person may leave it out; the function then gets `undefined`. Default `false`. */
  readonly optional?: TOptional;
}

/** A slot whose list or range the answer to another slot decides. */
export interface SpokenDependentSlotConfig<TOf extends string, TOptional extends boolean>
  extends SpokenSlotConfig<TOptional> {
  /** The slot of the same command whose answer decides. */
  readonly of: TOf;
}

/**
 * What can be named. A list or a range is a function: it is asked anew each time, so it gives what is
 * there now. A required slot that has nothing to offer takes its command off the list.
 */
export const spokenSlot = {
  /** One of the things that are there now. */
  one<const TValue extends string, TOptional extends boolean = false>(
    config: SpokenSlotConfig<TOptional> & {
      readonly options: () => readonly NamedOption<TValue>[];
    },
  ): OneSlot<SlotValue<TValue, TOptional>> {
    return { ...base(config), kind: 'one', options: config.options };
  },
  /** One of the things another slot decides: the modes of the chosen device. */
  oneOf<
    const TOf extends string,
    const TValue extends string,
    TChosen extends string = string,
    TOptional extends boolean = false,
  >(
    config: SpokenDependentSlotConfig<TOf, TOptional> & {
      readonly options: (chosen: TChosen) => readonly NamedOption<TValue>[];
    },
  ): OneOfSlot<TOf, TChosen, SlotValue<TValue, TOptional>> {
    return { ...base(config), kind: 'one-of', of: config.of, options: config.options };
  },
  /** A number within bounds; `undefined` when none can be set now. */
  number<TOptional extends boolean = false>(
    config: SpokenSlotConfig<TOptional> & {
      readonly range: () => SpokenRange | undefined;
    },
  ): NumberSlot<SlotValue<number, TOptional>> {
    return { ...base(config), kind: 'number', range: config.range };
  },
  /** A number whose bounds another slot decides: what the chosen heater can be set to. */
  numberOf<
    const TOf extends string,
    TChosen extends string = string,
    TOptional extends boolean = false,
  >(
    config: SpokenDependentSlotConfig<TOf, TOptional> & {
      readonly range: (chosen: TChosen) => SpokenRange | undefined;
    },
  ): NumberOfSlot<TOf, TChosen, SlotValue<number, TOptional>> {
    return { ...base(config), kind: 'number-of', of: config.of, range: config.range };
  },
  /** Free words: the text of a message. */
  words<TOptional extends boolean = false>(
    config: SpokenSlotConfig<TOptional>,
  ): WordsSlot<SlotValue<string, TOptional>> {
    return { ...base(config), kind: 'words' };
  },
};

function base(config: SpokenSlotConfig<boolean>) {
  return { asks: config.asks, optional: config.optional ?? false };
}
