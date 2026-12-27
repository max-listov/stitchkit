/**
 * The release contract of a Stitch product: what a release holds, what its installer answers and
 * what an installed product says about itself. One edition for every product, so one reader
 * installs, updates and shows all of them.
 *
 * Browser-safe on purpose: a release script writes these shapes and a settings screen reads them.
 * Every object keeps the fields it does not know — a product adds its own beside the common ones.
 * → ADR 0373.
 */
import { z } from 'zod';
import { compareCliVersions } from '../internal/version-order';

/** The edition a manifest declares; a reader refuses any other instead of guessing its fields. */
export const PRODUCT_RELEASE_SCHEMA = 'stitch-release/1';

/** The files every release holds beside its own assets, in a GitHub Release and in a folder alike. */
export const PRODUCT_RELEASE_FILES = {
  manifest: 'manifest.json',
  sums: 'SHA256SUMS',
  signature: 'SHA256SUMS.sig',
  installer: 'install.sh',
} as const;

/** One raw Ed25519 signature. */
const SIGNATURE_BYTES = 64;
/** A release carries one signature, and two while the product changes its key. */
const MAX_SIGNATURES = 2;

/** What `install.sh` exits with. */
export const PRODUCT_INSTALLER_EXIT = {
  done: 0,
  failed: 1,
  /** A rule said no: a downgrade, a second installation at the same time, an unsupported machine. */
  refused: 2,
  /** The network, the signature or a checksum. */
  unverified: 3,
} as const;

/** A product or runtime id: `demo-tool`, `bun`. */
export const ProductIdSchema = z
  .string()
  .max(64)
  .regex(
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/,
    'a product id is lowercase words joined by "-"',
  );

/** An exact SemVer 2.0.0 version, without a `v` and without a range. */
export const ProductVersionSchema = z
  .string()
  .max(128)
  .regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/, 'an exact version such as "1.4.0"')
  .refine(
    (version) => compareCliVersions(version, version) === 0,
    'the version is not SemVer 2.0.0',
  );

/** A file of a release: a plain name, so it can never leave the folder it is read from. */
const ReleaseFileNameSchema = z
  .string()
  .max(255)
  .regex(/^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/, 'a plain file name without a path');

const Sha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex characters');

/** What must be on the machine before the product: another product or `bun`, at least at `version`. */
export const ProductRequirementSchema = z.looseObject({
  tool: ProductIdSchema,
  version: ProductVersionSchema,
});
/** Another product, or `bun`, a release needs first. */
export type ProductRequirement = z.infer<typeof ProductRequirementSchema>;

/** One file of a release. */
export const ProductReleaseAssetSchema = z.looseObject({
  name: ReleaseFileNameSchema,
  /** `darwin`, `linux`, or `any` when the file does not depend on the platform. */
  platform: z.string().min(1),
  /** `arm64`, `x64`, or `any`. */
  arch: z.string().min(1),
  /** The product's own word for the file: `package`, `app`, `installer`, `notices`. */
  kind: z.string().min(1),
  sha256: Sha256Schema,
  bytes: z.number().int().nonnegative(),
});
/** One file of a release with its checksum. */
export type ProductReleaseAsset = z.infer<typeof ProductReleaseAssetSchema>;

function repeated(values: readonly string[]): string | undefined {
  return values.find((value, index) => values.indexOf(value) !== index);
}

/**
 * `manifest.json` of a release. `tool` and `version` are what bind the signed set to the product
 * and the tag it was asked for: a signature alone also fits an older release of the same product.
 */
export const ProductReleaseManifestSchema = z
  .looseObject({
    schema: z.literal(PRODUCT_RELEASE_SCHEMA),
    tool: ProductIdSchema,
    version: ProductVersionSchema,
    builtAt: z.iso.datetime({ offset: true }),
    /** Installed first, in this order; empty when the product needs nothing. */
    requires: z.array(ProductRequirementSchema),
    /** Every file of the release except `manifest.json`, `SHA256SUMS` and `SHA256SUMS.sig`. */
    assets: z.array(ProductReleaseAssetSchema).min(1),
  })
  .check((ctx) => {
    const { assets, requires, tool } = ctx.value;
    const refuse = (path: string, message: string) =>
      ctx.issues.push({ code: 'custom', input: ctx.value, path: [path], message });
    const names = assets.map((asset) => asset.name);
    const twice = repeated(names);
    if (twice !== undefined) refuse('assets', `${twice} is listed twice`);
    const { installer, manifest, signature, sums } = PRODUCT_RELEASE_FILES;
    if (!names.includes(installer)) refuse('assets', `${installer} is not listed`);
    for (const own of [manifest, sums, signature])
      if (names.includes(own)) refuse('assets', `${own} does not list itself`);
    const required = requires.map((entry) => entry.tool);
    const requiredTwice = repeated(required);
    if (requiredTwice !== undefined)
      refuse('requires', `${requiredTwice} is required twice`);
    if (required.includes(tool)) refuse('requires', `${tool} requires itself`);
  });
/** A release as its signed `manifest.json` describes it. */
export type ProductReleaseManifest = z.infer<typeof ProductReleaseManifestSchema>;

/** The last stdout line of a successful `install.sh --json`. */
export const ProductInstallReportSchema = z
  .looseObject({
    tool: ProductIdSchema,
    /** `returned`: the version kept from before was put back, whichever of the two is newer. */
    action: z.enum(['installed', 'updated', 'returned', 'noop']),
    /** The version that was there before; `null` for a first installation. */
    fromVersion: ProductVersionSchema.nullable(),
    toVersion: ProductVersionSchema,
  })
  .check((ctx) => {
    const { action, fromVersion, toVersion } = ctx.value;
    const refuse = (message: string) =>
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        path: ['fromVersion'],
        message,
      });
    if (action === 'installed' && fromVersion !== null)
      refuse('"installed" had no version before');
    if (
      (action === 'updated' || action === 'returned') &&
      (fromVersion === null || fromVersion === toVersion)
    )
      refuse(`"${action}" names the other version it replaced`);
    if (action === 'noop' && fromVersion !== toVersion)
      refuse('"noop" left the version as it was');
  });
/** What an installer says it did. */
export type ProductInstallReport = z.infer<typeof ProductInstallReportSchema>;

/** A product's own limit on how far it may be updated right now, with the reason for a person. */
export const ProductUpdateLimitSchema = z.looseObject({
  maxVersion: ProductVersionSchema,
  reason: z.string().min(1),
});
/** The newest version a product may have now, and why. */
export type ProductUpdateLimit = z.infer<typeof ProductUpdateLimitSchema>;

/** What the product's background process is doing; `not-applicable` when it has none. */
export const ProductDaemonStateSchema = z.enum([
  'running',
  'stopped',
  'unconfigured',
  'not-applicable',
]);
/** The state of a product's background process. */
export type ProductDaemonState = z.infer<typeof ProductDaemonStateSchema>;

/** The build of the installed files. */
export const ProductBuildSchema = z.object({
  /** `development` for one made from a working tree, whatever its version says. */
  kind: z.enum(['release', 'development']),
  commit: z.string().min(1).optional(),
  /** When it was built. */
  at: z.iso.datetime().optional(),
});
/** What the installed files were built from, and when. */
export type ProductBuild = z.infer<typeof ProductBuildSchema>;

/** A server the product is set up to talk to. Whether its key is accepted nobody asked. */
export const ProductServerSchema = z.object({
  /** The name of the profile: `prod`, `dev`. */
  name: z.string().min(1),
  /** The address, without a password and a query; `null` when the profile does not say it. */
  url: z.url().nullable(),
  /** Whether a key for it is kept here. Never the key or a part of it. */
  key: z.enum(['kept', 'absent', 'unknown']),
  /** Whether a command that names no server goes to this one. */
  selected: z.boolean(),
  /** Why the profile cannot be used, in one sentence. */
  problem: z.string().min(1).optional(),
});
/** One server of a product, and whether this machine has a key for it. */
export type ProductServer = z.infer<typeof ProductServerSchema>;

/** Where an agent reaches the tools of the product over MCP. */
export const ProductMcpSchema = z.object({
  /** What the server is called in the settings of an agent. */
  name: z.string().min(1),
  /** The server of the product it belongs to, when there are several. */
  server: z.string().min(1).optional(),
  at: z.union([
    z.object({ url: z.url() }),
    z.object({ command: z.array(z.string().min(1)).min(1).readonly() }),
  ]),
});
/** An MCP server of a product: an address, or the command that starts it. */
export type ProductMcp = z.infer<typeof ProductMcpSchema>;

/** The one line `<command> status --brief --json` prints, with exit code 0 in every state. */
export const ProductBriefStatusSchema = z.looseObject({
  tool: ProductIdSchema,
  /** The version of the installed files. */
  version: ProductVersionSchema,
  /** The version of the running process; it differs until the process restarts after an update. */
  daemonVersion: ProductVersionSchema.nullable().optional(),
  configured: z.boolean(),
  daemonState: ProductDaemonStateSchema,
  /** `null` when the product may be updated to any version. */
  update: ProductUpdateLimitSchema.nullable(),
  build: ProductBuildSchema.optional(),
  servers: z.array(ProductServerSchema).optional(),
  mcp: z.array(ProductMcpSchema).optional(),
  /** Why something here is not known, in one sentence for a person. */
  problem: z.string().min(1).optional(),
});
/** What an installed product says about itself. */
export type ProductBriefStatus = z.infer<typeof ProductBriefStatusSchema>;

const SUMS_LINE = /^([0-9a-f]{64}) [ *](\S+)$/;

/**
 * Read `SHA256SUMS`: `<sha256>␠␠<name>` per line, as `sha256sum` writes it. Throws on a line of
 * any other form and on a name listed twice — a skipped line would be a file nobody checked.
 */
export function parseProductReleaseSums(text: string): ReadonlyMap<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const match = SUMS_LINE.exec(line);
    const [, sha256, name] = match ?? [];
    if (sha256 === undefined || !ReleaseFileNameSchema.safeParse(name).success || !name)
      throw new Error(
        `SHA256SUMS has a line that is not "<sha256>  <name>": ${line.slice(0, 120)}`,
      );
    if (sums.has(name)) throw new Error(`SHA256SUMS lists ${name} twice`);
    sums.set(name, sha256);
  }
  return sums;
}

/**
 * Read `SHA256SUMS.sig`: one raw 64-byte Ed25519 signature over the bytes of `SHA256SUMS`, or two
 * of them one after the other while the product changes its key. The order means nothing and no
 * key is named: the release is authentic when any of them verifies against a key the reader pins.
 * Throws on any other length.
 */
export function splitProductReleaseSignatures(bytes: Uint8Array): readonly Uint8Array[] {
  const count = bytes.byteLength / SIGNATURE_BYTES;
  if (!Number.isInteger(count) || count < 1 || count > MAX_SIGNATURES)
    throw new Error(
      `SHA256SUMS.sig is ${bytes.byteLength} bytes; one or two 64-byte signatures are expected`,
    );
  return Array.from({ length: count }, (_, index) =>
    bytes.slice(index * SIGNATURE_BYTES, (index + 1) * SIGNATURE_BYTES),
  );
}
