/**
 * The `stitchkit/ai` family of the optional-peer matrix: the browser-safe three-layer AI Gateway
 * (`Provider -> Capability -> Task Route`) plus the isolated OpenRouter server adapter leaf.
 */
export function aiPeerCases({ featureSource, minimalPeers }) {
  return [
    {
      id: 'ai-browser',
      subpath: './ai',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: featureSource('stitchkit/ai', 'createAiGateway'),
      runtimePeers: [],
      declarationPeers: [],
      execute: false,
    },
    {
      id: 'ai-bun',
      subpath: './ai',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'bun',
      source: `import { AiRoutingConfigSchema, createAiGateway } from 'stitchkit/ai';
const config = AiRoutingConfigSchema.parse({ defaults: { text: { provider: 'mock', model: 'm1' } } });
const gateway = createAiGateway({ routing: config });
if (gateway.getRouting().defaults?.text?.model !== 'm1') throw new Error('ai routing mismatch');
console.log('ai bun: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'ai-openrouter',
      subpath: './ai/openrouter',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'bun',
      source: `import { createAiGateway } from 'stitchkit/ai';
import { createOpenRouterAiProvider } from 'stitchkit/ai/openrouter';
const provider = createOpenRouterAiProvider({ apiKey: 'sk-test' });
const gateway = createAiGateway({ providers: [provider] });
if (!gateway.registry.supports('openrouter', 'tts') || !gateway.registry.supports('openrouter', 'stt') || !gateway.registry.supports('openrouter', 'text')) {
  throw new Error('openrouter capabilities missing');
}
console.log('ai-openrouter bun: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
  ];
}
