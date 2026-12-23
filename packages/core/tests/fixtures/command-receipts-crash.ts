/** Dies in the middle of a command: before it was sent, or after, by the second argument. */
import { z } from 'zod';
import { createCommandReceipts } from '../../src/entrypoints/local-service';
import { localServiceDatabase } from '../support/local-service-database';

const [path = '', moment] = process.argv.slice(2);
const receipts = createCommandReceipts({ db: localServiceDatabase(path) });
await receipts.run(
  {
    clientId: 'panel',
    requestId: 'pump-1',
    operation: 'pump.toggle',
    input: { on: true },
    result: z.object({ on: z.boolean() }),
  },
  (command) => {
    if (moment === 'after-sent') command.sent();
    process.kill(process.pid, 'SIGKILL');
    return new Promise<never>(() => undefined);
  },
);
