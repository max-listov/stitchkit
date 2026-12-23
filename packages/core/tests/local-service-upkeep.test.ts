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
  keepServiceLogShort,
  onWake,
  type ServiceLogOptions,
} from '../src/entrypoints/local-service';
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
async function write(output: string, options: ServiceLogOptions) {
  const child = Bun.spawn(
    [
      'sh',
      '-c',
      'exec "$0" "$1" "$3" >> "$2" 2>&1',
      process.execPath,
      join(import.meta.dir, 'fixtures/service-log-writer.ts'),
      output,
      JSON.stringify(options),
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

  test('limits that cannot be kept are refused', () => {
    const path = '/tmp/home.log';
    expect(() => keepServiceLogShort({ path, maxBytes: 10, keepBytes: 11 })).toThrow(
      'keepBytes',
    );
    expect(() => keepServiceLogShort({ path, checkEveryMs: 0 })).toThrow('checkEveryMs');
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
