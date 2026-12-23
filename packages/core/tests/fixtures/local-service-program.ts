/** A program of its own that connects to a local service and says which client it is. */
import { connectLocalService } from '../../src/entrypoints/local-service';
import { homeContract } from '../support/local-service-home';

const [socketPath = '', keyPath = ''] = process.argv.slice(2);
const connection = await connectLocalService({
  socketPath,
  keyPath,
  contracts: { home: homeContract },
  register: async ({ home }) => (await home.connect({ name: 'program' })).key,
});
console.log((await connection.clients.home.whoami()).id);
await connection.close();
