import { z } from 'zod';

/** They turn the text around them, so a question could read as another one. */
const TURNS_TEXT = /[\u202a-\u202e\u2066-\u2069]/g;

/** The words of a question. They come from the service, never from the program that asks for something. */
export const OwnerWordsSchema = z.object({
  /** What macOS shows after the name of the app: “Home wants to <reason>”. */
  reason: z.string().min(1).max(300),
  /** What an app with a window of its own shows besides, each with its label. */
  details: z
    .array(
      z
        .object({ label: z.string().min(1).max(80), value: z.string().max(4000) })
        .meta({ id: 'OwnerAskDetail' }),
    )
    .max(12),
});

/** The words of a question, as they are shown. */
export type OwnerWords = z.infer<typeof OwnerWordsSchema>;

/** The words as a person may see them: one line of reason, and no mark that turns the text. */
export function ownerWordsOf({
  reason,
  details = [],
}: {
  readonly reason: string;
  readonly details?:
    | readonly { readonly label: string; readonly value: string }[]
    | undefined;
}): OwnerWords {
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
