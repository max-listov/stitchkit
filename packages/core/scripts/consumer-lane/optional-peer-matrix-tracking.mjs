/**
 * The `stitchkit/tracking` family of the optional-peer matrix: the browser tracker, the shared
 * schemas, the User-Agent description, real-visitor speed over `web-vitals`, and the server half.
 */
export function trackingPeerCases({ featureSource, minimalPeers, vitalsPeers }) {
  return [
    {
      id: 'tracking-browser',
      subpath: './tracking',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: featureSource('stitchkit/tracking', 'createTrackingClient'),
      runtimePeers: [],
      declarationPeers: [],
      execute: false,
    },
    {
      id: 'tracking-server',
      subpath: './tracking/server',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'bun',
      source: featureSource('stitchkit/tracking/server', 'dispositionTrackingBatch'),
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'tracking-contract',
      subpath: './tracking/contract',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: featureSource('stitchkit/tracking/contract', 'createTrackingContract'),
      runtimePeers: [],
      declarationPeers: [],
      execute: false,
    },
    {
      id: 'tracking-performance',
      subpath: './tracking/performance',
      fixture: 'vitals',
      installedPeers: vitalsPeers,
      target: 'browser',
      source: featureSource(
        'stitchkit/tracking/performance',
        'createPerformanceCollector',
      ),
      runtimePeers: ['web-vitals'],
      declarationPeers: [],
      execute: false,
    },
    {
      id: 'tracking-user-agent',
      subpath: './tracking/user-agent',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'browser',
      source: `import { describeUserAgent } from 'stitchkit/tracking/user-agent';
  const described = describeUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36');
  if (described.os.name !== 'macOS' || described.device.type !== null || described.bot) throw new Error('user agent ' + JSON.stringify(described));
  console.log('tracking-user-agent browser: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
  ];
}
