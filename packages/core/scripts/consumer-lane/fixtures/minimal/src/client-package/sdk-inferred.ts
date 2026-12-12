import { type ClientConfig, createJsonPostClients } from 'stitchkit/http';
import { registry } from './sdk-contracts';

export function inferred(config: ClientConfig) {
  return createJsonPostClients(registry, config, { account: {}, admin: {} }, (op) =>
    op.call(),
  );
}
