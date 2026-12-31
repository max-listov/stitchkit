/** Bytes read up to a limit, as one body, as lines of JSON or as events, without the client beside them. */
export {
  createNDJSONDecoder,
  type NDJSONDecoder,
  type ParseNDJSONOptions,
  type ParseSSEOptions,
  parseNDJSON,
  parseSSE,
  type StreamByteSource,
  StreamLineLimitError,
  StreamTruncatedLineError,
} from '../browser/stream';
export { type BoundedBodyOptions, readBoundedBody } from '../internal/bounded-body';
