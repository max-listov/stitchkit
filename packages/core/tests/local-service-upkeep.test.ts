/** What a service does for itself while it runs for weeks: its log, and the sleep of the computer. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  keepAwake,
  keepServiceLogShort,
  onWake,
  type ServiceLogOptions,
} from '../src/entrypoints/local-service';
import {
  caffeinate,
  createKeepAwake,
  inhibitSleep,
} from '../src/local-service/keep-awake';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';
import { until } from './support/until';

reapAfterEachTest();

const closing: (() => unknown)[] = [];
afterEach(() => {
  for (const close of closing.splice(0).reverse()) close();
});
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sk-upkeep-'));
  closing.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Runs the writer as launchd does: its output is appended to a file. */
async function write(output: string, options: ServiceLogOptions, tells = '') {
  const child = Bun.spawn(
    [
      'sh',
      '-c',
      'exec "$0" "$1" "$3" "$4" >> "$2" 2>&1',
      process.execPath,
      join(import.meta.dir, 'fixtures/service-log-writer.ts'),
      output,
      JSON.stringify(options),
      tells,
    ],
    { stdout: 'inherit', stderr: 'inherit' },
  );
  trackProcess(child.pid);
  expect(await child.exited).toBe(0);
}

describe('keepServiceLogShort', () => {
  test('cuts its own log to the newest whole lines, again and again', async () => {
    const path = join(scratch(), 'home.log');
    writeFileSync(path, 'an old line\n'.repeat(500));
    chmodSync(path, 0o644);
    await write(path, { path, maxBytes: 1_000, keepBytes: 200, checkEveryMs: 5 });
    const lines = readFileSync(path, 'utf8').split('\n');
    // No hole where the longer file was, no half line, and nothing lost at the end.
    expect(lines.at(-1)).toBe('');
    expect(lines.at(-2)).toBe('last');
    expect(lines.at(-3)).toBe('line 400');
    expect(lines.slice(0, -2).every((line) => /^line \d+$/.test(line))).toBe(true);
    const numbers = lines.slice(0, -2).map((line) => Number(line.slice(5)));
    expect(
      numbers.every((at, index) => index === 0 || at === (numbers[index - 1] ?? 0) + 1),
    ).toBe(true);
    expect(statSync(path).size).toBeLessThan(2_000);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test('is not woken by the logs beside its own, and has no timer while the service is silent', async () => {
    const directory = scratch();
    const path = join(directory, 'home.log');
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, 'fixtures/service-log-silent.ts'), path],
      { stdout: Bun.file(path) },
    );
    for (let at = 0; at < 20; at += 1) {
      await Bun.sleep(20);
      writeFileSync(join(directory, 'other.log'), `${at}`);
    }
    expect(await child.exited).toBe(0);
    // One look after its own first line, and none after that.
    expect(readFileSync(path, 'utf8')).toBe('started\ntimers: 1\n');
  });

  test('a file that is not its output stays as it is', async () => {
    const directory = scratch();
    const [output, other] = [
      join(directory, 'terminal.txt'),
      join(directory, 'home.log'),
    ];
    writeFileSync(other, 'x'.repeat(5_000));
    chmodSync(other, 0o644);
    await write(output, { path: other, maxBytes: 1_000, keepBytes: 200 });
    expect(statSync(other)).toMatchObject({ size: 5_000 });
    expect(statSync(other).mode & 0o777).toBe(0o644);
    expect(readFileSync(output, 'utf8').split('\n')).toHaveLength(402);
  });

  test('a log that cannot be cut is told once and does not end the service', async () => {
    // No file has such a name, so every look at it fails.
    const options = { path: `/${'x'.repeat(300)}`, checkEveryMs: 5 };
    for (const [tells, first] of [
      ['', /^\/x+ could not be cut: ENAMETOOLONG/],
      ['onError', /^told: .*ENAMETOOLONG/],
    ] as const) {
      const output = join(scratch(), 'home.log');
      await write(output, options, tells);
      const lines = readFileSync(output, 'utf8').trimEnd().split('\n');
      expect(lines[0]).toMatch(first);
      expect(lines.slice(1)).toHaveLength(401);
      expect(lines.at(-1)).toBe('last');
    }
  });

  test('limits that cannot be kept are refused', () => {
    const path = '/tmp/home.log';
    expect(() => keepServiceLogShort({ path, maxBytes: 10, keepBytes: 11 })).toThrow(
      'keepBytes',
    );
    expect(() => keepServiceLogShort({ path, checkEveryMs: 0 })).toThrow('checkEveryMs');
  });
});

describe('keepAwake', () => {
  test('holds from the first caller to the last, over one child', () => {
    const calls: string[] = [];
    let end: () => void = () => undefined;
    const hold = createKeepAwake((onEnd) => {
      calls.push('awake');
      end = onEnd;
      return { stop: () => calls.push('may sleep') };
    });
    const coffee = hold();
    const camera = hold();
    coffee();
    coffee();
    expect(calls).toEqual(['awake']);
    camera();
    camera();
    expect(calls).toEqual(['awake', 'may sleep']);
    // Somebody ended the child: whoever asks next gets another one.
    const first = hold();
    end();
    const second = hold();
    first();
    second();
    expect(calls.slice(2)).toEqual(['awake', 'awake', 'may sleep']);
  });

  test('tells the child to end with this process, and survives one that does not start', async () => {
    const directory = scratch();
    const said = join(directory, 'args');
    const program = join(directory, 'caffeinate');
    writeFileSync(program, `#!/bin/sh\necho "$@" > '${said}'\n`, { mode: 0o755 });
    for (const [executable, args] of [
      [program, `-i -w ${process.pid}\n`],
      [join(directory, 'none'), undefined],
    ] as const) {
      const ended = Promise.withResolvers<void>();
      const child = caffeinate(executable)(ended.resolve);
      await ended.promise;
      child.stop();
      if (args) expect(readFileSync(said, 'utf8')).toBe(args);
    }
  });

  test('asks systemd for as long as this process runs', async () => {
    const directory = scratch();
    const said = join(directory, 'args');
    const program = join(directory, 'inhibit');
    writeFileSync(program, `#!/bin/sh\necho "$@" > '${said}'\n`, { mode: 0o755 });
    const ended = Promise.withResolvers<void>();
    inhibitSleep(program)(ended.resolve);
    await ended.promise;
    expect(readFileSync(said, 'utf8')).toMatch(
      new RegExp(`^--what=idle --who=.+ tail --pid=${process.pid} -f /dev/null\n$`),
    );
  });

  test.skipIf(process.platform !== 'darwin')('is what macOS is asked for', async () => {
    const mine = `/usr/bin/caffeinate -i -w ${process.pid}`;
    const asked = () =>
      Bun.spawnSync(['/bin/ps', '-axo', 'command=']).stdout.toString().split('\n');
    const release = keepAwake();
    await until(() => asked().includes(mine), 'the request');
    release();
    await until(() => !asked().includes(mine), 'its end');
  });
});

describe('onWake', () => {
  test('a check that comes late means the computer slept', async () => {
    let clock = 0;
    let checks = 0;
    let woken = 0;
    const stop = onWake(() => (woken += 1), {
      checkEveryMs: 2,
      gapMs: 5_000,
      now: () => {
        checks += 1;
        clock += 2;
        return clock;
      },
    });
    closing.push(stop);
    await until(() => checks > 3, 'a few checks');
    expect(woken).toBe(0);
    clock += 4_000;
    const before = checks;
    await until(() => checks > before + 1, 'a check after a short pause');
    expect(woken).toBe(0);
    clock += 3_600_000;
    await until(() => woken > 0, 'the wake');
    expect(woken).toBe(1);
    stop();
  });
});
