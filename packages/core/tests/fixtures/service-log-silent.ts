/** A service that writes one line and is silent then: it says how often it was woken by a timer. */
import { keepServiceLogShort } from '../../src/entrypoints/local-service';

const { setTimeout: later } = globalThis;
let timers = 0;
const spy = Object.assign(
  (work: () => void, delayMs?: number) =>
    later(() => {
      timers += 1;
      work();
    }, delayMs),
  later,
);
globalThis.setTimeout = spy;
const stop = keepServiceLogShort({ path: process.argv[2] ?? '', checkEveryMs: 20 });
console.log('started');
await new Promise<void>((resolve) => later(resolve, 600));
stop();
console.log(`timers: ${timers}`);
