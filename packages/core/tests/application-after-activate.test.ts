import { describe, expect, test } from 'bun:test';
import {
  BoundedAdmissionRefusalError,
  createBoundedAdmission,
} from '../src/application/admission';
import { createApplication } from '../src/application/kernel';
import type { ApplicationResourceFailure } from '../src/application/kernel-contract';
import {
  createProcessLifecycleLedger,
  lifecycleLedgerResource,
} from '../src/application/process-lifecycle';
import type { LifecycleState } from '../src/application/process-lifecycle-transitions';
import { defineManagedResource } from '../src/application/resource';
import type { StateStore } from '../src/application/state-store';
import { runManagedResourceConformance } from '../src/entrypoints/testing';
import { serialStateStore } from './application-file-state-store-fixture';
import { deferred } from './session-delivery-fixture';

describe('ManagedResource.afterActivate and lifecycleLedgerResource readiness ordering', () => {
  test('lifecycleLedgerResource records readyAt only after downstream async activate completes and application admission is accepting', async () => {
    const baseStore = serialStateStore<LifecycleState>();
    let now = Date.parse('2026-12-06T09:00:00.000Z');
    const clock = () => new Date(now);
    const enteredDownstreamActivate = deferred<void>();
    const releaseDownstreamActivate = deferred<void>();
    let downstreamActivated = false;

    const observedAtWrite: {
      accepting: boolean;
      acquired: boolean;
      boundedOk: boolean;
      downstreamActivated: boolean;
    }[] = [];

    let application!: ReturnType<typeof createApplication>;
    let boundedAdmission!: ReturnType<typeof createBoundedAdmission>;

    const store: StateStore<LifecycleState> = {
      read: () => baseStore.read(),
      async update(transition) {
        const result = await baseStore.update(transition);
        const state = await baseStore.read();
        const current = state?.runs[0];
        if (current && current.readyAt !== null && observedAtWrite.length === 0) {
          const lease = application.admission.acquire();
          const acquired = lease !== null;
          lease?.release();
          const bounded = boundedAdmission.acquire();
          const boundedOk = bounded.outcome === 'leased';
          if (bounded.outcome === 'leased') bounded.lease.release();
          observedAtWrite.push({
            accepting: application.getSnapshot().admission.accepting,
            acquired,
            boundedOk,
            downstreamActivated,
          });
        }
        return result;
      },
    };

    const ledger = createProcessLifecycleLedger({
      store,
      clock,
      pid: 4242,
      runId: 'run-1',
    });

    const readyFacts: string[] = [];
    ledger.subscribe((fact) => {
      if (fact.type === 'ready') readyFacts.push(fact.readyAt);
    });

    const chronology = defineManagedResource({
      id: 'chronology',
      start: () => undefined,
    });
    // Preserves spread composition with caller-supplied dependencies.
    const processLifecycle = {
      ...lifecycleLedgerResource(ledger, { id: 'process-lifecycle', version: '1.0.0' }),
      dependsOn: [chronology],
    };
    const projection = defineManagedResource({
      id: 'projection',
      dependsOn: [chronology, processLifecycle],
      start: () => ({ value: { ok: true } }),
    });
    const downstream = defineManagedResource({
      id: 'downstream',
      dependsOn: [projection],
      start: () => undefined,
      async activate() {
        enteredDownstreamActivate.resolve();
        await releaseDownstreamActivate.promise;
        downstreamActivated = true;
      },
    });

    application = createApplication({
      id: 'ready-after-accepting',
      resources: [chronology, processLifecycle, projection, downstream],
    });
    boundedAdmission = createBoundedAdmission({
      policy: { global: { maxConcurrent: 4 } },
      upstream: application.admission,
    });

    const starting = application.start();
    await enteredDownstreamActivate.promise;

    // While downstream activate() is still in flight, readyAt must NOT exist
    // and admission must remain closed.
    expect((await ledger.current())?.readyAt).toBeNull();
    expect(application.getSnapshot().admission.accepting).toBeFalse();
    expect(application.admission.acquire()).toBeNull();
    let refusal: unknown;
    try {
      await boundedAdmission.run(undefined, async () => 'blocked');
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(BoundedAdmissionRefusalError);
    if (refusal instanceof BoundedAdmissionRefusalError) {
      expect(refusal.reason).toBe('upstream');
    }

    now += 1_000;
    releaseDownstreamActivate.resolve();
    const snapshot = await starting;

    expect(snapshot.admission.accepting).toBeTrue();
    expect((await ledger.current())?.readyAt).not.toBeNull();
    expect(observedAtWrite).toEqual([
      {
        accepting: true,
        acquired: true,
        boundedOk: true,
        downstreamActivated: true,
      },
    ]);
    await Promise.resolve();
    expect(readyFacts).toHaveLength(1);
    expect(await boundedAdmission.run(undefined, async () => 'accepted')).toBe(
      'accepted',
    );

    await application.shutdown();
    expect((await ledger.current())?.termination).toBe('clean');
  });

  test('a downstream activate failure leaves readyAt null and records startup-failed instead of clean', async () => {
    const store = serialStateStore<LifecycleState>();
    const ledger = createProcessLifecycleLedger({
      store,
      clock: () => new Date('2026-12-06T09:00:00.000Z'),
      pid: 4243,
      runId: 'failed-activate-run',
    });
    const facts: string[] = [];
    ledger.subscribe((fact) => {
      facts.push(fact.type);
    });

    const processLifecycle = lifecycleLedgerResource(ledger, {
      id: 'process-lifecycle',
      version: '1.0.0',
    });
    const broken = defineManagedResource({
      id: 'broken',
      dependsOn: [processLifecycle],
      start: () => undefined,
      activate() {
        throw new Error('downstream activate exploded');
      },
    });

    const application = createApplication({
      id: 'failed-activate-ledger',
      resources: [processLifecycle, broken],
    });

    await expect(application.start()).rejects.toThrow('downstream activate exploded');
    await Promise.resolve();
    expect(facts).toEqual(['started', 'stopped']);
    expect(await ledger.current()).toMatchObject({
      runId: 'failed-activate-run',
      readyAt: null,
      termination: 'startup-failed',
    });
    expect(application.getSnapshot()).toMatchObject({
      lifecycle: 'failed',
      admission: { accepting: false },
    });
  });

  test('a required afterActivate failure closes admission before rollback, reports the cause, and rolls back', async () => {
    const baseStore = serialStateStore<LifecycleState>();
    let failSecondUpdate = 0;
    const store: StateStore<LifecycleState> = {
      read: () => baseStore.read(),
      update(transition) {
        failSecondUpdate += 1;
        if (failSecondUpdate === 2) {
          return Promise.reject(new Error('ledger disk full'));
        }
        return baseStore.update(transition);
      },
    };
    const ledger = createProcessLifecycleLedger({
      store,
      clock: () => new Date('2026-12-06T09:00:00.000Z'),
      pid: 4244,
      runId: 'after-activate-fail',
    });

    const failures: ApplicationResourceFailure[] = [];
    const closeOrder: string[] = [];
    const acceptingDuringRollback: boolean[] = [];
    let application!: ReturnType<typeof createApplication>;

    const processLifecycle = lifecycleLedgerResource(ledger, {
      id: 'process-lifecycle',
      version: '1.0.0',
    });
    const downstream = defineManagedResource({
      id: 'downstream',
      dependsOn: [processLifecycle],
      start: () => undefined,
      close() {
        acceptingDuringRollback.push(application.getSnapshot().admission.accepting);
        closeOrder.push('downstream:close');
      },
    });

    application = createApplication({
      id: 'after-activate-rollback',
      onResourceFailure: (failure) => void failures.push(failure),
      resources: [processLifecycle, downstream],
    });

    await expect(application.start()).rejects.toThrow('ledger disk full');
    expect(closeOrder).toEqual(['downstream:close']);
    expect(acceptingDuringRollback).toEqual([false]);
    expect(application.getSnapshot()).toMatchObject({
      lifecycle: 'failed',
      admission: { accepting: false },
    });
    expect(application.admission.acquire()).toBeNull();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      resourceId: 'process-lifecycle',
      phase: 'start',
    });
    expect((await ledger.current())?.termination).toBe('startup-failed');
  });

  test('a required resource losing health during afterActivate stops later afterActivate hooks and rolls back', async () => {
    const store = serialStateStore<LifecycleState>();
    const ledger = createProcessLifecycleLedger({
      store,
      clock: () => new Date('2026-12-06T09:00:00.000Z'),
      pid: 4245,
      runId: 'late-unhealthy-during-after-activate',
    });
    const enteredFirstAfterActivate = deferred<void>();
    const releaseFirstAfterActivate = deferred<void>();
    const completion = deferred<void>();

    const worker = defineManagedResource({
      id: 'worker',
      start: () => ({ ready: Promise.resolve(), completion: completion.promise }),
    });
    const gate = defineManagedResource({
      id: 'gate',
      start: () => undefined,
      async afterActivate() {
        enteredFirstAfterActivate.resolve();
        await releaseFirstAfterActivate.promise;
      },
    });
    const processLifecycle = lifecycleLedgerResource(ledger, {
      id: 'process-lifecycle',
      version: '1.0.0',
    });

    const application = createApplication({
      id: 'unhealthy-during-after-activate',
      resources: [worker, gate, processLifecycle],
    });

    const starting = application.start();
    await enteredFirstAfterActivate.promise;

    completion.reject(new Error('worker died mid-afterActivate'));
    await Promise.resolve();
    await Promise.resolve();
    releaseFirstAfterActivate.resolve();

    await expect(starting).rejects.toThrow('not ready after startup');
    expect(await ledger.current()).toMatchObject({
      readyAt: null,
      termination: 'startup-failed',
    });
    expect(application.getSnapshot()).toMatchObject({
      lifecycle: 'failed',
      admission: { accepting: false },
    });
  });

  test('shutdown during afterActivate prevents later afterActivate hooks and resolves clean shutdown', async () => {
    const enteredFirst = deferred<void>();
    const releaseFirst = deferred<void>();
    const order: string[] = [];

    const application = createApplication({
      id: 'shutdown-during-after-activate',
      resources: [
        defineManagedResource({
          id: 'first',
          start: () => undefined,
          async afterActivate() {
            enteredFirst.resolve();
            await releaseFirst.promise;
          },
          close: () => void order.push('first:close'),
        }),
        defineManagedResource({
          id: 'second',
          start: () => undefined,
          afterActivate: () => void order.push('second:afterActivate'),
          close: () => void order.push('second:close'),
        }),
      ],
    });

    const starting = application.start();
    await enteredFirst.promise;
    const shuttingDown = application.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 50 });
    releaseFirst.resolve();

    await expect(starting).rejects.toThrow('interrupted by shutdown');
    await expect(shuttingDown).resolves.toMatchObject({ outcome: 'clean' });
    expect(order).toEqual(['second:close', 'first:close']);
  });

  test('an optional afterActivate failure degrades health without closing admission and skips dependent optional afterActivate', async () => {
    const order: string[] = [];
    const application = createApplication({
      id: 'optional-after-activate',
      resources: [
        defineManagedResource({
          id: 'optional-root',
          required: false,
          start: () => undefined,
          afterActivate() {
            throw new Error('optional post-admission failed');
          },
        }),
        defineManagedResource({
          id: 'optional-child',
          required: false,
          dependsOn: ['optional-root'],
          start: () => undefined,
          afterActivate() {
            order.push('optional-child:afterActivate');
          },
        }),
        defineManagedResource({
          id: 'required-sibling',
          start: () => undefined,
          afterActivate() {
            order.push('required-sibling:afterActivate');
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
    });
    expect(order).toEqual(['required-sibling:afterActivate']);
    const lease = application.admission.acquire();
    expect(lease).not.toBeNull();
    lease?.release();
    await application.shutdown();
  });

  test('application.restart on a required subtree keeps admission closed during activate and runs afterActivate after admission reopens', async () => {
    const baseStore = serialStateStore<LifecycleState>();
    let sequence = 0;
    let now = Date.parse('2026-12-06T09:00:00.000Z');
    const enteredSecondActivate = deferred<void>();
    const releaseSecondActivate = deferred<void>();
    let downstreamGeneration = 0;
    let downstreamActivatedGen2 = false;
    const readyObservations: {
      runId: string;
      accepting: boolean;
      acquired: boolean;
      downstreamActivatedGen2: boolean;
    }[] = [];

    let application!: ReturnType<typeof createApplication>;
    const store: StateStore<LifecycleState> = {
      read: () => baseStore.read(),
      async update(transition) {
        const result = await baseStore.update(transition);
        const state = await baseStore.read();
        const current = state?.runs[0];
        if (
          current &&
          current.readyAt !== null &&
          !readyObservations.some((item) => item.runId === current.runId)
        ) {
          const lease = application.admission.acquire();
          const acquired = lease !== null;
          lease?.release();
          readyObservations.push({
            runId: current.runId,
            accepting: application.getSnapshot().admission.accepting,
            acquired,
            downstreamActivatedGen2,
          });
        }
        return result;
      },
    };

    const ledger = createProcessLifecycleLedger({
      store,
      clock: () => new Date(now),
      pid: 4246,
      runId: () => `restart-run-${++sequence}`,
    });

    const processLifecycle = lifecycleLedgerResource(ledger, {
      id: 'process-lifecycle',
      version: '1.0.0',
    });
    const downstream = defineManagedResource({
      id: 'downstream',
      dependsOn: [processLifecycle],
      start: () => {
        downstreamGeneration += 1;
      },
      async activate(context) {
        // Mirrors createManagedSchedule.activate calling reportHealth('healthy')
        // while activation is still running.
        context.reportHealth('healthy');
        if (downstreamGeneration === 2) {
          enteredSecondActivate.resolve();
          await releaseSecondActivate.promise;
          downstreamActivatedGen2 = true;
        }
      },
    });

    application = createApplication({
      id: 'restart-after-activate',
      resources: [processLifecycle, downstream],
    });

    await application.start();
    now += 1_000;

    const restarting = application.restart({ resourceId: 'process-lifecycle' });
    await enteredSecondActivate.promise;

    expect(application.getSnapshot().admission.accepting).toBeFalse();
    expect(application.admission.acquire()).toBeNull();
    expect((await ledger.current())?.readyAt).toBeNull();

    now += 1_000;
    releaseSecondActivate.resolve();
    const restartResult = await restarting;

    expect(restartResult).toMatchObject({
      outcome: 'restarted',
      affected: ['process-lifecycle', 'downstream'],
    });
    expect(application.getSnapshot().admission.accepting).toBeTrue();
    expect(readyObservations).toEqual([
      {
        runId: 'restart-run-1',
        accepting: true,
        acquired: true,
        downstreamActivatedGen2: false,
      },
      {
        runId: 'restart-run-2',
        accepting: true,
        acquired: true,
        downstreamActivatedGen2: true,
      },
    ]);
    await application.shutdown();
  });

  test('runManagedResourceConformance preserves afterActivate on observed resources', async () => {
    let afterActivateCalls = 0;
    await runManagedResourceConformance({
      scenarios: ['clean-shutdown'],
      watchdogTimeoutMs: 500,
      createFixture: (input) => ({
        resource: {
          id: 'after-activate-conformance',
          async start() {
            await input.controls.startup;
            return {
              ready: input.controls.readiness,
              completion: input.controls.completion,
            };
          },
          activate: () => input.controls.activation,
          afterActivate(context) {
            const lease = context.admission.acquire();
            expect(lease).not.toBeNull();
            lease?.release();
            afterActivateCalls += 1;
          },
          stopAdmission: () => undefined,
          drain: () => undefined,
          close: () => input.controls.close,
          force: () => input.controls.force,
        },
        dispose: () => undefined,
      }),
    });
    expect(afterActivateCalls).toBe(1);
  });
});
