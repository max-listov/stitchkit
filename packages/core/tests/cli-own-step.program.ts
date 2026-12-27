/** A program that reads its command line itself and tells its steps with `startCliStep`. */
import { startCliStep } from '../src/entrypoints/cli';

const [how = '', order = ''] = process.argv.slice(2);
const step = startCliStep({
  program: { name: 'shop', title: 'Shop' },
  operation: 'orders cancel',
  input: { order, key: 'k-31337' },
  effect: 'write',
  shown: {
    name: { en: 'Cancel an order' },
    place: '{input.order}',
    main: '{output.left}',
  },
});
switch (how) {
  case 'done':
    console.log('cancelled');
    step.succeed({ left: 3, link: 'https://files.example.com/?signature=s-31337' });
    // What ends a process after its answer does not tell the step again.
    process.exit(0);
    break;
  case 'refused':
    step.refuse('ORDER_IS_SENT');
    process.exit(4);
    break;
  case 'rejected':
    step.refuse('HOUSE_IS_PAUSED', { left: 4 });
    process.exit(1);
    break;
  case 'broken':
    step.fail('STORE_IS_AWAY');
    process.exitCode = 1;
    break;
  case 'leaves':
    process.exit(5);
    break;
  default:
    // Nothing ends the step: the process ends by itself.
    console.log('nothing to do');
}
