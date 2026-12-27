/** An application with no work of its own: only the wait for its signal keeps it running. */
import { createApplication } from '../../src/application/kernel';
import { bindProcessSignals } from '../../src/server/process-signals';

const app = createApplication({
  id: 'idle',
  resources: [{ id: 'nothing', start: () => undefined }],
});
const signals = bindProcessSignals(app);
await app.start();
console.log('READY');
// Not awaited at the top level: an older Bun waits for a pending top-level await by itself.
void signals.promise.then((result) => console.log(result?.outcome));
