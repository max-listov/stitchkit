import { describe, expect, test } from 'bun:test';
import { createApplication } from '../src/application/kernel';
import type { ApplicationRestartResult } from '../src/application/kernel-contract';
import {
  createProcessLifecycleLedger,
  lifecycleLedgerResource,
} from '../src/application/process-lifecycle';
import type { LifecycleState } from '../src/application/process-lifecycle-transitions';
import { defineManagedResource } from '../src/application/resource';
import { serialStateStore } from './application-file-state-store-fixture';
import { deferred } from './session-delivery-fixture';

describe('ManagedResource.afterActivate transitive, restart, and rollback edge cases', () => {
  test('an optional afterActivate failure blocks transitive dependants even through an intermediate resource without afterActivate', async () => {
    const order: string[] = [];
    const application = createApplication({
      id: 'transitive-optional-after-activate',
      resources: [
        defineManagedResource({
          id: 'opt-a',
          required: false,
          start: () => undefined,
          afterActivate() {
            throw new Error('opt-a post-admission failed');
          },
        }),
        defineManagedResource({
          id: 'opt-b',
          required: false,
          dependsOn: ['opt-a'],
          start: () => undefined,
        }),
        defineManagedResource({
          id: 'opt-c',
          required: false,
          dependsOn: ['opt-b'],
          start: () => undefined,
          afterActivate() {
            order.push('opt-c:afterActivate');
          },
        }),
      ],
    });

    const snapshot = await application.start();
    expect(snapshot).toMatchObject({
      lifecycle: 'ready',
      health: 'degraded',
      ready: true,
      admission: { accepting: true },
      resources: [
        { id: 'opt-a', state: 'failed' },
        { id: 'opt-b', state: 'failed' },
        { id: 'opt-c', state: 'failed' },
      ],
    });
    expect(order).toEqual([]);
    await application.shutdown();
  });

  test('application.restart on a required subtree with a trailing optional dependant keeps admission closed until activateEach completes', async () => {
    const store = serialStateStore<LifecycleState>();
    let sequence = 0;
    const ledger = createProcessLifecycleLedger({
      store,
      clock: () => new Date('2026-12-06T09:00:00.000Z'),
      pid: 5101,
      runId: () => `trailing-opt-run-${++sequence}`,
    });

    const enteredSecondOptActivate = deferred<void>();
    const releaseSecondOptActivate = deferred<void>();
    let optGeneration = 0;

    const processLifecycle = lifecycleLedgerResource(ledger, {
      id: 'process-lifecycle',
      version: '1.0.0',
    });
    const trailingOptional = defineManagedResource({
      id: 'trailing-optional',
      required: false,
      dependsOn: [processLifecycle],
      start: () => {
        optGeneration += 1;
      },
      async activate(context) {
        // Simulates a trailing optional schedule or health reporter confirming
        // health while its own async activation is still in flight.
        context.reportHealth('healthy');
        if (optGeneration === 2) {
          enteredSecondOptActivate.resolve();
          await releaseSecondOptActivate.promise;
        }
      },
    });

    const application = createApplication({
      id: 'restart-trailing-optional',
      resources: [processLifecycle, trailingOptional],
    });

    await application.start();
    const restarting = application.restart({ resourceId: 'process-lifecycle' });
    await enteredSecondOptActivate.promise;

    expect(application.getSnapshot().admission.accepting).toBeFalse();
    expect(application.admission.acquire()).toBeNull();
    expect((await ledger.current())?.readyAt).toBeNull();

    releaseSecondOptActivate.resolve();
    const result = await restarting;

    expect(result).toMatchObject({
      outcome: 'restarted',
      affected: ['process-lifecycle', 'trailing-optional'],
    });
    expect(application.getSnapshot().admission.accepting).toBeTrue();
    expect((await ledger.current())?.readyAt).not.toBeNull();
    await application.shutdown();
  });

  test('application.restart is refused during activate and afterActivate without disrupting startup', async () => {
    const store = serialStateStore<LifecycleState>();
    const ledger = createProcessLifecycleLedger({
      store,
      clock: () => new Date('2026-12-06T09:00:00.000Z'),
      pid: 5102,
      runId: 'refuse-restart-during-startup',
    });

    const results: ApplicationRestartResult[] = [];
    let application!: ReturnType<typeof createApplication>;

    const processLifecycle = lifecycleLedgerResource(ledger, {
      id: 'process-lifecycle',
      version: '1.0.0',
    });
    const probe = defineManagedResource({
      id: 'probe',
      dependsOn: [processLifecycle],
      start: () => undefined,
      async activate() {
        results.push(await application.restart({ resourceId: 'probe' }));
      },
      async afterActivate() {
        results.push(await application.restart({ resourceId: 'probe' }));
      },
    });

    application = createApplication({
      id: 'refuse-restart-mid-start',
      resources: [processLifecycle, probe],
    });

    const snapshot = await application.start();
    expect(snapshot).toMatchObject({
      lifecycle: 'ready',
      health: 'healthy',
      admission: { accepting: true },
    });
    expect((await ledger.current())?.readyAt).not.toBeNull();
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result).toMatchObject({
        resourceId: 'probe',
        outcome: 'refused',
        reason: 'the application startup has not completed',
      });
    }
    await application.shutdown();
  });

  test('rollback after an afterActivate failure waits for in-flight leases and prevents health reports from reopening admission', async () => {
    const events: string[] = [];
    let closedAccepting: boolean | undefined;
    let application!: ReturnType<typeof createApplication>;

    const first = defineManagedResource({
      id: 'first',
      start: () => undefined,
      close(context) {
        context.reportHealth('healthy');
        closedAccepting = application.getSnapshot().admission.accepting;
        events.push('first:close');
      },
    });
    const failing = defineManagedResource({
      id: 'failing',
      dependsOn: [first],
      start: () => undefined,
      async afterActivate() {
        const lease = application.admission.acquire();
        expect(lease).not.toBeNull();
        // Release the admitted lease asynchronously shortly after rollback begins.
        setTimeout(() => {
          events.push('lease:release');
          lease?.release();
        }, 25);
        throw new Error('post-admission exploded');
      },
    });

    application = createApplication({
      id: 'rollback-drains-in-flight-after-activate',
      shutdown: { gracePeriodMs: 500, forceTimeoutMs: 100 },
      resources: [first, failing],
    });

    await expect(application.start()).rejects.toThrow('post-admission exploded');
    expect(events).toEqual(['lease:release', 'first:close']);
    expect(closedAccepting).toBeFalse();
    expect(application.getSnapshot()).toMatchObject({
      lifecycle: 'failed',
      admission: { accepting: false, pending: 0 },
    });
  });
});
