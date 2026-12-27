/** Starts a command that has to outlive it and says its PID; as a service it then goes on. */
import { spawn } from 'node:child_process';
import { startDetachedCommand } from '../../src/entrypoints/service-host/work';
import { startDetachedWith } from '../../src/service-host/work/detached';
import { createFakeWorkHost } from '../support/fake-work-host';

const [outputPath = '', way] = process.argv.slice(2);
const script = 'echo first; sleep 1; echo "$WORD"; echo last >&2';
const command = {
  executable: '/bin/sh',
  args: ['-c', script],
  env: { PATH: '/usr/bin:/bin', WORD: 'second' },
  outputPath,
};
if (way === 'plain') {
  spawn('/bin/sh', ['-c', `(${script}) > ${outputPath} 2>&1`], {
    detached: true,
  }).unref();
} else {
  // A host without a service manager, unless the test has made this one a service.
  const { pid } =
    way === 'service'
      ? await startDetachedCommand(command)
      : await startDetachedWith(createFakeWorkHost().host, command);
  console.log(pid);
}
if (way !== undefined) await Bun.sleep(60_000);
