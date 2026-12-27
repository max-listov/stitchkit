/**
 * What an installer has to know about a product before it is on the machine: where its releases
 * are, whose signature they carry and which command answers for it.
 *
 * The product owns this description and exports it from its own package; the application names the
 * products it installs. No product is named here. What a product needs first is not in it either:
 * its signed manifest says that, per version. → ADR 0373.
 */
import { z } from 'zod';
import { ProductIdSchema } from './release';

const CommandSchema = z
  .string()
  .regex(/^(?:~?(?:\/[A-Za-z0-9 ._@+-]+)+|[A-Za-z0-9._@+-]+)$/, {
    message: 'a command is a plain name or an absolute path',
  });

/** One product, as it describes itself. */
export const ProductDescriptionSchema = z.object({
  id: ProductIdSchema,
  /** The name a person sees. */
  label: z.string().min(1),
  /** `owner/name` on GitHub. A private one is read with the account of `gh`. */
  repository: z
    .string()
    .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/, {
      message: 'a repository is "owner/name"',
    }),
  /**
   * What the tags of its releases start with, before the version. Default: `v`. A second product of
   * one repository has its own, for example `agent-v`: the release GitHub calls the latest is then
   * another product, and the newest of this one is found among the tags.
   */
  tagPrefix: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9._-]*$/, {
      message: 'a tag starts with a letter and has letters, digits, ".", "_" and "-"',
    })
    .optional(),
  /**
   * A command name, or a path starting with `/` or `~/` when it is not in a usual bin folder. One
   * for each system where they differ; {@link productCommand} reads it.
   */
  command: z.union([
    CommandSchema,
    z.strictObject({ darwin: CommandSchema, linux: CommandSchema }),
  ]),
  /**
   * `keyId` → Ed25519 public key (SPKI PEM). While a product changes its key it names both here and
   * signs every release with both, so an application built before the change still verifies it.
   */
  publicKeys: z
    .record(z.string().min(1), z.string().min(1))
    .refine((keys) => Object.keys(keys).length > 0, 'at least one public key'),
});
/** What a product exports about itself for an installer. */
export type ProductDescription = z.infer<typeof ProductDescriptionSchema>;

/** The command that answers for a product on this system. */
export function productCommand(
  { command }: Pick<ProductDescription, 'command'>,
  system: 'darwin' | 'linux',
): string {
  return typeof command === 'string' ? command : command[system];
}

/**
 * Where a product's release is read from: its GitHub Release, or a folder of this host holding the
 * same files, less those for other machines. Both pass one check of the signature and the checksums.
 */
export const ProductSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('github-release') }),
  z.strictObject({
    kind: z.literal('folder'),
    path: z.string().startsWith('/', 'an absolute path'),
  }),
]);
/** Where the releases of a product are read from. */
export type ProductSource = z.infer<typeof ProductSourceSchema>;

/** The runtime a release may require. Installed like a product, from Bun's own releases. */
export const BUN_PRODUCT_ID = 'bun';
