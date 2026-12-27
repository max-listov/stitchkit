/** `isProcessRunning` tells a finished process from a running one, where a signal cannot. */
import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isProcessRunning } from '../src/entrypoints/process';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

test('a running process runs, an exited one that nobody collected does not, and neither does a gone one', async () => {
  // The shell starts a child, becomes `sleep` and so never collects it.
  const parent = spawn('/bin/sh', ['-c', 'sh -c "exit 0" & echo $!; exec sleep 30'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const pid = parent.pid ?? 0;
  trackProcess(pid);
  const [said] = await once(parent.stdout, 'data');
  const child = Number(String(said));
  expect(isProcessRunning(pid)).toBe(true);
  const deadline = Date.now() + 10_000;
  while (isProcessRunning(child) && Date.now() < deadline) await Bun.sleep(10);
  expect(isProcessRunning(child)).toBe(false);
  expect(process.kill(child, 0)).toBe(true);

  const gone = once(parent, 'exit');
  parent.kill('SIGKILL');
  await gone;
  expect(isProcessRunning(pid)).toBe(false);
});

test('the first process of the machine runs, and what is no process number does not', () => {
  expect(isProcessRunning(1)).toBe(true);
  for (const number of [0, -1, 1.5, Number.NaN])
    expect(isProcessRunning(number)).toBe(false);
});
