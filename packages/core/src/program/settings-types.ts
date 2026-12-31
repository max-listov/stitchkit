import type { z } from 'zod';
import type { ProgramFolders } from './folders';
import type { SettingKind, SettingPart } from './setting-kind';

/** Why settings could not be read or changed. */
export type SettingsErrorCode =
  /** The file of the settings cannot be read, or is not JSON with an object in it. */
  | 'BROKEN_FILE'
  /** The file holds a value of this setting that its schema refuses. */
  | 'BAD_VALUE'
  | 'UNKNOWN_SETTING'
  /** A new value was refused before it was written. */
  | 'REFUSED'
  /** The change gives more rights than there were, and its {@link SettingNote} does not allow that. */
  | 'OPENS_MORE'
  /** A new value was not there after the write; the values before it are back. */
  | 'NOT_WRITTEN';

/** The message never holds the value of a secret. */
export class SettingsError extends Error {
  constructor(
    readonly code: SettingsErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'SettingsError';
  }
}

/** What a check of a new value found: nothing, a warning for the person, or a reason to refuse. */
export type SettingVerdict =
  | { readonly warn: string }
  | { readonly refuse: string }
  | undefined;

/** Where a window shows a setting. The names are the program's own. */
export interface SettingPlace {
  readonly page: string;
  readonly section?: string;
}

/** One setting, described once for the program, its command and its window. */
export interface SettingDefinition<T extends z.ZodType = z.ZodType> {
  /** Around `secret()` of `stitchkit/env` the value is never shown, logged or written to the journal. */
  readonly schema: T;
  /** The value while nobody set one. Without it the schema has to accept an absent value. */
  readonly default?: z.input<T>;
  /** What the setting changes, in plain words for the person who sets it. */
  readonly changes: string;
  /** The program takes the value only when it starts again. */
  readonly restart?: boolean;
  /** The short name of the setting in a window and its search. */
  readonly title?: string;
  /** Where a window shows it. */
  readonly place?: SettingPlace;
  /**
   * Looks at a value the schema accepted, before it is written: whether the machine has the memory,
   * whether the service exists. `settings` holds all values as they will be after the change.
   */
  check?(
    value: z.output<T>,
    settings: Readonly<Record<string, unknown>>,
  ): SettingVerdict | Promise<SettingVerdict>;
  /**
   * Whether the change gives more rights than there were, so that whoever makes it asks the person
   * first. A value nobody set is the default. When the value before cannot be read, the change counts
   * as one that does, and this is not called.
   */
  opens?(before: z.output<T>, after: z.output<T>): boolean;
}

/** The schemas of the settings by their names. */
export type SettingSchemas = Record<string, z.ZodType>;

/** What the program reads: every setting as its schema gives it. */
export type SettingValues<T extends SettingSchemas> = {
  readonly [N in keyof T]: z.output<T[N]>;
};

type EntryChange<N, V> =
  V extends Readonly<Record<string, infer E>>
    ?
        | { readonly name: N; readonly key: string; readonly value: E }
        | { readonly name: N; readonly key: string; readonly reset: true }
    : never;

/** A new value, one entry of a setting that is an object, or a return to the default. */
export type SettingChange<T extends SettingSchemas> = {
  [N in keyof T & string]:
    | { readonly name: N; readonly key?: never; readonly value: z.input<T[N]> }
    | { readonly name: N; readonly key?: never; readonly reset: true }
    | EntryChange<N, z.input<T[N]>>;
}[keyof T & string];

/** A {@link SettingChange} whose name and value are known only when the program runs. */
export interface SettingAssignment {
  readonly name: string;
  readonly key?: string;
  readonly value?: unknown;
  readonly reset?: true;
}

/** Why a change is made, and by whom. */
export interface SettingNote {
  /** Why the value is changed. The journal keeps it. */
  readonly why: string;
  /** Who changes it. Default: the account, and the one that called `sudo`. */
  readonly by?: string;
  /**
   * `false` refuses a change that gives more rights with `OPENS_MORE`, while nobody else can write. For
   * a caller that has not asked the person: between `plan` and `change` the value may have changed.
   */
  readonly mayOpen?: boolean;
}

/** One change as it was made. A secret has neither `from` nor `to`. */
export interface SettingChanged {
  readonly name: string;
  readonly key?: string;
  readonly from?: unknown;
  readonly to?: unknown;
  readonly secret?: true;
  /** The program takes the value only when it starts again. */
  readonly restart?: true;
  /** The setting gives more rights than before, all changes of it together. */
  readonly opens?: true;
}

/** What a change did, or would do. */
export interface SettingsOutcome {
  /** Empty when every value was there already. */
  readonly changed: readonly SettingChanged[];
  readonly warnings: readonly string[];
}

/** A line of the journal. */
export interface SettingRecord extends SettingChanged {
  readonly at: string;
  readonly by: string;
  readonly why: string;
}

/** One setting as a command or a window shows it. */
export interface SettingState {
  readonly name: string;
  readonly changes: string;
  readonly restart: boolean;
  readonly secret: boolean;
  /** Somebody gave it a value; otherwise it has the default. */
  readonly set: boolean;
  /** Absent for a secret and for a value that cannot be read. */
  readonly value?: unknown;
  readonly default?: unknown;
  /** Why the value cannot be read. */
  readonly problem?: string;
  readonly last?: SettingRecord;
  readonly title?: string;
  readonly place?: SettingPlace;
  /** Which field a window draws for it, read from the schema. */
  readonly kind: SettingKind;
  /** What a list, a record, an object or a choice of kinds holds. */
  readonly parts?: SettingPart[];
}

/** Settings whose names are known only when the program runs, as a command and a window take them. */
export interface AnyProgramSettings {
  readonly folders: ProgramFolders;
  readonly definitions: Readonly<Record<string, SettingDefinition>>;
  list(): readonly SettingState[];
  plan(changes: readonly SettingAssignment[]): Promise<SettingsOutcome>;
  change(
    changes: readonly SettingAssignment[],
    note: SettingNote,
  ): Promise<SettingsOutcome>;
}

/** The settings of a program with their names and types. */
export interface ProgramSettings<T extends SettingSchemas> extends AnyProgramSettings {
  /**
   * The values as the file holds them now. A value that cannot be read throws a `SettingsError`
   * when it is asked for, so one bad value does not take the others away. Shown or serialised, the
   * object hides its secrets.
   */
  read(): SettingValues<T>;
  /** What `change` would do. Checks everything and writes nothing. */
  plan(changes: readonly SettingChange<T>[]): Promise<SettingsOutcome>;
  /** All the changes or none of them, one caller at a time, read back before it answers. */
  change(
    changes: readonly SettingChange<T>[],
    note: SettingNote,
  ): Promise<SettingsOutcome>;
  /**
   * Changes what else the program keeps in the file of its settings. `edit` gets the members that are
   * not settings and answers with all of them that shall stay. It waits for its turn with `change`, so
   * neither loses what the other wrote. A setting in the answer is refused: `change` says why it changed.
   */
  changeOthers(
    edit: (
      others: Readonly<Record<string, unknown>>,
    ) => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>,
  ): Promise<void>;
}

/** The folders the settings live in, and the settings. */
export interface DefineSettingsOptions<T extends SettingSchemas> {
  readonly folders: ProgramFolders;
  /**
   * The name of the file inside `folders.config`, for a program that keeps a JSON file there already.
   * Default `settings.json`. What else the file holds stays in it.
   */
  readonly file?: string;
  readonly settings: { readonly [N in keyof T]: SettingDefinition<T[N]> };
  /**
   * Asks the running program which values it works with, after they are written. A reason in the
   * answer refuses the change and puts the values before it back.
   */
  confirm?(values: SettingValues<T>): string | undefined | Promise<string | undefined>;
}
