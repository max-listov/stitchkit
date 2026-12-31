import { describe, expect, test } from 'bun:test';
import {
  type ActivityJournalConfig,
  createActivityJournal,
} from '../src/entrypoints/local-service';
import { handClock, localServiceDatabase } from './support/local-service-database';

function setup(config: Partial<ActivityJournalConfig> = {}) {
  const db = config.db ?? localServiceDatabase();
  const clock = handClock();
  return { db, clock, journal: createActivityJournal({ now: clock.now, ...config, db }) };
}

describe('activity journal', () => {
  test('an entry stands before the call ends and says who called and from where', () => {
    const { journal, clock } = setup();
    const id = journal.begin({
      operation: 'lamps.set',
      kind: 'change',
      target: 'Kitchen',
      client: { id: 'c1', name: 'Panel' },
      origin: { via: 'voice', agent: 'Claude Code', project: 'home' },
      details: { brightness: 40 },
    });
    expect(journal.list().entries).toEqual([
      {
        id,
        at: clock.now(),
        durationMs: null,
        operation: 'lamps.set',
        kind: 'change',
        target: 'Kitchen',
        outcome: 'running',
        code: null,
        client: { id: 'c1', name: 'Panel' },
        origin: { via: 'voice', agent: 'Claude Code', session: null, project: 'home' },
        grantId: null,
        details: { brightness: 40 },
      },
    ]);
    clock.pass(12);
    journal.finish(id, { outcome: 'failed', code: 'LAMP_OFFLINE' });
    expect(journal.list().entries[0]).toMatchObject({
      durationMs: 12,
      outcome: 'failed',
      code: 'LAMP_OFFLINE',
    });
    journal.finish(id, { outcome: 'succeeded' });
    expect(journal.list().entries[0]?.outcome).toBe('failed');
  });

  test('what a previous process left running is unknown', () => {
    const { db, journal } = setup();
    journal.begin({ operation: 'lamps.set', kind: 'change' });
    const ended = journal.begin({ operation: 'lamps.list', kind: 'read' });
    journal.finish(ended, { outcome: 'succeeded' });
    const next = setup({ db }).journal;
    expect(next.recover()).toBe(1);
    expect(next.recover()).toBe(0);
    expect(next.list().entries.map((entry) => [entry.operation, entry.outcome])).toEqual([
      ['lamps.list', 'succeeded'],
      ['lamps.set', 'unknown'],
    ]);
    expect(next.list({ outcomes: ['unknown'] }).entries[0]).toMatchObject({
      code: 'SERVICE_INTERRUPTED',
      durationMs: null,
    });
  });

  test('reads never push out changes', () => {
    const { db } = setup();
    const retention = { changes: 3, reads: 5 };
    const first = setup({ db, retention }).journal;
    for (let index = 0; index < 3; index += 1)
      first.begin({ operation: `change-${index}`, kind: 'change' });
    for (let index = 0; index < 50; index += 1)
      first.begin({ operation: 'read', kind: 'read' });
    // The next process prunes with its first entry.
    const next = setup({ db, retention }).journal;
    next.begin({ operation: 'read', kind: 'read' });
    expect(next.list({ kind: 'change' }).total).toBe(3);
    expect(next.list({ kind: 'read' }).total).toBe(6);
  });

  test('pages join without a gap and count everything the query matches', () => {
    const { journal } = setup();
    for (let index = 0; index < 7; index += 1)
      journal.begin({
        operation: index % 2 === 0 ? 'even' : 'odd',
        kind: 'read',
        client: { id: `c${index % 3}`, name: 'x' },
      });
    const first = journal.list({ limit: 4 });
    const second = journal.list({ limit: 4, before: first.nextBefore ?? 0 });
    expect(first.total).toBe(7);
    expect(second.total).toBe(7);
    expect([...first.entries, ...second.entries].map((entry) => entry.id)).toEqual([
      7, 6, 5, 4, 3, 2, 1,
    ]);
    expect(second.nextBefore).toBeNull();
    expect(journal.list({ operation: 'odd' }).total).toBe(3);
    expect(journal.list({ clientId: 'c0', operation: 'even' }).total).toBe(2);
    expect(() => journal.list({ limit: 501 })).toThrow('at most 500');
  });

  test('a target finds what was done with one thing, also when its name was cut', () => {
    const { journal } = setup();
    const long = 'x'.repeat(300);
    for (const target of ['desk', 'hall', 'desk', long])
      journal.begin({ operation: 'set', kind: 'change', target });
    expect(journal.list({ target: 'desk' }).total).toBe(2);
    expect(journal.list({ target: long }).total).toBe(1);
    expect(journal.list({ target: 'des' }).total).toBe(0);
  });

  test('since reads from a moment on', () => {
    const { journal, clock } = setup();
    journal.begin({ operation: 'before', kind: 'read' });
    clock.pass(10);
    journal.begin({ operation: 'after', kind: 'read' });
    expect(
      journal.list({ since: clock.now() }).entries.map((entry) => entry.operation),
    ).toEqual(['after']);
  });

  test('a caller’s long text is cut and oversized details are refused', () => {
    const { journal } = setup();
    journal.begin({ operation: 'x', kind: 'read', target: '🏠'.repeat(300) });
    expect([...(journal.list().entries[0]?.target ?? '')]).toHaveLength(256);
    expect(() =>
      journal.begin({
        operation: 'x',
        kind: 'read',
        details: { text: 'x'.repeat(9_000) },
      }),
    ).toThrow('at most 8192');
    expect(journal.list().total).toBe(1);
  });

  test('a listener that throws is logged and the entry stays', () => {
    const logged: string[] = [];
    const log = (message: string) => void logged.push(message);
    const { journal } = setup({
      logger: { info: log, warn: log, error: log, debug: log },
    });
    journal.onChange(() => {
      throw new Error('broken screen');
    });
    journal.begin({ operation: 'x', kind: 'read' });
    expect(journal.list().total).toBe(1);
    expect(logged).toEqual(['activity journal change listener failed']);
  });

  test('a listener hears a beginning and an end', () => {
    const { journal } = setup();
    let told = 0;
    const stop = journal.onChange(() => {
      told += 1;
    });
    const id = journal.begin({ operation: 'x', kind: 'read' });
    journal.finish(id, { outcome: 'succeeded' });
    stop();
    journal.begin({ operation: 'x', kind: 'read' });
    expect(told).toBe(2);
  });
});
