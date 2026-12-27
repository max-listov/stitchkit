/** Isomorphic primitives and live conversation core for voice replies: barge-in, floor, silence, playout, double-talk, and failover. */
export {
  createVoiceDialogAnswerAudio,
  phraseStartOf,
  spokenTextOf,
  type VoiceAnswerPiece,
  type VoiceDialogAnswerAudio,
} from '../voice/dialog-answer-audio';
export {
  type CreateVoiceDialogBargeInOptions,
  createVoiceDialogBargeIn,
  type VoiceDialogBargeIn,
  type VoiceDialogBargeInTiming,
} from '../voice/dialog-barge-in';
export {
  cuttableReply,
  DEFAULT_BACKCHANNEL_HUMS,
  DEFAULT_BACKCHANNEL_WORDS,
  DEFAULT_NON_CUTTABLE_REPLY_KINDS,
  type VoiceDialogTurnEndAction,
  type VoiceDialogWordsInput,
} from '../voice/dialog-barge-in-rules';
export {
  DEFAULT_VOICE_DIALOG_TIMING,
  type VoiceAudioPlayResult,
  type VoiceAudioSink,
  type VoiceDialogActiveReply,
  type VoiceDialogAnswerSpeech,
  type VoiceDialogAudioEvents,
  type VoiceDialogDecision,
  type VoiceDialogDecisionSubsystem,
  type VoiceDialogLine,
  type VoiceDialogSpeech,
  type VoiceDialogSpeechMarks,
  type VoiceDialogSpokenAnswer,
  type VoiceDialogTiming,
  type VoiceDialogVoice,
  type VoiceDialogVoiceHandlers,
  type VoiceDialogVoiceOpenOptions,
  type VoiceDialogVoiceSession,
} from '../voice/dialog-contract';
export {
  type CreateVoiceDialogFloorOptions,
  createVoiceDialogFloor,
  type VoiceDialogFloor,
  type VoiceDialogFloorVerdict,
} from '../voice/dialog-floor';
export {
  type CreateVoiceDialogPlayoutOptions,
  createVoiceDialogPlayout,
  type VoiceDialogPlayout,
} from '../voice/dialog-playout';
export {
  type CreateVoiceDialogSilenceOptions,
  createVoiceDialogSilence,
  type VoiceDialogSilence,
  type VoiceDialogSilenceTimeout,
  type VoiceDialogSilenceTiming,
} from '../voice/dialog-silence';
export {
  type CreateVoiceDialogSpeechOptions,
  createVoiceDialogSpeech,
} from '../voice/dialog-speech';
export {
  afterEcho,
  asksQuestion,
  countDialogRoleWords,
  DEFAULT_ECHO_FUNCTION_WORDS,
  DEFAULT_VOICE_DIALOG_PHRASE_OPTIONS,
  dialogWordsOf,
  type EchoMatchOptions,
  isEchoOf,
  stripDialogRemarks,
  takeDialogPhrases,
  type VoiceDialogPhraseOptions,
} from '../voice/dialog-text';
export {
  DEFAULT_GREETING_OVERLAP_SINGLE_WORDS,
  DEFAULT_GREETING_OVERLAP_TWO_WORD_PHRASES,
  type GreetingOverlapOptions,
  type HeardReplyLinesOptions,
  heardReplyLines,
  isGreetingOverlapHello,
  type ResolveTurnOverActiveInput,
  resolveTurnOverActive,
  turnOverAnswer,
} from '../voice/dialog-turn-over';
export {
  type CreatePhraseDialogVoiceOptions,
  createPhraseDialogVoice,
  DEFAULT_PHRASE_RETRY_DELAYS_MS,
  isRetryableVoiceError,
  type VoicePhraseSynthesizer,
  withVoiceDialogFailover,
} from '../voice/dialog-voice-failover';
export {
  type CreateVoiceDialogLinksOptions,
  createVoiceDialogLinks,
  type VoiceDialogAnswerInternals,
  type VoiceDialogLink,
  type VoiceDialogLinkOpenOptions,
  type VoiceDialogLinks,
} from '../voice/dialog-voice-links';
export {
  type CreateDoubleTalkDetectorOptions,
  createDoubleTalkDetector,
  DEFAULT_DOUBLE_TALK_SETTINGS,
  DOUBLE_TALK_BLOCK_MS,
  type DoubleTalkDetector,
  type DoubleTalkFrame,
  type DoubleTalkPath,
  type DoubleTalkSettings,
} from '../voice/double-talk';
export type {
  LiveSpeechCloseEvent,
  LiveSpeechErrorEvent,
  LiveSpeechNoticeEvent,
  LiveSpeechSttEvent,
  LiveSpeechSttStream,
  LiveSpeechTranscriptEvent,
  LiveSpeechTtsAudioEvent,
  LiveSpeechTtsCloseEvent,
  LiveSpeechTtsErrorEvent,
  LiveSpeechTtsEvent,
  LiveSpeechTtsStream,
  LiveSpeechTtsUtteranceEndEvent,
  LiveSpeechUtteranceEndEvent,
  LiveSpeechWord,
  LiveStreamWebSocket,
} from '../voice/live-stream-contract';
export { LIVE_VOICE_PHASES, type LiveVoicePhase } from '../voice/phases';
export {
  SentenceCutter,
  type SentenceCutterClauseAfter,
  type SentenceCutterOptions,
} from '../voice/sentences';
export { speakableText } from '../voice/speakable';
export { SpeechQueue, type SpeechQueueOptions } from '../voice/speech-queue';
export { levelAt, pcm16Bytes, pcm16Samples, rmsOf } from '../voice/voice-level';
