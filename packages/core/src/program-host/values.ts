/** What the schemas of the contract between a program and its host are made of. */
import { z } from 'zod';

/** `z.object`, or `z.strictObject` where a field nobody knows is an error. */
export type ObjectMaker = <T extends z.core.$ZodLooseShape>(shape: T) => z.ZodObject<T>;

/** A picture is named by its content: the same one has the same name in every program. */
export const PictureDigestSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'the SHA-256 of a picture');

/** What the program finds a place or a sound of its own by. Nobody else knows what is in it. */
export const ProgramRefSchema = z.string().min(1).max(512);

/** One wording, or one per language: `{ en: 'Read Chat', de: 'Chat lesen' }`. */
export const ProgramWordsSchema = z.union([
  z.string().min(1),
  z.record(
    z
      .string()
      .max(35)
      .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/, 'a language tag'),
    z.string(),
  ),
]);
/** One wording, or one per language: `{ en: 'Read Chat', de: 'Chat lesen' }`. */
export type ProgramWords = z.infer<typeof ProgramWordsSchema>;

/** The name a program gives to an action or a question of its own. */
export const ProgramIdSchema = z.union([z.string().min(1).max(256), z.number().int()]);
/** The name a program gives to an action or a question of its own. */
export type ProgramId = z.infer<typeof ProgramIdSchema>;

/** A moment in milliseconds since 1970. */
export const MomentSchema = z.number().int().nonnegative().max(8.64e15);
