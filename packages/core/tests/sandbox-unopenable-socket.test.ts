import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

const fixture = fileURLToPath(
  new URL('./fixtures/sandbox-unopenable-socket.ts', import.meta.url),
);

/** Runs the fixture in its own process: it replaces `node:fs` for the run. */
async function unopenableSocketRun(): Promise<Record<string, string>> {
  const root = await mkdtemp(join(tmpdir(), 'sk-sb-socket-'));
  try {
    const child = Bun.spawn([process.execPath, fixture, root], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    trackProcess(child.pid);
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exit !== 0) throw new Error(`fixture exited ${exit}: ${stderr}`);
    return JSON.parse(stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('a socket realpath cannot open resolves under its real parent, through a symlinked parent or a symlink to it', async () => {
  const run = await unopenableSocketRun();
  const real = join(run.realRoot ?? '', 'real', 'ok.sock');
  expect(run.socket).toBe(real);
  expect(run.throughSymlinkedParent).toBe(real);
  expect(run.symlinkToSocket).toBe(real);
  // Below a non-directory stays a refusal: only the unopenable entry itself is resolved by name.
  expect(run.belowSocket).toBe('refused: SANDBOX_UNAVAILABLE');
});
