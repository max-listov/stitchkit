/** The files both systems share and a generated client, built for an iPhone and run in its simulator. */
import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildPhoneCheck,
  followPhone,
  runPhoneCheck,
  simulatorKit,
  startRelay,
} from '../Checks/phone';

const kit = simulatorKit();

test.skipIf(kit === undefined)(
  'an app for the iPhone has the shared look and reaches a service every way',
  async () => {
    // A socket path has room for about a hundred bytes, so the directory name is short.
    const directory = await mkdtemp('/tmp/phone-');
    const relay = await startRelay(directory);
    try {
      const app = await buildPhoneCheck(directory, kit ?? '');
      const picture = process.env.STITCHKIT_PHONE_PICTURE;
      const said = await runPhoneCheck(app, relay.url, join(directory, 's'), picture);
      expect(said).toEqual([
        'the look',
        'following',
        'URLSession',
        'a Unix socket',
        'calls of a named service',
        'passed',
      ]);
    } finally {
      await relay.stop();
      await rm(directory, { recursive: true, force: true });
    }
  },
  600_000,
);

test('an app that stops says why', async () => {
  const limits = { startMs: 300, workMs: 300 };
  let passed = 0;
  const follow = (script: string) =>
    followPhone(['/bin/sh', '-c', script], limits, async () => {
      passed += 1;
    });
  await expect(follow('exec sleep 20')).rejects.toThrow('it said nothing for 0.3 s');
  await expect(follow('echo "phone: the look"; exec sleep 20')).rejects.toThrow(
    'it did not finish for 0.3 s',
  );
  await expect(follow('echo "no such app" >&2; exit 3')).rejects.toThrow(
    /it ended with 3\n[\s\S]*no such app/,
  );
  expect(passed).toBe(0);
  const script = 'echo "phone: the look"; echo "phone: passed"; exec sleep 20';
  expect(await follow(script)).toEqual(['the look', 'passed']);
  expect(passed).toBe(1);
});
