import { z } from 'zod';
import { runNativeCommand } from '../../src/entrypoints/process';

// Runs one guarded command until somebody kills this process.
await runNativeCommand({
  executable: '/bin/bash',
  args: z.array(z.string()).parse(JSON.parse(process.argv[2] ?? '')),
  env: { PATH: '/usr/bin:/bin' },
  timeoutMs: 60_000,
  ownerLoss: 'terminate',
});
