/**
 * The next times too. A person who allows what an agent asks for in a program may allow more than this
 * once. What can be chosen is the program's: to whom, for which agents and until when, in its own
 * words. The host shows the choice and carries it back; the program keeps it.
 */
import { z } from 'zod';
import { MomentSchema, type ObjectMaker } from './values';

const Id = z.string().min(1).max(256);
const has = (options: readonly { id: string }[], id: string) =>
  options.some((one) => one.id === id);

export function grantOffer(object: ObjectMaker) {
  const OptionSchema = object({
    id: Id,
    label: z.string().min(1).max(200),
    detail: z.string().max(400).optional(),
  });
  return object({
    /** `only`: this once is no answer, so a yes always names what it allows. */
    mode: z.enum(['optional', 'only']),
    /** What is chosen before the person has touched anything. */
    defaults: object({
      /** The next times too, and not only this once. */
      permanent: z.boolean(),
      target: Id,
      scope: Id,
      /** One of `duration` and `expiresAt`. */
      duration: Id.optional(),
      expiresAt: MomentSchema.optional(),
    }),
    /** To whom or to what. */
    targets: z.array(OptionSchema).min(1).max(20),
    /** Which agents. */
    scopes: z.array(OptionSchema).min(1).max(20),
    /** Until when. */
    durations: z.array(OptionSchema).min(1).max(20),
    /** The person may name a time of their own. */
    allowCustomDate: z.boolean(),
  }).refine(
    ({ defaults, targets, scopes, durations, allowCustomDate }) => {
      const { duration, expiresAt } = defaults;
      const lasts =
        duration === undefined
          ? expiresAt !== undefined && allowCustomDate
          : expiresAt === undefined && has(durations, duration);
      return lasts && has(targets, defaults.target) && has(scopes, defaults.scope);
    },
    { message: 'What is chosen at first is one of the options', path: ['defaults'] },
  );
}

/** What the person may choose besides this one time. */
export const ProgramGrantOfferSchema = grantOffer(z.object);
/** What the person may choose besides this one time. */
export type ProgramGrantOffer = z.infer<typeof ProgramGrantOfferSchema>;

/** What the person chose: the options by their `id`, and one of `duration` and `expiresAt`. */
export const ProgramGrantChoiceSchema = z
  .strictObject({
    target: Id,
    scope: Id,
    duration: Id.optional(),
    expiresAt: MomentSchema.optional(),
  })
  .refine(
    ({ duration, expiresAt }) => (duration === undefined) !== (expiresAt === undefined),
    { message: 'It lasts for one of `duration` and `expiresAt`', path: ['duration'] },
  );
/** What the person chose: the options by their `id`, and one of `duration` and `expiresAt`. */
export type ProgramGrantChoice = z.infer<typeof ProgramGrantChoiceSchema>;

/**
 * Why a yes with this choice is none for this offer, or `undefined` when it is good. `createProgramHost`
 * asks it before the owner is asked; a host asks it before it sends the answer.
 */
export function programGrantProblem(
  offer: ProgramGrantOffer | undefined,
  choice: ProgramGrantChoice | undefined,
  now = Date.now(),
): string | undefined {
  if (choice === undefined)
    return offer?.mode === 'only'
      ? 'The question is what is allowed and for how long, and a plain yes does not say it'
      : undefined;
  if (!offer) return 'No lasting permission is offered here';
  const { target, scope, duration, expiresAt } = choice;
  if (!has(offer.targets, target) || !has(offer.scopes, scope))
    return 'That permission is not offered';
  if (duration !== undefined)
    return has(offer.durations, duration) ? undefined : 'That duration is not offered';
  if (!offer.allowCustomDate) return 'A date of your own is not taken';
  return expiresAt !== undefined && expiresAt > now
    ? undefined
    : 'The permission would already be over';
}
