/** The files both systems share and a generated client, built for an iPhone and run in its simulator. */
import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildPhoneCheck,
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
  400_000,
);
