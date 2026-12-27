/**
 * Install, update and read products on one machine: `status` and `plan` change nothing, `apply`
 * runs exactly the plan whose digest it is given. Each takes a list and reads the machine in one
 * run, however long the list is.
 */
import { createPublicKey } from 'node:crypto';
import { assertTimerMs } from '../internal/deadline';
import { createSafeFetch, type SafeFetch } from '../internal/safe-fetch';
import { compareCliVersions } from '../internal/version-order';
import { type BunLocation, newestBunVersion } from './bun-release';
import {
  BUN_PRODUCT_ID,
  type ProductDescription,
  ProductDescriptionSchema,
  ProductSourceSchema,
} from './description';
import type { ProductMachine } from './machine';
import { type ProductReading, readMachine } from './machine-reading';
import {
  type InstallableProduct,
  lowerLimit,
  type PlannerContext,
  type ProductInstallRequest,
  preparePlan,
} from './planner';
import {
  type ProductUpdateLimit,
  ProductUpdateLimitSchema,
  ProductVersionSchema,
} from './release';
import { ProductReleaseError } from './release-download';
import type {
  ProductInstallEvent,
  ProductOutcome,
  ProductPlan,
  ProductState,
} from './result';
import { newestVersion } from './sealed-release';
import { runSteps, type StepOptions } from './step';

const DEFAULT_READ_TIMEOUT_MS = 20_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 15 * 60_000;

/** Options of {@link createProductInstaller}. */
export interface ProductInstallerOptions {
  /** Where to install: {@link createLocalProductMachine}, or the application's own way to a machine. */
  readonly machine: ProductMachine;
  /** What this application installs. A product required by one of them has to be here too. */
  readonly products: readonly InstallableProduct[];
  /** Where a required Bun goes: `home` (default, `~/.bun`) or `system` (`/usr/local`, for services). */
  readonly bunLocation?: BunLocation;
  /** Replaces the HTTPS client that reads releases. Default: one that takes only public HTTPS addresses. */
  readonly fetch?: SafeFetch;
  /**
   * The `gh` that reads the releases of a private repository, asked only when GitHub refuses without an
   * account. Default: the one of the person. `false` asks nobody.
   */
  readonly gh?: string | false;
  /** How long one read of the machine may take. Default 20 000. */
  readonly readTimeoutMs?: number;
  /** How long one step may take, its download included. Default 900 000 (15 minutes). */
  readonly installTimeoutMs?: number;
}

/** Options of `status`. */
export interface ProductStatusOptions {
  /** Ids of the installer's products, or `bun`. */
  readonly products: readonly string[];
  /** Ask the sources for the newest versions too. Default `true`; `false` reads the machine alone. */
  readonly checkLatest?: boolean;
  /** The limits the application would plan with, so `update` answers for the same plan. */
  readonly limits?: ProductInstallRequest['limits'];
  readonly signal?: AbortSignal;
}

/** Options of `plan`. */
export interface ProductPlanOptions extends ProductInstallRequest {
  readonly signal?: AbortSignal;
}

/** Options of `apply`: the request of the plan, and the digest a person confirmed. */
export interface ProductApplyOptions extends ProductInstallRequest {
  /** `digest` of the plan that was shown. */
  readonly digest: string;
  /** Stops the running step, whose installer puts back what it had, and skips the rest. */
  readonly signal?: AbortSignal;
  /** Every event as it happens. An observer that throws does not stop the installation. */
  readonly onEvent?: (event: ProductInstallEvent) => void;
}

/** Products of one machine. */
export interface ProductInstaller {
  /** One state per product, in the order asked. Never throws for what the machine or a source answers. */
  status(options: ProductStatusOptions): Promise<ProductState[]>;
  /** What an installation would do now: one plan and one digest for the whole list. */
  plan(options: ProductPlanOptions): Promise<ProductPlan>;
  /** Run the plan with this digest. With any other, nothing runs and the answer has the plan as it is now. */
  apply(options: ProductApplyOptions): Promise<ProductOutcome>;
}

function checkedProducts(
  entries: readonly InstallableProduct[],
): ReadonlyMap<string, InstallableProduct> {
  const products = new Map<string, InstallableProduct>();
  for (const entry of entries) {
    const product: ProductDescription = ProductDescriptionSchema.parse(entry.product);
    const source = ProductSourceSchema.parse(entry.source);
    if (product.id === BUN_PRODUCT_ID || products.has(product.id))
      throw new Error(`[stitchkit] products: ${product.id} is described twice`);
    for (const [keyId, pem] of Object.entries(product.publicKeys))
      if (publicKeyType(pem) !== 'ed25519')
        throw new Error(
          `[stitchkit] products: key ${keyId} of ${product.id} is not Ed25519 PEM`,
        );
    products.set(product.id, { product, source });
  }
  return products;
}

function publicKeyType(pem: string): string | undefined {
  try {
    return createPublicKey(pem).asymmetricKeyType;
  } catch {
    // Not a key at all: the caller names it.
    return undefined;
  }
}

/** Create the installer of one machine. */
export function createProductInstaller(
  options: ProductInstallerOptions,
): ProductInstaller {
  assertTimerMs('[stitchkit] products: readTimeoutMs', options.readTimeoutMs);
  assertTimerMs('[stitchkit] products: installTimeoutMs', options.installTimeoutMs);
  const { machine } = options;
  const products = checkedProducts(options.products);
  const fetch = options.fetch ?? createSafeFetch({ requireHttps: true });
  const readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const installTimeoutMs = options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;

  const known = (ids: Iterable<string>): void => {
    for (const id of ids)
      if (id !== BUN_PRODUCT_ID && !products.has(id))
        throw new Error(
          `[stitchkit] products: ${id} is not one of this installer's products`,
        );
  };
  const read: StepOptions['read'] = (ids, signal) =>
    readMachine({
      machine,
      commands: ids.map((id) => {
        const entry = products.get(id);
        return { id, command: entry?.product.command ?? id, brief: entry !== undefined };
      }),
      timeoutMs: readTimeoutMs,
      signal,
    });
  const { gh = 'gh' } = options;
  const context: PlannerContext = { machine, products, fetch, gh };
  const stepOptions: StepOptions = {
    machine,
    read,
    installTimeoutMs,
    bunLocation: options.bunLocation ?? 'home',
  };

  const checkRequest = ({
    products: ids,
    versions = {},
    limits = {},
  }: ProductInstallRequest) => {
    known([...ids, ...Object.keys(versions), ...Object.keys(limits)]);
    for (const version of Object.values(versions)) ProductVersionSchema.parse(version);
    for (const limit of Object.values(limits)) ProductUpdateLimitSchema.parse(limit);
  };

  /** A plan with the reading it was made from: any product may turn out to be required. */
  const prepare = async (request: ProductInstallRequest, signal: AbortSignal) => {
    checkRequest(request);
    const reading = await read([...products.keys(), BUN_PRODUCT_ID], signal);
    return { reading, ...(await preparePlan(context, request, reading, signal)) };
  };

  const newest = async (id: string, signal: AbortSignal) => {
    const entry = products.get(id);
    try {
      const version = entry
        ? await newestVersion({ ...entry, fetch, gh, signal })
        : await newestBunVersion(fetch, signal);
      return { latestVersion: version, latestReason: null };
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof ProductReleaseError)) throw error;
      return { latestVersion: null, latestReason: error.message };
    }
  };

  return {
    async status({ products: ids, checkLatest = true, limits, signal = NEVER }) {
      checkRequest({ products: ids, ...(limits && { limits }) });
      const [reading, ...latest] = await Promise.all([
        read([...new Set(ids)], signal),
        ...ids.map((id) => (checkLatest ? newest(id, signal) : NOT_ASKED)),
      ]);
      return ids.map((id, index) => {
        const product = reading.product(id);
        const asked = latest[index] ?? NOT_ASKED;
        const update = updateState(product, asked.latestVersion, limits?.[id]);
        return { product: id, ...product, ...asked, update };
      });
    },

    async plan({ signal = NEVER, ...request }) {
      return (await prepare(request, signal)).plan;
    },

    async apply({ digest, signal = NEVER, onEvent, ...request }) {
      const { plan, steps, reading } = await prepare(request, signal);
      if (plan.digest !== digest) return { outcome: 'plan-changed', plan, steps: [] };
      const outcomes = await runSteps(
        stepOptions,
        steps,
        reading,
        signal,
        onEvent && isolated(onEvent),
      );
      const done = outcomes.every(({ outcome }) => outcome === 'done');
      return { outcome: done ? 'done' : 'incomplete', plan, steps: outcomes };
    },
  };
}

/** Stands for a caller that gave no signal. */
const NEVER = new AbortController().signal;
const NOT_ASKED = { latestVersion: null, latestReason: null };

/** A screen that fails to show an event does not stop an installation half way. */
function isolated(
  observer: (event: ProductInstallEvent) => void,
): (event: ProductInstallEvent) => void {
  return (event) => {
    try {
      observer(event);
    } catch {
      // The outcome carries every fact an event does.
    }
  };
}

function updateState(
  reading: ProductReading,
  latest: string | null,
  given: ProductUpdateLimit | undefined,
): ProductState['update'] {
  if (reading.presence === 'absent') return null;
  if (reading.version === null || latest === null) return 'unknown';
  const behind = compareCliVersions(reading.version, latest);
  if (behind === undefined) return 'unknown';
  if (behind >= 0) return 'current';
  const limit = lowerLimit(reading.status?.update, given)?.maxVersion;
  return limit !== undefined && (compareCliVersions(reading.version, limit) ?? 0) >= 0
    ? 'held'
    : 'available';
}
