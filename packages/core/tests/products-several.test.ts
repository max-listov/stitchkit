/**
 * Several products in one plan: one digest, a shared requirement once, an order that comes from
 * what releases require, and a failure that holds back only what depends on it.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ProductInstallEvent,
  ProductOutcomeSchema,
  ProductPlanSchema,
  type ProductRequirement,
  ProductStateSchema,
} from '../src/entrypoints/products';
import {
  createLocalProductMachine,
  createProductInstaller,
  type ProductApplyOptions,
  type ProductInstaller,
  type ProductInstallRequest,
  type ProductMachine,
} from '../src/entrypoints/products/install';
import {
  installerEnv,
  productDescription,
  ReleaseShelf,
  signingKey,
} from './support/product-release';

const key = signingKey();
const needs = (tool: string, version = '1.0.0'): ProductRequirement => ({
  tool,
  version,
});

let shelf: ReleaseShelf;
let runs: string[];
beforeEach(() => {
  shelf = new ReleaseShelf();
  runs = [];
});
afterEach(() => shelf.remove());

function publish(
  tool: string,
  requires: readonly ProductRequirement[] = [],
  version = '1.0.0',
) {
  shelf.publish({ tool, version, requires, keys: [key] });
}
function machine(env: Record<string, string> = {}): ProductMachine {
  const local = createLocalProductMachine({ env: { ...installerEnv(shelf), ...env } });
  return {
    ...local,
    run: (command) => {
      runs.push(command.script.includes('release.pem') ? 'install' : 'read');
      return local.run(command);
    },
  };
}
function installer(
  options: { tools?: readonly string[]; machine?: ProductMachine } = {},
) {
  return createProductInstaller({
    machine: options.machine ?? machine(),
    products: (options.tools ?? ['base', 'left', 'right', 'other']).map((tool) => ({
      product: productDescription(tool, { a: key.publicKey }),
      source: { kind: 'github-release' as const },
    })),
    fetch: shelf.fetch,
    gh: false,
  });
}
async function install(
  products: ProductInstaller,
  request: ProductInstallRequest,
  options: Pick<ProductApplyOptions, 'onEvent' | 'signal'> = {},
) {
  const { digest } = await products.plan(request);
  const outcome = await products.apply({
    ...request,
    digest: digest ?? 'none',
    ...options,
  });
  return ProductOutcomeSchema.parse(outcome);
}
const stepsOf = (plan: { steps: readonly { product: string }[] }) =>
  plan.steps.map((step) => step.product);
const installed = () =>
  readFileSync(join(shelf.home, 'order'), 'utf8').trim().split('\n');

describe('one plan for a list', () => {
  test('has a shared requirement once, before both, and one digest for all', async () => {
    publish('base');
    publish('left', [needs('base')]);
    publish('right', [needs('base')]);
    const products = installer();
    const request = { products: ['right', 'left'] };
    const plan = ProductPlanSchema.parse(await products.plan(request));
    expect(plan.steps.map((step) => [step.product, step.requires])).toEqual([
      ['base', []],
      ['right', ['base']],
      ['left', ['base']],
    ]);
    // Asked for two, answered for two: the requirement is a step and not an answer.
    expect(plan.products.map((entry) => [entry.product, entry.action])).toEqual([
      ['right', 'install'],
      ['left', 'install'],
    ]);
    const outcome = await install(products, request);
    expect(outcome.outcome).toBe('done');
    expect(installed()).toEqual(['base', 'right', 'left']);
    expect(await products.plan(request)).toMatchObject({ steps: [], digest: null });
  });

  test('takes its order from what is required, however the list is written', async () => {
    publish('base');
    publish('left', [needs('base')]);
    publish('right', [needs('left')]);
    const products = installer();
    for (const list of [
      ['right', 'left', 'base'],
      ['base', 'left', 'right'],
      ['left', 'right', 'base'],
    ])
      expect(stepsOf(await products.plan({ products: list }))).toEqual([
        'base',
        'left',
        'right',
      ]);
  });

  test('updates a requirement first when it was asked for too, without depending on it', async () => {
    publish('base');
    publish('left', [needs('base')]);
    await install(installer(), { products: ['left'] });
    publish('base', [], '2.0.0');
    publish('left', [needs('base')], '1.1.0');
    const plan = await installer().plan({ products: ['left', 'base'] });
    expect(plan.steps.map((step) => [step.product, step.requires])).toEqual([
      ['base', []],
      ['left', []],
    ]);
    expect(stepsOf(await installer().plan({ products: ['left'] }))).toEqual(['left']);
  });

  test('a hard requirement wins over one that is already there', async () => {
    // left has what it needs of base; base cannot go before the new left.
    publish('base');
    publish('left', [needs('base')]);
    await install(installer(), { products: ['left'] });
    publish('left', [needs('base')], '2.0.0');
    publish('base', [needs('left', '2.0.0')], '2.0.0');
    const plan = await installer().plan({ products: ['left', 'base'] });
    expect(plan.steps.map((step) => [step.product, step.requires])).toEqual([
      ['left', []],
      ['base', ['left']],
    ]);
  });

  test('a refusal stands at its product and leaves the others', async () => {
    publish('base');
    publish('left', [needs('base', '9.0.0')]);
    publish('right', [needs('base')]);
    const products = installer();
    const plan = await products.plan({ products: ['left', 'right', 'other'] });
    expect(
      plan.products.map((entry) => [entry.product, entry.refusal?.code ?? null]),
    ).toEqual([
      ['left', 'requirement'],
      ['right', null],
      ['other', 'release-unavailable'],
    ]);
    expect(stepsOf(plan)).toEqual(['base', 'right']);
  });

  test('a refused product leaves no requirement of its own behind', async () => {
    publish('base');
    publish('left', [needs('base'), needs('other')]);
    const plan = await installer().plan({ products: ['left'] });
    expect(plan.products[0]?.refusal?.reason).toContain('left requires other 1.0.0');
    expect(plan.steps).toEqual([]);
  });

  test('a requirement whose release is not to be trusted refuses what needs it', async () => {
    shelf.publish({ tool: 'base', version: '1.0.0', keys: [signingKey()] });
    publish('left', [needs('base')]);
    const plan = await installer().plan({ products: ['left'] });
    expect(plan.products[0]?.refusal?.reason).toContain('matches none of its known keys');
    expect(plan.steps).toEqual([]);
  });

  test('a product named twice is planned and answered once', async () => {
    publish('left');
    const plan = await installer().plan({ products: ['left', 'left'] });
    expect(plan.products).toHaveLength(1);
    expect(stepsOf(plan)).toEqual(['left']);
  });

  test('versions and limits go by id, and a wrong id is not passed over', async () => {
    for (const version of ['1.0.0', '1.1.0', '1.2.0']) {
      publish('left', [], version);
      publish('right', [], version);
    }
    const products = installer();
    const plan = await products.plan({
      products: ['left', 'right'],
      versions: { left: '1.0.0' },
      limits: { right: { maxVersion: '1.1.0', reason: 'the server runs 1.1.0' } },
    });
    expect(plan.steps.map((step) => step.toVersion)).toEqual(['1.0.0', '1.1.0']);
    await expect(
      products.plan({ products: ['left'], versions: { lift: '1.0.0' } }),
    ).rejects.toThrow('lift');
  });
});

describe('a step that is not done', () => {
  const chain = () => {
    publish('base');
    publish('left', [needs('base')]);
    publish('right', [needs('left')]);
    publish('other');
  };
  const all = { products: ['right', 'other'] };

  test('holds back what requires it, and nothing else', async () => {
    chain();
    const products = installer({ machine: machine({ DEMO_REFUSE_TOOL: 'left' }) });
    const events: ProductInstallEvent[] = [];
    const outcome = await install(products, all, {
      onEvent: (event) => events.push(event),
    });
    expect(outcome.outcome).toBe('incomplete');
    expect(outcome.steps.map((step) => [step.product, step.outcome])).toEqual([
      ['base', 'done'],
      ['left', 'refused'],
      ['right', 'skipped'],
      ['other', 'done'],
    ]);
    expect(outcome.steps[2]?.reason).toBe('it requires left, which was not installed');
    const finished = events.filter((event) => event.type === 'step-finished');
    expect(finished).toHaveLength(4);
    expect(events.filter((event) => event.type === 'step-started')).toHaveLength(3);
  });

  test('a cancellation skips the rest', async () => {
    chain();
    const stop = new AbortController();
    const outcome = await install(installer(), all, {
      signal: stop.signal,
      onEvent: (event) => {
        if (event.type === 'step-finished') stop.abort();
      },
    });
    expect(outcome.steps.map((step) => step.outcome)).toEqual([
      'done',
      'skipped',
      'skipped',
      'skipped',
    ]);
    expect(installed()).toEqual(['base']);
  });

  test('a product that changed since the plan is left as it is', async () => {
    chain();
    const products = installer();
    // Somebody else installs "other" while the first steps run.
    const outcome = await install(products, all, {
      onEvent: (event) => {
        if (event.type !== 'step-started' || event.step.product !== 'left') return;
        shelf.install('other', '1.0.0');
      },
    });
    expect(outcome.steps.at(-1)).toEqual({
      product: 'other',
      outcome: 'skipped',
      fromVersion: null,
      toVersion: '1.0.0',
      observedVersion: '1.0.0',
      reason: '1.0.0 is installed now, and the plan was made for nothing',
    });
  });

  test('a limit that appeared since the plan holds the step', async () => {
    publish('base', [], '2.0.0');
    publish('left', [], '1.0.0');
    shelf.install('left', '1.0.0');
    publish('left', [], '2.0.0');
    const outcome = await install(
      installer(),
      { products: ['base', 'left'] },
      {
        onEvent: (event) => {
          if (event.type !== 'step-started' || event.step.product !== 'base') return;
          const update = { maxVersion: '1.0.0', reason: 'the new base needs it' };
          shelf.publish({
            tool: 'left',
            version: '1.0.0',
            keys: [key],
            status: { update },
          });
          shelf.install('left', '1.0.0');
        },
      },
    );
    expect(outcome.steps.map((step) => step.outcome)).toEqual(['done', 'skipped']);
    expect(outcome.steps[1]?.reason).toContain('the new base needs it');
  });
});

describe('the machine is read once', () => {
  test('for a status and for a plan of any length, and once after each step', async () => {
    publish('base');
    publish('left', [needs('base')]);
    publish('right', [needs('base')]);
    const products = installer();
    const states = await products.status({ products: ['left', 'right', 'base', 'bun'] });
    expect(states.map((state) => ProductStateSchema.parse(state).product)).toEqual([
      'left',
      'right',
      'base',
      'bun',
    ]);
    expect(runs).toEqual(['read']);
    runs = [];
    const request = { products: ['left', 'right'] };
    const { digest } = await products.plan(request);
    expect(runs).toEqual(['read']);
    runs = [];
    await products.apply({ ...request, digest: digest ?? '' });
    expect(runs).toEqual([
      'read',
      'install',
      'read',
      'install',
      'read',
      'install',
      'read',
    ]);
  });

  test('one product that is gone does not hide the others', async () => {
    publish('left');
    publish('right');
    shelf.install('left', '1.0.0');
    const products = installer();
    const presence = async () =>
      (await products.status({ products: ['left', 'right'], checkLatest: false })).map(
        (state) => state.presence,
      );
    expect(await presence()).toEqual(['installed', 'absent']);
    rmSync(join(shelf.home, '.local/bin/left'));
    expect(await presence()).toEqual(['absent', 'absent']);
  });
});
