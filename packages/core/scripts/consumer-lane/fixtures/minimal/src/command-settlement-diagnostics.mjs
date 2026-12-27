import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { runNativeCommand } from 'stitchkit/process';

/** One more than a diagnostic names, with the leader more still. */
const HELPERS = 20;
const NAMED = 16;

/**
 * A command whose processes outlive SIGKILL is refused, and the refusal names what is left.
 *
 * Every process here is real and is listed by the system. Only the last signal is held back, which
 * is what the package sees when the kernel does not let a process go.
 */
export async function verifySettlementDiagnostics() {
  let group;
  let held = false;
  const realKill = process.kill;
  const controller = new AbortController();
  process.kill = (target, signal) => {
    if (target !== -group || signal !== 'SIGKILL') return realKill(target, signal);
    held = true;
    return true;
  };
  try {
    const pending = runNativeCommand({
      executable: '/bin/sh',
      args: [
        '-c',
        `i=0; while [ $i -lt ${HELPERS} ]; do /bin/sleep 30 & i=$((i+1)); done; echo ready; wait`,
      ],
      timeoutMs: 10_000,
      cleanupTimeoutMs: 1000,
      signal: controller.signal,
      // No SIGTERM first: a cooperative exit would leave nothing to name.
      stop: { target: 'group', graceMs: 0, killOn: controller.signal },
      onLeaderStarted({ pid }) {
        group = pid;
      },
      onOutput() {
        controller.abort(new Error('diagnostic control cancelled'));
      },
    });
    await assert.rejects(pending, (error) => {
      assert.equal(held, true, 'the package sent SIGKILL to the group');
      assert.equal(error.code, 'COMMAND_CLEANUP');
      const rendered = inspect(error);
      assert.match(rendered, /"failure":"deadline"/);
      assert.ok(rendered.includes(`"groupId":${group}`));
      assert.match(rendered, /"elapsedMs":/);
      const [, states] = /"lastStates":(\[[^\]]*\])/.exec(rendered) ?? [];
      assert.equal(JSON.parse(states ?? '[]').length, NAMED);
      return true;
    });
    console.log('packed bounded settlement diagnostics: ok');
  } finally {
    process.kill = realKill;
    if (group !== undefined) realKill(-group, 'SIGKILL');
  }
}
