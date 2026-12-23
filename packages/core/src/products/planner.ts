/**
 * Decide what an installation would do, without doing any of it. One read of the machine and the
 * signed releases give a small graph: what every product goes to, and what it cannot do without.
 * The steps are that graph read from its leaves, so a shared requirement stands once and the order
 * comes from what releases require, never from names or from how the request was written.
 */
import { createHash } from 'node:crypto';
import { serializeCanonicalJson } from '../internal/canonical-json';
import type { SafeFetch } from '../internal/safe-fetch';
import { compareCliVersions } from '../internal/version-order';
import { type BunRelease, newestBunVersion, readBunRelease } from './bun-release';
import {
  BUN_PRODUCT_ID,
  type ProductDescription,
  type ProductSource,
} from './description';
import type { ProductMachine } from './machine';
import type { MachineReading } from './machine-reading';
import { oneLine } from './reason';
import type { ProductUpdateLimit } from './release';
import type {
  PlannedProduct,
  ProductPlan,
  ProductPlanStep,
  ProductRefusalCode,
} from './result';
import {
  newestVersion,
  ProductReleaseError,
  readSealedRelease,
  type SealedRelease,
} from './sealed-release';

/** A product an application installs, and where its releases are read from. */
export interface InstallableProduct {
  /** The product's own description, as its package exports it. */
  readonly product: ProductDescription;
  /** The same shape for an open and a closed product: a closed one comes as a folder. */
  readonly source: ProductSource;
}

/** What is asked for; the same request plans and applies. */
export interface ProductInstallRequest {
  /** Ids of the installer's products, or `bun`; one product is a list of one. */
  readonly products: readonly string[];
  /** Exactly these versions, by id. Default: the newest release the limits allow. */
  readonly versions?: Readonly<Record<string, string>>;
  /**
   * How far products may go here, by id, when the application knows better than the machine — a
   * new machine cannot know the version of a server it has not joined. Applies to requirements
   * too; the lower of this and the product's own limit counts.
   */
  readonly limits?: Readonly<Record<string, ProductUpdateLimit>>;
}

export interface PlannerContext {
  readonly machine: ProductMachine;
  readonly products: ReadonlyMap<string, InstallableProduct>;
  readonly fetch: SafeFetch;
}

/** A step with what it installs, already verified. */
export interface PreparedStep {
  readonly step: ProductPlanStep;
  readonly payload:
    | {
        readonly kind: 'product';
        readonly entry: InstallableProduct;
        readonly release: SealedRelease;
      }
    | { readonly kind: 'bun'; readonly release: BunRelease };
}

export interface PreparedPlan {
  readonly plan: ProductPlan;
  readonly steps: readonly PreparedStep[];
}

class PlanRefusal extends Error {
  constructor(
    readonly code: ProductRefusalCode,
    message: string,
  ) {
    super(oneLine(message));
    this.name = 'PlanRefusal';
  }
}

/** Two products need Bun; the plan starts over with the higher version of the two. */
class HigherBunNeeded extends Error {
  constructor(readonly version: string) {
    super(`Bun ${version} is needed`);
    this.name = 'HigherBunNeeded';
  }
}

/** Where one product stands in the plan. */
interface Node {
  readonly id: string;
  readonly installed: string | null;
  readonly limit: ProductUpdateLimit | null;
  /** What it goes to; `null` when that could not be decided. */
  readonly version: string | null;
  readonly refusal: { readonly code: ProductRefusalCode; readonly reason: string } | null;
  readonly payload: PreparedStep['payload'] | null;
  /** Steps it cannot do without. */
  readonly needs: readonly Node[];
  /** What it requires and already has: asked for as well, these go before it where they can. */
  readonly after: readonly string[];
}

/** Versions reaching the planner are exact by schema, so they always compare. */
function order(left: string, right: string): number {
  const result = compareCliVersions(left, right);
  if (result === undefined) throw new Error(`cannot compare ${left} with ${right}`);
  return result;
}

/** The lower of the product's own limit and the application's. */
export function lowerLimit(
  own: ProductUpdateLimit | null | undefined,
  given: ProductUpdateLimit | undefined,
): ProductUpdateLimit | null {
  if (!own || !given) return own ?? given ?? null;
  return order(given.maxVersion, own.maxVersion) < 0 ? given : own;
}

/** Plan one request over one reading of the machine. Refusals are answers; an abort throws. */
export async function preparePlan(
  context: PlannerContext,
  request: ProductInstallRequest,
  reading: MachineReading,
  signal: AbortSignal,
): Promise<PreparedPlan> {
  const requested = [...new Set(request.products)];
  const releases = new Map<string, Promise<SealedRelease>>();
  let bun: string | undefined;
  for (;;) {
    try {
      const graph = new PlanGraph(context, request, reading, signal, releases, bun);
      const nodes: Node[] = [];
      for (const id of requested) nodes.push(await graph.node(id, []));
      return assemble(context, requested, nodes);
    } catch (error) {
      if (!(error instanceof HigherBunNeeded)) throw error;
      bun = error.version;
    }
  }
}

class PlanGraph {
  readonly #nodes = new Map<string, Node>();

  constructor(
    private readonly context: PlannerContext,
    private readonly request: ProductInstallRequest,
    private readonly reading: MachineReading,
    private readonly signal: AbortSignal,
    /** Kept when the graph is built again: a release is read and proven once per plan. */
    private readonly releases: Map<string, Promise<SealedRelease>>,
    private readonly bunAtLeast: string | undefined,
  ) {}

  /** The node of a product, with everything it needs already decided. */
  async node(id: string, trail: readonly string[], atLeast?: string): Promise<Node> {
    const known = this.#nodes.get(id);
    if (known) return known;
    const { presence, version: installed, status, reason } = this.reading.product(id);
    const limit = lowerLimit(status?.update, this.request.limits?.[id]);
    const decided: { version: string | null } = { version: null };
    const node = async (): Promise<Node> => {
      const base = { id, installed, limit, refusal: null };
      const idle = { ...base, payload: null, needs: [], after: [] };
      if (presence === 'unknown')
        throw new PlanRefusal(
          'state-unknown',
          `what ${this.#label(id)} is installed on ${this.context.machine.id} is unknown: ${reason}`,
        );
      const version = await this.#version(id, installed, limit, atLeast);
      decided.version = version;
      if (installed !== null) {
        const direction = order(version, installed);
        if (direction === 0) return { ...idle, version };
        if (direction < 0)
          throw new PlanRefusal(
            'downgrade',
            `${this.#label(id)} ${installed} is installed; ${version} is older`,
          );
      }
      const entry = this.context.products.get(id);
      if (!entry) {
        const { fetch } = this.context;
        const { facts: machine } = this.reading;
        const release = await readBunRelease({
          version,
          machine,
          fetch,
          signal: this.signal,
        });
        return { ...idle, version, payload: { kind: 'bun', release } };
      }
      const release = await this.#release(entry, version);
      const required = await this.#requirements(release, [...trail, id]);
      return {
        ...base,
        version,
        payload: { kind: 'product', entry, release },
        ...required,
      };
    };
    let result: Node;
    try {
      result = await node();
    } catch (error) {
      this.signal.throwIfAborted();
      if (!(error instanceof PlanRefusal || error instanceof ProductReleaseError))
        throw error;
      const refusal = { code: error.code, reason: error.message };
      result = {
        id,
        installed,
        limit,
        ...decided,
        refusal,
        payload: null,
        needs: [],
        after: [],
      };
    }
    this.#nodes.set(id, result);
    return result;
  }

  #label(id: string): string {
    return this.context.products.get(id)?.product.label ?? 'Bun';
  }

  /** What the release needs before it, or a refusal that names what cannot be had. */
  async #requirements(
    release: SealedRelease,
    trail: readonly string[],
  ): Promise<Pick<Node, 'needs' | 'after'>> {
    const needs: Node[] = [];
    const after: string[] = [];
    const { tool, requires } = release.manifest;
    for (const { tool: id, version } of requires) {
      const refuse = (reason: string): PlanRefusal =>
        new PlanRefusal(
          'requirement',
          `${tool} requires ${this.#label(id)} ${version}: ${reason}`,
        );
      if (id !== BUN_PRODUCT_ID && !this.context.products.has(id))
        throw new PlanRefusal(
          'requirement',
          `${tool} requires ${id}, and this application does not install ${id}`,
        );
      const { version: installed } = this.reading.product(id);
      const enough = installed !== null && order(installed, version) >= 0;
      if (enough) {
        after.push(id);
        continue;
      }
      if (trail.includes(id))
        throw refuse(`${[...trail, id].join(' → ')} require each other`);
      // Bun goes to what is required of it. Too much of it is a refusal of this product alone.
      const given = this.request.limits?.[id];
      if (this.#bunFollows(id) && given && order(version, given.maxVersion) > 0)
        throw refuse(
          `${given.maxVersion} is the newest it may have, because ${given.reason}`,
        );
      const node = await this.node(id, trail, version);
      if (node.refusal) throw refuse(node.refusal.reason);
      if (node.version === null || order(node.version, version) < 0) {
        if (this.#bunFollows(id)) throw new HigherBunNeeded(version);
        const why = node.limit ? `, because ${node.limit.reason}` : '';
        throw refuse(`${node.version} is the newest it may have${why}`);
      }
      needs.push(node);
    }
    return { needs, after };
  }

  /** Whether a product is Bun, in the version its dependents name rather than its own newest. */
  #bunFollows(id: string): boolean {
    return (
      id === BUN_PRODUCT_ID &&
      !this.request.products.includes(id) &&
      this.request.versions?.[id] === undefined
    );
  }

  /** The version to go to: the one asked for, or the newest the limit allows. */
  async #version(
    id: string,
    installed: string | null,
    limit: ProductUpdateLimit | null,
    atLeast: string | undefined,
  ): Promise<string> {
    const entry = this.context.products.get(id);
    const held = (version: string): PlanRefusal =>
      new PlanRefusal(
        'held',
        `${this.#label(id)} ${version} is above ${limit?.maxVersion}, the newest it may have now: ${limit?.reason}`,
      );
    // A release names the Bun it was built for; a newer one would be nobody's choice.
    const exact =
      this.request.versions?.[id] ??
      (this.#bunFollows(id) ? (this.bunAtLeast ?? atLeast) : undefined);
    if (exact !== undefined) {
      if (limit && order(exact, limit.maxVersion) > 0) throw held(exact);
      return exact;
    }
    const { fetch } = this.context;
    const newest = entry
      ? await newestVersion({ ...entry, fetch, signal: this.signal })
      : await newestBunVersion(fetch, this.signal);
    if (!limit || order(newest, limit.maxVersion) <= 0) return newest;
    // Already as far as the limit lets it, or further: there is nothing to do, not a downgrade.
    if (installed !== null && order(installed, limit.maxVersion) >= 0) return installed;
    // A folder holds one release, so there is no other version to take from it.
    if (entry?.source.kind === 'folder') throw held(newest);
    return limit.maxVersion;
  }

  #release(entry: InstallableProduct, version: string): Promise<SealedRelease> {
    const { fetch, machine } = this.context;
    if (entry.source.kind === 'folder' && !machine.shareFolder)
      throw new PlanRefusal(
        'release-unavailable',
        `${machine.id} cannot read a folder of this machine`,
      );
    const key = `${entry.product.id} ${version}`;
    const release =
      this.releases.get(key) ??
      readSealedRelease({
        ...entry,
        machine: this.reading.facts,
        fetch,
        signal: this.signal,
        version,
      });
    this.releases.set(key, release);
    return release;
  }
}

/** Read the graph from its leaves: only what a product that will be installed leads to. */
function assemble(
  context: PlannerContext,
  requested: readonly string[],
  nodes: readonly Node[],
): PreparedPlan {
  const steps = new Map<string, PreparedStep>();
  const started = new Set<string>();
  const place = (node: Node): void => {
    if (steps.has(node.id)) return;
    started.add(node.id);
    for (const needed of node.needs) place(needed);
    for (const id of node.after) {
      const before = nodes.find((other) => other.id === id);
      if (before && !started.has(id)) place(before);
    }
    // One of those may have needed this very node and placed it on the way.
    if (steps.has(node.id) || !node.payload || node.version === null) return;
    const product = node.payload.kind === 'product' ? node.payload : null;
    steps.set(node.id, {
      step: {
        product: node.id,
        action: node.installed === null ? 'install' : 'update',
        fromVersion: node.installed,
        toVersion: node.version,
        source: product?.entry.source.kind ?? 'github-release',
        sha256:
          node.payload.kind === 'bun'
            ? node.payload.release.sha256
            : node.payload.release.sumsSha256,
        keyId: product?.release.keyId ?? null,
        requires: node.needs.map(({ id }) => id),
      },
      payload: node.payload,
    });
  };
  for (const node of nodes) place(node);
  const prepared = [...steps.values()];
  return {
    plan: {
      machine: context.machine.id,
      products: nodes.map(plannedProduct),
      steps: prepared.map(({ step }) => step),
      digest: prepared.length === 0 ? null : planDigest(context, requested, prepared),
    },
    steps: prepared,
  };
}

function plannedProduct(node: Node): PlannedProduct {
  const {
    id: product,
    installed: fromVersion,
    version: toVersion,
    refusal,
    limit,
  } = node;
  const change = fromVersion === null ? 'install' : 'update';
  const action = refusal ? 'refused' : node.payload ? change : 'noop';
  return { product, action, fromVersion, toVersion, refusal, limit };
}

/** Covers the machine, what was asked for, the source and the sealed bytes of every step. */
function planDigest(
  context: PlannerContext,
  requested: readonly string[],
  steps: readonly PreparedStep[],
): string {
  return createHash('sha256')
    .update(
      serializeCanonicalJson({
        machine: context.machine.id,
        products: [...requested].sort(),
        steps: steps.map(({ step, payload }) => ({
          ...step,
          folder:
            payload.kind === 'product' && payload.entry.source.kind === 'folder'
              ? payload.entry.source.path
              : null,
        })),
      }),
    )
    .digest('hex');
}
