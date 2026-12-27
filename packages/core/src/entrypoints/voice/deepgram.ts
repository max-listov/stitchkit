/** Accounted Deepgram live streaming speech-to-text WebSocket client over `SpendGateway.beginStream`. */
export type {
  DeepgramStreamCloseInfo,
  DeepgramStreamTranscriptEvent,
  DeepgramWordsSpan,
} from '../../voice-providers/deepgram-protocol';
export {
  createDeepgramStreamOpener,
  type DeepgramLiveSocket,
  type DeepgramStreamFactoryDeps,
  type DeepgramWebSocketOpener,
  type OpenDeepgramStreamInput,
} from '../../voice-providers/deepgram-stream';
