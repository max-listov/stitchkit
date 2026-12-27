/** Stops in 50 ms when it is left to, and says whether it was. */
import { bindProcessSignals } from '../../src/server/process-signals';

const alive = setInterval(() => undefined, 1_000);
bindProcessSignals(
  {
    shutdown: async (options) => {
      await Bun.sleep(50);
      clearInterval(alive);
      return options?.signal?.aborted ? 'forced' : 'clean';
    },
  },
  { onComplete: (outcome) => console.log(outcome) },
);
console.log('running');
