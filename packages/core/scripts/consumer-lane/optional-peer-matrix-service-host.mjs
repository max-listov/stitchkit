/** The `stitchkit/service-host` family of the optional-peer matrix: every subpath runs on Node alone, and a contract in a browser too. */
export function serviceHostPeerCases({ minimalPeers }) {
  return [
    {
      id: 'service-host',
      subpath: './service-host',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { renderSystemdServiceUnit, renderLaunchdPlist, parseProcNetUnixListeningSockets, manifestSigningPayload, verifyManifestSignature, ManifestTrustRootSchema } from 'stitchkit/service-host';
const unit = renderSystemdServiceUnit({ description: 'Demo', execStart: ['/usr/bin/env', 'demo'] });
const plist = renderLaunchdPlist({ label: 'example.demo', programArguments: ['/usr/bin/env', 'demo'] });
const payload = manifestSigningPayload({ b: 2, a: 1 });
const verdict = verifyManifestSignature({ manifest: { a: 1 }, signature: undefined, trust: { keys: {} } });
if (!unit.includes('ExecStart=') || !plist.includes('<key>Label</key>') || parseProcNetUnixListeningSockets('').length !== 0 || payload !== '{"a":1,"b":2}' || verdict !== 'empty-trust-root' || ManifestTrustRootSchema.safeParse({ keys: {} }).success) {
  throw new Error('service-host execution failed');
}
console.log('service-host: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'service-host-macos',
      subpath: './service-host/macos',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { renderMacosLauncherSource, parseCodesignDetails, parseCodesignEntitlements, DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS, signMultiComponentAppBundle, verifyMultiComponentAppBundle, buildSignedDmg, verifySignedDmg, MACOS_DMG_FORMATS, HDIUTIL_PATH, parseLsregisterDump, resolveMacosBundleStagingRoot, replaceAppBundle, isHostLaunchServicesDisabled } from 'stitchkit/service-host/macos';
const src = renderMacosLauncherSource({ targetExecutable: '/usr/bin/true' });
const staging = await resolveMacosBundleStagingRoot({ bundlePath: '/tmp/Example.app' });
const ent = parseCodesignEntitlements('<dict><key>com.apple.security.cs.allow-jit</key><true/></dict>');
if (!src.includes('posix_spawn') || parseCodesignDetails('').authorities.length !== 0 || ent['com.apple.security.cs.allow-jit'] !== true || !DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS.includes('com.apple.security.cs.allow-dyld-environment-variables') || typeof signMultiComponentAppBundle !== 'function' || typeof verifyMultiComponentAppBundle !== 'function' || typeof buildSignedDmg !== 'function' || typeof verifySignedDmg !== 'function' || !MACOS_DMG_FORMATS.includes('UDZO') || HDIUTIL_PATH !== '/usr/bin/hdiutil' || parseLsregisterDump('').length !== 0 || staging.kind !== 'sibling' || typeof replaceAppBundle !== 'function' || isHostLaunchServicesDisabled({}) !== false) {
  throw new Error('service-host/macos execution failed');
}
console.log('service-host/macos: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'service-host-macos-contract',
      subpath: './service-host/macos/contract',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      // Browser: a client of the product reads the contract, and only the service has a host.
      target: 'browser',
      source: `import { defineMacosWindow } from 'stitchkit/service-host/macos/contract';
const { endpoints } = defineMacosWindow({ screens: { home: null }, place: {}, item: {} });
if (endpoints.show.path !== '/show') throw new Error('service-host/macos/contract execution failed');
console.log('service-host/macos/contract: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: false,
    },
    {
      id: 'service-host-work',
      subpath: './service-host/work',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { WorkOwnerSchema, readWorkOrigin, workUnitName } from 'stitchkit/service-host/work';
const owner = WorkOwnerSchema.parse({ launcher: 'demo', id: 'run-1', label: 'Demo', project: null, agent: null, parent: null });
if (workUnitName(owner) !== 'demo-run-1.scope' || readWorkOrigin({}) !== null) {
  throw new Error('service-host/work execution failed');
}
console.log('service-host/work: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'testing-macos',
      subpath: './testing/macos',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { createTestMac } from 'stitchkit/testing/macos';
const mac = createTestMac({ team: 'Z9Y8X7W6V5' });
const { stdout } = await mac.runner.runCommand('/usr/bin/security', ['find-identity']);
if (mac.job !== undefined || !stdout.includes('(Z9Y8X7W6V5)')) throw new Error('testing/macos execution failed');
console.log('testing/macos: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
    {
      id: 'testing-systemd',
      subpath: './testing/systemd',
      fixture: 'minimal',
      installedPeers: minimalPeers,
      target: 'node',
      source: `import { createTestSystemd } from 'stitchkit/testing/systemd';
const systemd = createTestSystemd();
const { stdout } = await systemd.adapter.runCommand('/usr/bin/systemctl', ['is-active', '--', 'demo.service']);
if (systemd.unit !== undefined || stdout !== 'inactive\\n') throw new Error('testing/systemd execution failed');
console.log('testing/systemd: ok');`,
      runtimePeers: [],
      declarationPeers: [],
      execute: true,
    },
  ];
}
