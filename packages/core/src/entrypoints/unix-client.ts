/** Calls to a service over a Unix socket, for a program that has no server of its own. */
export {
  createUnixClientTransport,
  type UnixClientRequestOptions,
  type UnixClientTransport,
  type UnixClientTransportConfig,
  UnixClientTransportError,
  type UnixClientTransportErrorCode,
  type UnixResponseBodyMode,
} from '../server/unix-client';
