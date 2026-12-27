/**
 * The `stitchkit/voice` family of the optional-peer matrix: the isomorphic live conversation
 * primitives plus the isolated Deepgram and ElevenLabs server provider entrypoints.
 */
export function voicePeerCases({ featureSource, minimalPeers }) {
  return [
    {
      id: 'voice-browser',
      subpath: './voice',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: featureSource('stitchkit/voice', 'SpeechQueue'),
      runtimePeers: [],
      declarationPeers: [],
      execute: false,
    },
    {
      id: 'voice-bun',
      subpath: './voice',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'bun',
      source: featureSource('stitchkit/voice', 'SentenceCutter'),
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'voice-deepgram',
      subpath: './voice/deepgram',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: featureSource('stitchkit/voice/deepgram', 'createDeepgramStreamOpener'),
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'voice-elevenlabs',
      subpath: './voice/elevenlabs',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: featureSource('stitchkit/voice/elevenlabs', 'createElevenLabsScribeOpener'),
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
  ];
}
