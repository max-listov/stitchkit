/** The spoken commands of one product: the list as it is now, a call checked against it, and its revision. */
import type { z } from 'zod';
import { confirmationRequired } from '../contract/confirmation';
import { canonicalDigest } from '../internal/stable-digest';
import { createLiveFeed } from '../live/feed';
import type { LiveFeedItem } from '../live/feed-contract';
import { checkNamed } from './check';
import type { SpokenCall, SpokenCommand } from './command';
import { spokenErrors } from './contract';
import { describeSlots } from './describe';
import {
  type SpokenAnswer,
  type SpokenCommandManifest,
  SpokenCommandSchema,
  type SpokenManifest,
  SpokenManifestSchema,
  type SpokenRevision,
  type SpokenRunInput,
  SpokenRunInputSchema,
} from './manifest';

/** Configuration for {@link createSpokenCommands}. */
export interface SpokenCommandsConfig {
  /** The id of the product, for example `player`. */
  readonly product: string;
  /** What the product is, for a reader that has several: "Plays films in a shared room". */
  readonly about: string;
  /** Every command, by its id. */
  readonly commands: Readonly<Record<string, SpokenCommand>>;
}

/** The spoken commands of one product, returned by {@link createSpokenCommands}. */
export interface SpokenCommands {
  /** What can be asked for now. */
  list(): SpokenManifest;
  /** Check a call against the list of this moment, carry it out, return what became of it. */
  run(input: SpokenRunInput, call?: SpokenCall): Promise<SpokenAnswer>;
  /**
   * Call it when a name, a device or anything else a list is made of may have changed. Readers hear of
   * it only when the list did change, so calling it too often costs one reading of the lists.
   */
  changed(): void;
  /** The handlers for `implement(createSpokenCommandsContract({ scope }), spoken.handlers)`. */
  readonly handlers: {
    list(): SpokenManifest;
    run(context: {
      input: z.output<typeof SpokenRunInputSchema>;
      req?: Request;
      signal?: AbortSignal;
    }): Promise<SpokenAnswer>;
    watch(): AsyncIterable<LiveFeedItem<SpokenRevision, SpokenRevision>>;
  };
  /** Ends every watcher. For the shutdown of the service. */
  close(): void;
}

function firstIssue({ issues: [issue] }: z.ZodError): string {
  return `cannot be told: ${issue?.path.join('.')}: ${issue?.message}`;
}

/** Refuses a declaration no reader could use, where it is made and not at the first call. */
function assertDeclared(id: string, command: SpokenCommand): void {
  const parsed = SpokenCommandSchema.safeParse({
    id,
    when: command.when,
    not: command.not,
    effect: command.effect,
    confirm: command.confirm,
    phrases: command.phrases,
    slots: Object.fromEntries(
      Object.entries(command.slots).map(([name, { asks, optional }]) => [
        name,
        { kind: 'words', asks, optional },
      ]),
    ),
  });
  if (!parsed.success) {
    throw new Error(`createSpokenCommands: command "${id}" ${firstIssue(parsed.error)}`);
  }
  for (const [name, slot] of Object.entries(command.slots)) {
    if (!('of' in slot)) continue;
    const parent = Object.hasOwn(command.slots, slot.of)
      ? command.slots[slot.of]
      : undefined;
    if (parent?.kind !== 'one' || (parent.optional && !slot.optional)) {
      throw new Error(
        `createSpokenCommands: command "${id}": slot "${name}" depends on "${slot.of}", which has to be ${parent?.kind === 'one' ? 'required too' : 'a slot made by spokenSlot.one'}`,
      );
    }
  }
}

/** Serve the commands a product declares. */
export function createSpokenCommands(config: SpokenCommandsConfig): SpokenCommands {
  const declared = new Map(Object.entries(config.commands));
  for (const [id, command] of declared) assertDeclared(id, command);

  function describe(id: string): SpokenCommandManifest | undefined {
    const command = declared.get(id);
    const slots = command && describeSlots(id, command);
    if (!command || !slots) return undefined;
    return {
      id,
      when: command.when,
      ...(command.not !== undefined && { not: command.not }),
      effect: command.effect,
      confirm: command.confirm,
      phrases: [...command.phrases],
      slots,
    };
  }

  function list(): SpokenManifest {
    const content = {
      product: config.product,
      about: config.about,
      commands: [...declared.keys()].flatMap((id) => describe(id) ?? []),
    };
    const parsed = SpokenManifestSchema.safeParse({
      ...content,
      revision: canonicalDigest(content),
    });
    if (parsed.success) return parsed.data;
    // Not the ZodError itself: a server would answer that as a mistake of the caller.
    throw new Error(
      `The spoken commands of "${config.product}" ${firstIssue(parsed.error)}`,
    );
  }

  async function run(
    input: SpokenRunInput,
    call: SpokenCall = {},
  ): Promise<SpokenAnswer> {
    const { command: id, named, confirmed } = SpokenRunInputSchema.parse(input);
    const told = describe(id);
    const command = declared.get(id);
    if (!told || !command)
      throw spokenErrors.errors.SPOKEN_COMMAND_GONE({ details: { command: id } });
    const checked = checkNamed(id, Object.keys(command.slots), told.slots, named);
    if (!confirmed && (told.confirm || checked.confirm)) {
      throw confirmationRequired([`"${id}" waits for a person to say yes`]);
    }
    // Nothing is awaited between the check and this call, so what was checked is still there.
    return command.run(checked.values, call);
  }

  const feed = createLiveFeed<SpokenRevision, SpokenRevision>({
    state: () => ({ revision: list().revision }),
    key: () => 'revision',
  });
  /** The revision every open reader has at least heard of. */
  let announced: string | undefined;

  return {
    list,
    run,
    changed() {
      if (feed.readers === 0) return;
      const { revision } = list();
      if (revision === announced) return;
      announced = revision;
      feed.publish({ revision });
    },
    handlers: {
      list,
      run: ({ input, req, signal }) =>
        run(input, { ...(req && { request: req }), ...(signal && { signal }) }),
      watch() {
        // Only the first reader sets it: a later one may see a change the others were not told of yet.
        if (feed.readers === 0) announced = list().revision;
        return feed.open();
      },
    },
    close: () => feed.close(),
  };
}
