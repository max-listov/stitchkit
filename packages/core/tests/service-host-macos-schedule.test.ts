/** A service that launchd starts from time to time: it is installed, updated and removed without a process. */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { parsePlist } from '../src/testing/macos/plist';
import { LABEL, namedService, removeServices } from './support/named-service';

afterEach(removeServices);

const HOURLY = { everySeconds: 3600 };
const waits = {
  installed: true,
  running: false,
  pid: null,
  stopped: false,
  unfinished: false,
};

describe('a service with a schedule', () => {
  test('is in launchd without a process, and an hour is what launchd is told', async () => {
    const all = await namedService();
    const service = all.scheduled(HOURLY);
    expect(await service.install()).toMatchObject({ ...waits, action: 'installed' });
    expect(parsePlist(readFileSync(all.plistPath, 'utf8'))).toMatchObject({
      ...{ KeepAlive: false, RunAtLoad: false, StartInterval: 3600 },
    });
    expect(all.started()[0]).toBe(all.inApp('home-launcher'));
    expect(all.names()).toHaveLength(3);
    expect(all.mac.jobs.get(LABEL)).toMatchObject({ pid: null });
    expect(await service.status()).toMatchObject(waits);
    expect(await service.isCurrent()).toBe(true);

    const before = all.mac.calls.length;
    expect(await service.install()).toMatchObject({ ...waits, action: 'unchanged' });
    const changes = all.mac.calls
      .slice(before)
      .filter(([, verb]) => verb === 'bootstrap' || verb === 'bootout');
    expect(changes).toEqual([]);

    expect(await service.uninstall()).toBe(true);
    expect(all.mac.jobs.has(LABEL)).toBe(false);
    expect([all.plistPath, all.programs].filter(existsSync)).toEqual([]);
    expect(await service.status()).toMatchObject({ installed: false, stopped: false });
    expect(await service.isCurrent()).toBe(false);
  });

  test('takes a new build, and another interval', async () => {
    const all = await namedService();
    await all.scheduled(HOURLY).install();
    all.release('two');
    expect(await all.scheduled(HOURLY).install()).toMatchObject({
      ...{ ...waits, action: 'updated' },
    });
    expect(all.names()).toEqual([
      ...['home-guard:two', 'home-service:two', 'home-watcher:two'],
    ]);
    expect((await all.scheduled({ everySeconds: 60 }).install()).action).toBe('updated');
    expect(readFileSync(all.plistPath, 'utf8')).toContain('<integer>60</integer>');
  });

  test('also runs at once when it is told to', async () => {
    const all = await namedService();
    const service = all.scheduled({ ...HOURLY, atLoad: true });
    expect(await service.install()).toMatchObject({ installed: true, running: true });
    const job = all.mac.jobs.get(LABEL);
    if (!job) throw new Error('no job');
    job.pid = null;
    expect((await service.install()).action).toBe('unchanged');
  });

  test('is stopped, stays stopped through an update and comes back', async () => {
    const all = await namedService();
    const service = all.scheduled(HOURLY);
    await service.install();
    expect(await service.stop()).toMatchObject({ installed: true, stopped: true });
    expect(await service.isCurrent()).toBe(false);
    all.release('two');
    expect(await service.install({ keepStopped: true })).toMatchObject({
      ...{ action: 'updated', stopped: true },
    });
    expect(await service.restart()).toMatchObject(waits);
  });

  test('takes the place of one that ran all the time, which comes back when launchd refuses', async () => {
    const all = await namedService();
    await all.service().install();
    const definition = readFileSync(all.plistPath, 'utf8');
    let refusals = 1;
    all.mac.answer = (tool, [verb]) =>
      tool === 'launchctl' && verb === 'bootstrap' && refusals-- > 0
        ? { exitCode: 5, stdout: '', stderr: 'Bootstrap failed' }
        : undefined;
    all.release('two');
    await expect(all.scheduled(HOURLY).install()).rejects.toMatchObject({
      ...{ code: 'NOT_READY', earlierIsBack: true },
    });
    expect(readFileSync(all.plistPath, 'utf8')).toBe(definition);
    expect(all.names()).toContain('home-service:one');
    expect(await all.service().status()).toMatchObject({ running: true });
    expect(await all.scheduled(HOURLY).install()).toMatchObject({
      ...{ ...waits, action: 'updated' },
    });
  });

  test('comes back when one that shall run all the time does not answer', async () => {
    const all = await namedService();
    await all.scheduled(HOURLY).install();
    const definition = readFileSync(all.plistPath, 'utf8');
    all.release('two');
    all.answer.ready = false;
    await expect(all.service().install()).rejects.toMatchObject({
      ...{ code: 'NOT_READY', earlierIsBack: true },
    });
    expect(readFileSync(all.plistPath, 'utf8')).toBe(definition);
    expect(all.names()).toContain('home-service:one');
    expect(await all.scheduled(HOURLY).status()).toMatchObject(waits);
  });

  test('is refused with a question nobody can answer, and with a time that is none', async () => {
    const all = await namedService();
    const refused = expect.objectContaining({ code: 'INVALID_CONFIG' });
    for (const everySeconds of [0, -1, 1.5, Number.NaN])
      expect(() => all.scheduled({ everySeconds })).toThrow(refused);
    const both = { schedule: HOURLY, readyTimeoutMs: 30 };
    expect(() => all.service(both)).toThrow(refused);
  });
});
