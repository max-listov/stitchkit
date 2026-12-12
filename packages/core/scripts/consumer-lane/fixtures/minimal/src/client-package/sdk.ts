import {
  type ClientConfig,
  createJsonPostClients,
  type JsonPostClients,
} from 'stitchkit/http';
import { registry } from './sdk-contracts';

export function sdk(config: ClientConfig): JsonPostClients<typeof registry> {
  return createJsonPostClients(registry, config, { account: {}, admin: {} }, (op) =>
    op.call(),
  );
}
