/**
 * What an installation remembers about its own updates. Browser-safe, so a screen can show it and
 * a contract can name it as an output.
 */
import { z } from 'zod';
import { ProductVersionSchema } from './release';

const MomentSchema = z.iso.datetime({ offset: true });

/** What an installation last learned about newer releases, and the last one it installed by itself. */
export const ProductUpdateRecordSchema = z.object({
  /** The newest release that was read. A look that fails keeps it. */
  latest: ProductVersionSchema.nullable(),
  /** When that release was built, if its source says so. */
  builtAt: MomentSchema.nullable(),
  /** When this installation first read about it. */
  seenAt: MomentSchema.nullable(),
  /** When it last looked, also in vain. */
  checkedAt: MomentSchema.nullable(),
  /** Why the last look failed, in one line; `null` when it did not. */
  problem: z.string().nullable(),
  /** The last installation. Without a `problem` it is done, not finished yet, or was cut off. */
  attempt: z
    .object({
      version: ProductVersionSchema,
      at: MomentSchema,
      problem: z.string().nullable(),
    })
    .nullable(),
});
/** What an installation last learned about newer releases, and the last one it installed by itself. */
export type ProductUpdateRecord = z.infer<typeof ProductUpdateRecordSchema>;
