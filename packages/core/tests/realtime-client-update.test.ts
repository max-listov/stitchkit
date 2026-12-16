import { describe, expect, test } from 'bun:test';
import {
  type ClientUpdateOptions,
  createClientUpdate,
  type UpdateState,
} from '../examples/realtime/client-update';
import { memoryStore } from '../examples/realtime/room-stage';

/** `answers` is what each probe sees; the last one repeats. An `Error` is a 502 or a lost request. */
function page(
  answers: readonly (string | undefined | Error)[],
  options: Partial<ClientUpdateOptions> = {},
) {
  const log: string[] = [];
  const states: UpdateState[] = [];
  let probes = 0;
  const update = createClientUpdate({
    loadedBuild: 'a',
    memory: memoryStore(),
    confirmations: 2,
    maxProbes: 6,
    intervalMs: 1,
    probe: async () => {
      const answer = answers[Math.min(probes, answers.length - 1)];
      probes += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    save: async (target) => {
      log.push(`save ${target}`);
    },
    navigate: (target) => log.push(`navigate ${target}`),
    onState: (state) => states.push(state),
    ...options,
  });
  return { update, log, states, probes: () => probes };
}

describe('moving a page to a new build', () => {
  test.each([
    ['the same build after an API restart', ['a']],
    ['a server without a version', [undefined]],
    ['one new answer during a rollout', ['b', 'a', 'a']],
    ['a server error', [new Error('502')]],
    ['two versions taking turns', ['b', 'a', 'b', 'a', 'b', 'a']],
    ['a new build that stops answering', ['b', new Error('502'), 'b', new Error('502')]],
  ] as const)('%s moves nobody', async (_name, answers) => {
    const { update, log, probes } = page(answers);
    expect((await update.check()).phase).toBe('idle');
    expect(log).toEqual([]);
    expect(probes()).toBeLessThanOrEqual(6);
  });

  test('a confirmed build saves once and navigates once, however many signals arrive', async () => {
    const { update, log } = page(['a', 'b']);
    await Promise.all([update.check(), update.check()]);
    await update.check();
    await update.retry();
    expect(log).toEqual(['save b', 'navigate b']);
  });

  test('old code loaded again stops with a reason, and a person may try again', async () => {
    const memory = memoryStore();
    await page(['b'], { memory }).update.check();
    const reloaded = page(['b'], { memory });
    const blocked: UpdateState = { phase: 'blocked', target: 'b', reason: 'stale-asset' };
    expect(await reloaded.update.check()).toEqual(blocked);
    expect(await reloaded.update.check()).toEqual(blocked);
    expect(reloaded.log).toEqual([]);
    await reloaded.update.retry();
    expect(reloaded.log).toEqual(['save b', 'navigate b']);
    // Landing on the build clears the trace, so a later return to it is not mistaken for a circle.
    page(['b'], { memory, loadedBuild: 'b' });
    expect(memory.read()).toBeNull();
  });

  test('a failed save keeps the page, shows the reason and can be repeated', async () => {
    let broken = true;
    const { update, log } = page(['b'], {
      save: async () => {
        if (broken) throw new Error('quota');
      },
    });
    expect(await update.check()).toEqual({
      phase: 'blocked',
      target: 'b',
      reason: 'save-failed',
    });
    expect(log).toEqual([]);
    broken = false;
    await update.retry();
    expect(log).toEqual(['navigate b']);
  });

  test('without a memory that survives navigation it does not navigate by itself', async () => {
    const refuse = (): never => {
      throw new Error('storage is disabled');
    };
    const { update, log } = page(['b'], {
      memory: { read: refuse, write: refuse, clear: refuse },
    });
    expect(await update.check()).toEqual({
      phase: 'blocked',
      target: 'b',
      reason: 'no-memory',
    });
    await update.retry();
    expect(log).toEqual(['save b', 'save b', 'navigate b']);
  });

  test('cancelling ends the wait, and nothing follows it', async () => {
    const { update, log, probes } = page(['b'], { intervalMs: 60_000 });
    const checking = update.check();
    await Bun.sleep(1);
    update.cancel();
    expect((await checking).phase).toBe('idle');
    expect((await update.check()).phase).toBe('idle');
    expect([log, probes()]).toEqual([[], 1]);
  });

  test('cancelling while the place is being saved does not navigate afterwards', async () => {
    const saving = Promise.withResolvers<void>();
    const { update, log } = page(['b'], { save: () => saving.promise });
    const checking = update.check();
    await Bun.sleep(10);
    update.cancel();
    saving.resolve();
    expect((await checking).phase).toBe('idle');
    expect(log).toEqual([]);
  });
});
