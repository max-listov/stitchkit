/** A service whose output goes to a file: it writes, and cuts its own log. */
import { keepServiceLogShort } from '../../src/entrypoints/local-service';

const stop = keepServiceLogShort(JSON.parse(process.argv[2] ?? ''));
for (let line = 1; line <= 400; line += 1) {
  console.log(`line ${line}`);
  if (line % 20 === 0) await Bun.sleep(8);
}
await Bun.sleep(20);
stop();
console.log('last');
