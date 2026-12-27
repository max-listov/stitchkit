/** Accounted ElevenLabs Scribe realtime/HTTP speech-to-text and Text-to-Dialogue live speech streams. */
export {
  type CreateElevenLabsDialogVoiceOptions,
  createElevenLabsDialogueOpener,
  createElevenLabsDialogVoice,
  type ElevenLabsDialogueAudio,
  type ElevenLabsDialogueCloseInfo,
  type ElevenLabsDialogueDeps,
  type ElevenLabsDialogueFormat,
  ElevenLabsDialogueFormatSchema,
  type ElevenLabsDialogueSocket,
  type ElevenLabsWebSocketOpener,
  type OpenElevenLabsDialogueInput,
} from '../../voice-providers/elevenlabs-dialogue-stream';
export type { ElevenLabsScribeCloseInfo } from '../../voice-providers/elevenlabs-scribe-helpers';
export {
  DEFAULT_ELEVENLABS_SCRIBE_HTTP_MODEL,
  type ElevenLabsScribeHttpInput,
  type ElevenLabsScribeHttpResult,
  type ElevenLabsScribeHttpWord,
  sanitizeElevenLabsKeyterms,
  transcribeWithElevenLabsScribe,
} from '../../voice-providers/elevenlabs-scribe-http';
export {
  DEFAULT_ELEVENLABS_SCRIBE_MODEL,
  type ElevenLabsScribeAudioFormat,
  ElevenLabsScribeAudioFormatSchema,
  type ElevenLabsScribeCommitStrategy,
  ElevenLabsScribeCommitStrategySchema,
  type ElevenLabsScribeMessage,
  type ElevenLabsScribeWord,
  liveScribeKeyterms,
  normalizeScribeQueryLanguage,
  type ParsedScribeFrame,
  parseScribeFrame,
} from '../../voice-providers/elevenlabs-scribe-protocol';
export {
  createElevenLabsScribeOpener,
  type ElevenLabsScribeDeps,
  type ElevenLabsScribeSocket,
  type ElevenLabsScribeWebSocketOpener,
  type OpenElevenLabsScribeInput,
} from '../../voice-providers/elevenlabs-scribe-stream';
