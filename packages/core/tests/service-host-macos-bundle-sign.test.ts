import { describe, expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  CODESIGN_PATH,
  DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS,
  type MacosCommandRunner,
  parseCodesignEntitlements,
  readSignedEntitlements,
  SECURITY_PATH,
  signMultiComponentAppBundle,
  verifyMultiComponentAppBundle,
} from '../src/entrypoints/service-host/macos';

const VALID_SHA1 = '0123456789ABCDEF0123456789ABCDEF01234567';
const VALID_DEV_ID = 'Developer ID Application: Example Corp (A1B2C3D4E5)';
const VALID_CDHASH = '0123456789abcdef0123456789abcdef01234567';

const BUN_ENTITLEMENTS_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">',
  '<dict>',
  '  <key>com.apple.security.cs.allow-jit</key>',
  '  <true/>',
  '  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>',
  '  <true/>',
  '  <key>com.apple.security.cs.disable-library-validation</key>',
  '  <true/>',
  '</dict>',
  '</plist>',
  '',
].join('\n');

const OUTER_ENTITLEMENTS_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<plist version="1.0">',
  '<dict>',
  '  <key>com.apple.security.network.client</key>',
  '  <true/>',
  '</dict>',
  '</plist>',
  '',
].join('\n');

const FORBIDDEN_DYLD_ENTITLEMENTS_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<plist version="1.0">',
  '<dict>',
  '  <key>com.apple.security.cs.allow-jit</key>',
  '  <true/>',
  '  <key>com.apple.security.cs.allow-dyld-environment-variables</key>',
  '  <true/>',
  '</dict>',
  '</plist>',
  '',
].join('\n');

interface SignedRecord {
  identifier: string;
  teamId: string;
  hasHardenedRuntime: boolean;
  entitlementsXml: string;
  flags: string;
}

function renderDvvv(path: string, record: SignedRecord): string {
  return [
    `Executable=${path}`,
    `Identifier=${record.identifier}`,
    `CodeDirectory v=20500 size=512 flags=${record.flags} hashes=10+3 location=embedded`,
    `CDHash=${VALID_CDHASH}`,
    'Signature size=9024',
    `Authority=Developer ID Application: Example Corp (${record.teamId})`,
    'Authority=Developer ID Certification Authority',
    'Authority=Apple Root CA',
    `TeamIdentifier=${record.teamId}`,
  ].join('\n');
}

async function createSampleBundle(root: string): Promise<{
  bundlePath: string;
  bunEntitlementsPath: string;
  outerEntitlementsPath: string;
  forbiddenEntitlementsPath: string;
}> {
  const bundlePath = join(root, 'Example.app');
  await mkdir(join(bundlePath, 'Contents', 'MacOS'), { recursive: true });
  await mkdir(join(bundlePath, 'Contents', 'Helpers'), { recursive: true });
  await mkdir(
    join(bundlePath, 'Contents', 'Frameworks', 'Inner.framework', 'Versions', 'A'),
    {
      recursive: true,
    },
  );
  await writeFile(join(bundlePath, 'Contents', 'MacOS', 'Example'), 'macho-gui', 'utf8');
  await writeFile(
    join(bundlePath, 'Contents', 'Helpers', 'example-launcher'),
    'macho-c',
    'utf8',
  );
  await writeFile(
    join(bundlePath, 'Contents', 'Helpers', 'example-worker'),
    'macho-go',
    'utf8',
  );
  await writeFile(
    join(bundlePath, 'Contents', 'Helpers', 'example-server'),
    'macho-bun',
    'utf8',
  );
  await writeFile(
    join(bundlePath, 'Contents', 'Helpers', 'example-cli'),
    'macho-bun',
    'utf8',
  );
  await writeFile(
    join(
      bundlePath,
      'Contents',
      'Frameworks',
      'Inner.framework',
      'Versions',
      'A',
      'Inner',
    ),
    'macho-fw',
    'utf8',
  );
  await chmod(join(bundlePath, 'Contents', 'Helpers', 'example-server'), 0o755);
  await chmod(join(bundlePath, 'Contents', 'Helpers', 'example-cli'), 0o755);

  const bunEntitlementsPath = join(root, 'bun-helper.entitlements.plist');
  const outerEntitlementsPath = join(root, 'outer.entitlements.plist');
  const forbiddenEntitlementsPath = join(root, 'forbidden.entitlements.plist');
  await writeFile(bunEntitlementsPath, BUN_ENTITLEMENTS_XML, 'utf8');
  await writeFile(outerEntitlementsPath, OUTER_ENTITLEMENTS_XML, 'utf8');
  await writeFile(forbiddenEntitlementsPath, FORBIDDEN_DYLD_ENTITLEMENTS_XML, 'utf8');
  return {
    bundlePath,
    bunEntitlementsPath,
    outerEntitlementsPath,
    forbiddenEntitlementsPath,
  };
}

function createStatefulCodesignRunner(options: {
  bundlePath: string;
  bundleId: string;
  teamId?: string;
  entitlementsOverride?: Record<string, string>;
  verifyFailTargets?: Set<string>;
  smokeResults?: Record<string, { exitCode: number; stdout: string; stderr?: string }>;
  onSignCall?: (args: readonly string[], stagedEntitlementsMode: number | null) => void;
}): {
  runner: MacosCommandRunner;
  signCalls: Array<readonly string[]>;
  verifyCalls: Array<readonly string[]>;
  smokeCalls: Array<{
    exe: string;
    args: readonly string[];
    timeoutMs?: number;
    env?: Record<string, string>;
  }>;
  securityCalls: Array<readonly string[]>;
  signed: Map<string, SignedRecord>;
} {
  const teamId = options.teamId ?? 'A1B2C3D4E5';
  const signed = new Map<string, SignedRecord>();
  const signCalls: Array<readonly string[]> = [];
  const verifyCalls: Array<readonly string[]> = [];
  const smokeCalls: Array<{
    exe: string;
    args: readonly string[];
    timeoutMs?: number;
    env?: Record<string, string>;
  }> = [];
  const securityCalls: Array<readonly string[]> = [];

  const runner: MacosCommandRunner = {
    async runCommand(exe, args, cmdOpts) {
      if (exe === SECURITY_PATH) {
        securityCalls.push(args);
        return {
          exitCode: 0,
          stdout: `  1) ${VALID_SHA1} "Developer ID Application: Example Corp (${teamId})"\n`,
          stderr: '',
        };
      }
      if (exe === CODESIGN_PATH) {
        if (args.includes('--sign')) {
          signCalls.push(args);
          const target = args.at(-1) ?? '';
          const entIdx = args.indexOf('--entitlements');
          let entitlementsXml = '';
          let stagedMode: number | null = null;
          if (entIdx >= 0) {
            const entFile = args[entIdx + 1] ?? '';
            const st = await lstat(entFile);
            stagedMode = st.mode & 0o777;
            entitlementsXml = await readFile(entFile, 'utf8');
          }
          options.onSignCall?.(args, stagedMode);
          const idIdx = args.indexOf('--identifier');
          const explicitId = idIdx >= 0 ? args[idIdx + 1] : undefined;
          const hasRuntime = args.includes('--options') && args.includes('runtime');
          const identifier =
            explicitId ??
            (target === options.bundlePath ? options.bundleId : basename(target));
          signed.set(target, {
            identifier,
            teamId,
            hasHardenedRuntime: hasRuntime,
            entitlementsXml,
            flags: hasRuntime ? '0x10000(runtime)' : '0x0(none)',
          });
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === '-dvvv') {
          const target = args[1] ?? '';
          const record = signed.get(target);
          if (!record)
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'code object is not signed at all',
            };
          return { exitCode: 0, stdout: '', stderr: renderDvvv(target, record) };
        }
        if (args[0] === '-d' && args[1] === '--entitlements') {
          const target = args.at(-1) ?? '';
          const override = options.entitlementsOverride?.[target];
          if (override !== undefined)
            return { exitCode: 0, stdout: override, stderr: '' };
          const record = signed.get(target);
          if (!record)
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'code object is not signed at all',
            };
          return {
            exitCode: 0,
            stdout: record.entitlementsXml,
            stderr: `Executable=${target}\n`,
          };
        }
        if (args[0] === '--verify') {
          verifyCalls.push(args);
          const target = args.at(-1) ?? '';
          if (options.verifyFailTargets?.has(target)) {
            return { exitCode: 3, stdout: '', stderr: 'test-requirement: failed' };
          }
          if (!signed.has(target))
            return { exitCode: 1, stdout: '', stderr: 'not signed' };
          return { exitCode: 0, stdout: '', stderr: '' };
        }
      }
      smokeCalls.push({ exe, args, timeoutMs: cmdOpts?.timeoutMs, env: cmdOpts?.env });
      const stub = options.smokeResults?.[exe];
      if (stub)
        return {
          exitCode: stub.exitCode,
          stdout: stub.stdout,
          stderr: stub.stderr ?? '',
        };
      return { exitCode: 0, stdout: '1.2.3\n', stderr: '' };
    },
  };

  return { runner, signCalls, verifyCalls, smokeCalls, securityCalls, signed };
}

describe('service-host/macos entitlements parsing and reading', () => {
  test('parseCodesignEntitlements parses full plist, bare dict, empty output, entities, and all plist value types', () => {
    expect(parseCodesignEntitlements('')).toEqual({});
    expect(parseCodesignEntitlements('   \n\t  ')).toEqual({});
    expect(parseCodesignEntitlements(BUN_ENTITLEMENTS_XML)).toEqual({
      'com.apple.security.cs.allow-jit': true,
      'com.apple.security.cs.allow-unsigned-executable-memory': true,
      'com.apple.security.cs.disable-library-validation': true,
    });
    expect(
      parseCodesignEntitlements(
        '\uFEFF<!-- lead --><dict><key>flag</key><false/><key>label</key><string>a &amp; b &#65; &#x42;<![CDATA[ <> ]]></string><key>count</key><integer>-42</integer><key>ratio</key><real>1.5</real><key>groups</key><array><string>g1</string><dict><key>nested</key><true/></dict></array><key>raw</key><data>YW Jj\n</data><key>when</key><date>2026-12-07T00:00:00Z</date></dict>',
      ),
    ).toEqual({
      flag: false,
      label: 'a & b A B <> ',
      count: -42,
      ratio: 1.5,
      groups: ['g1', { nested: true }],
      raw: 'YWJj',
      when: '2026-12-07T00:00:00Z',
    });
  });

  test('parseCodesignEntitlements fails closed on malformed XML, duplicate keys, DTD subsets, deep nesting, and prototype pollution', () => {
    const deep = `${'<dict><key>a</key>'.repeat(35)}<true/>${'</dict>'.repeat(35)}`;
    for (const malformed of [
      '<plist><array/></plist>',
      '<plist/>',
      '<dict><key>a</key><true/><key>a</key><false/></dict>',
      '<!DOCTYPE plist [ <!ENTITY xxe "bad"> ]><dict/>',
      '<dict><key>a</key><true>yes</true></dict>',
      '<dict><key>a</key><integer>999999999999999999999999</integer></dict>',
      '<dict><key>a</key><string>&#0;</string></dict>',
      '<dict><key>a</key><unknown/></dict>',
      '<dict><key>a</key><true/></dict>trailing',
      '<dict><key>a</key><!-- bad -- comment --><true/></dict>',
      deep,
    ]) {
      expect(() => parseCodesignEntitlements(malformed)).toThrow(
        /VERIFICATION_FAILED|Malformed|depth/i,
      );
    }

    const withProto = parseCodesignEntitlements(
      '<dict><key>__proto__</key><true/></dict>',
    );
    expect(Reflect.get({}, 'polluted')).toBeUndefined();
    expect(Object.hasOwn(withProto, '__proto__')).toBe(true);
  });

  test('readSignedEntitlements invokes codesign -d --entitlements - --xml and honors targetPath, timeoutMs, and runner', async () => {
    const calls: Array<{ exe: string; args: readonly string[]; timeoutMs?: number }> = [];
    const runner: MacosCommandRunner = {
      async runCommand(exe, args, opts) {
        calls.push({ exe, args, timeoutMs: opts?.timeoutMs });
        return { exitCode: 0, stdout: BUN_ENTITLEMENTS_XML, stderr: '' };
      },
    };
    const parsed = await readSignedEntitlements({
      targetPath: '/Applications/Example.app/Contents/Helpers/server',
      timeoutMs: 8_500,
      runner,
    });
    expect(parsed['com.apple.security.cs.allow-jit']).toBe(true);
    expect(calls[0]).toEqual({
      exe: CODESIGN_PATH,
      args: [
        '-d',
        '--entitlements',
        '-',
        '--xml',
        '/Applications/Example.app/Contents/Helpers/server',
      ],
      timeoutMs: 8_500,
    });

    await expect(
      readSignedEntitlements({ targetPath: 'relative/path', runner }),
    ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });
    await expect(
      readSignedEntitlements({ targetPath: '/Applications/../etc/passwd', runner }),
    ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });
    await expect(
      readSignedEntitlements({
        targetPath: '/Applications/Example.app',
        timeoutMs: 0,
        runner,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      readSignedEntitlements({
        targetPath: '/Applications/Example.app',
        runner: {
          async runCommand() {
            return { exitCode: 1, stdout: '', stderr: 'code object is not signed' };
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });
  });
});

describe('service-host/macos multi-component inside-out signing and verification', () => {
  test('signMultiComponentAppBundle signs deepest-first without --deep, stages 0600 entitlements, audits isolation, runs smoke, and cleans staging', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stitchkit-mcsign-'));
    try {
      const { bundlePath, bunEntitlementsPath, outerEntitlementsPath } =
        await createSampleBundle(root);
      const stagedModes: Array<number | null> = [];
      let observedStageDir: string | null = null;
      const state = createStatefulCodesignRunner({
        bundlePath,
        bundleId: 'com.example.app',
        smokeResults: {
          [join(bundlePath, 'Contents', 'Helpers', 'example-server')]: {
            exitCode: 0,
            stdout: 'example-server v2.4.0\n',
          },
          [join(bundlePath, 'Contents', 'Helpers', 'example-cli')]: {
            exitCode: 2,
            stdout: 'cli-ready\n',
          },
        },
        onSignCall(args, mode) {
          stagedModes.push(mode);
          const entIdx = args.indexOf('--entitlements');
          if (entIdx >= 0) observedStageDir = dirname(args[entIdx + 1] ?? '');
        },
      });

      const result = await signMultiComponentAppBundle({
        bundlePath,
        expectedBundleId: 'com.example.app',
        identity: VALID_SHA1,
        expectedTeamId: 'A1B2C3D4E5',
        keychain: '/Users/example-user/Library/Keychains/login.keychain-db',
        bundleEntitlementsPath: outerEntitlementsPath,
        forbiddenEntitlements: [...DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS],
        hardenedRuntime: true,
        timestamp: true,
        timeoutMs: 25_000,
        runner: state.runner,
        components: [
          // Intentionally declare parent framework BEFORE its nested Mach-O binary to prove deepest-first sorting.
          { relativePath: 'Contents/Frameworks/Inner.framework' },
          {
            relativePath: 'Contents/Helpers/example-launcher',
            identifier: 'com.example.app.launcher',
          },
          { relativePath: 'Contents/Helpers/example-worker', hardenedRuntime: false },
          {
            relativePath: 'Contents/Helpers/example-server',
            entitlementsPath: bunEntitlementsPath,
            smoke: {
              args: ['--version'],
              expectedStdout: /^example-server v\d+\.\d+\.\d+/g,
              timeoutMs: 5_000,
              env: { EXAMPLE_SMOKE: '1' },
            },
          },
          {
            relativePath: 'Contents/Helpers/example-cli',
            entitlementsPath: bunEntitlementsPath,
            smoke: {
              args: ['--check'],
              expectedExitCode: 2,
              expectedStdout: 'cli-ready',
            },
          },
          { relativePath: 'Contents/Frameworks/Inner.framework/Versions/A/Inner' },
        ],
      });

      // Strictly inside-out: depth 5 before depth 3, declaration order preserved among depth 3, outer '.' last.
      expect(result.signingOrder).toEqual([
        'Contents/Frameworks/Inner.framework/Versions/A/Inner',
        'Contents/Frameworks/Inner.framework',
        'Contents/Helpers/example-launcher',
        'Contents/Helpers/example-worker',
        'Contents/Helpers/example-server',
        'Contents/Helpers/example-cli',
        '.',
      ]);

      // Signing NEVER passes --deep.
      expect(state.signCalls).toHaveLength(7);
      for (const call of state.signCalls) {
        expect(call).not.toContain('--deep');
      }
      // Explicit identifier passed to launcher; hardenedRuntime: false omitted --options runtime for worker.
      const launcherSign = state.signCalls.find((call) =>
        call.at(-1)?.endsWith('example-launcher'),
      );
      expect(launcherSign).toContain('--identifier');
      expect(launcherSign).toContain('com.example.app.launcher');
      expect(launcherSign).not.toContain('--entitlements');

      const workerSign = state.signCalls.find((call) =>
        call.at(-1)?.endsWith('example-worker'),
      );
      expect(workerSign).not.toContain('--options');

      // Staged entitlements files used 0o600 and staging directory is cleaned up in finally.
      expect(stagedModes.filter((m) => m !== null).every((m) => m === 0o600)).toBe(true);
      expect(observedStageDir).not.toBeNull();
      if (observedStageDir !== null) {
        await expect(lstat(observedStageDir)).rejects.toThrow();
      }

      // Keychain was forwarded during SHA-1 identity resolution.
      expect(
        state.securityCalls.some((args) =>
          args.includes('/Users/example-user/Library/Keychains/login.keychain-db'),
        ),
      ).toBe(true);

      // Outer verification used --deep --strict; component verifications used --strict without --deep.
      const outerVerify = state.verifyCalls.find((call) => call.at(-1) === bundlePath);
      expect(outerVerify).toContain('--deep');
      expect(outerVerify).toContain('--strict');

      // Entitlements isolation verified on outer bundle and every helper.
      expect(result.bundleEntitlements).toEqual({
        'com.apple.security.network.client': true,
      });
      const launcherRes = result.components.find(
        (comp) => comp.relativePath === 'Contents/Helpers/example-launcher',
      );
      const serverRes = result.components.find(
        (comp) => comp.relativePath === 'Contents/Helpers/example-server',
      );
      expect(launcherRes?.entitlements).toEqual({});
      expect(launcherRes?.smoke).toBeNull();
      expect(serverRes?.entitlements['com.apple.security.cs.allow-jit']).toBe(true);
      expect(serverRes?.smoke).toEqual({
        exitCode: 0,
        stdout: 'example-server v2.4.0\n',
      });
      expect(state.smokeCalls[0]?.timeoutMs).toBe(5_000);
      expect(state.smokeCalls[0]?.env).toEqual({ EXAMPLE_SMOKE: '1' });

      // Standalone verifyMultiComponentAppBundle verifies the already-signed bundle cleanly.
      const reVerified = await verifyMultiComponentAppBundle({
        bundlePath,
        expectedBundleId: 'com.example.app',
        expectedTeamId: 'A1B2C3D4E5',
        bundleEntitlementsPath: outerEntitlementsPath,
        forbiddenEntitlements: [...DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS],
        requireHardenedRuntime: true,
        timeoutMs: 12_000,
        runner: state.runner,
        components: [
          {
            relativePath: 'Contents/Helpers/example-launcher',
            identifier: 'com.example.app.launcher',
          },
          { relativePath: 'Contents/Helpers/example-worker', hardenedRuntime: false },
          {
            relativePath: 'Contents/Helpers/example-server',
            entitlementsPath: bunEntitlementsPath,
            smoke: { args: ['--version'], expectedStdout: 'v2.4.0' },
          },
        ],
      });
      expect(reVerified.signature.teamIdentifier).toBe('A1B2C3D4E5');
      expect(reVerified.components).toHaveLength(3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('refuses ad-hoc, missing Developer ID, forbidden entitlements, leaked JIT entitlements, forged chains, smoke failures, and path escapes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stitchkit-mcsign-neg-'));
    try {
      const { bundlePath, bunEntitlementsPath, forbiddenEntitlementsPath } =
        await createSampleBundle(root);

      const zeroRunner: MacosCommandRunner = {
        async runCommand() {
          return { exitCode: 0, stdout: '0 valid identities found\n', stderr: '' };
        },
      };

      // Fail closed on ad-hoc / missing Developer ID before touching codesign.
      await expect(
        signMultiComponentAppBundle({
          bundlePath,
          expectedBundleId: 'com.example.app',
          identity: '-',
          components: [{ relativePath: 'Contents/Helpers/example-launcher' }],
          runner: zeroRunner,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });

      await expect(
        signMultiComponentAppBundle({
          bundlePath,
          expectedBundleId: 'com.example.app',
          components: [{ relativePath: 'Contents/Helpers/example-launcher' }],
          runner: zeroRunner,
        }),
      ).rejects.toMatchObject({ code: 'NO_DEVELOPER_ID' });

      // Default forbiddenEntitlements refuses allow-dyld-environment-variables before any codesign call.
      const neverSignState = createStatefulCodesignRunner({
        bundlePath,
        bundleId: 'com.example.app',
      });
      await expect(
        signMultiComponentAppBundle({
          bundlePath,
          expectedBundleId: 'com.example.app',
          identity: VALID_DEV_ID,
          components: [
            {
              relativePath: 'Contents/Helpers/example-server',
              entitlementsPath: forbiddenEntitlementsPath,
            },
          ],
          runner: neverSignState.runner,
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });
      expect(neverSignState.signCalls).toHaveLength(0);

      // Overriding forbiddenEntitlements: [] proves the option is load-bearing.
      const allowedDyld = await signMultiComponentAppBundle({
        bundlePath,
        expectedBundleId: 'com.example.app',
        identity: VALID_DEV_ID,
        forbiddenEntitlements: [],
        hardenedRuntime: false,
        timestamp: false,
        components: [
          {
            relativePath: 'Contents/Helpers/example-server',
            entitlementsPath: forbiddenEntitlementsPath,
          },
        ],
        runner: neverSignState.runner,
      });
      expect(
        allowedDyld.components[0]?.entitlements[
          'com.apple.security.cs.allow-dyld-environment-variables'
        ],
      ).toBe(true);
      expect(neverSignState.signCalls).toHaveLength(2);
      for (const signCall of neverSignState.signCalls) {
        expect(signCall).toContain('--timestamp=none');
        expect(signCall).not.toContain('--timestamp');
        expect(signCall).not.toContain('--options');
      }

      // Entitlements leak onto a non-entitled helper (simulating --deep contamination) is refused!
      const launcherFullPath = join(
        bundlePath,
        'Contents',
        'Helpers',
        'example-launcher',
      );
      const leakedState = createStatefulCodesignRunner({
        bundlePath,
        bundleId: 'com.example.app',
        entitlementsOverride: {
          [launcherFullPath]: BUN_ENTITLEMENTS_XML,
        },
      });
      await expect(
        signMultiComponentAppBundle({
          bundlePath,
          expectedBundleId: 'com.example.app',
          identity: VALID_DEV_ID,
          components: [{ relativePath: 'Contents/Helpers/example-launcher' }],
          runner: leakedState.runner,
        }),
      ).rejects.toThrow(/unexpected=\[.*com\.apple\.security\.cs\.allow-jit/);

      // Entitlements leak onto outer .app (Swift GUI) when bundleEntitlementsPath is omitted is refused!
      const outerLeakedState = createStatefulCodesignRunner({
        bundlePath,
        bundleId: 'com.example.app',
        entitlementsOverride: {
          [bundlePath]: BUN_ENTITLEMENTS_XML,
        },
      });
      await expect(
        signMultiComponentAppBundle({
          bundlePath,
          expectedBundleId: 'com.example.app',
          identity: VALID_DEV_ID,
          components: [],
          runner: outerLeakedState.runner,
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });

      // Post-sign smoke exit failure and stdout mismatch fail closed with VERIFICATION_FAILED.
      const badSmokeState = createStatefulCodesignRunner({
        bundlePath,
        bundleId: 'com.example.app',
        smokeResults: {
          [join(bundlePath, 'Contents', 'Helpers', 'example-server')]: {
            exitCode: 137,
            stdout: '',
            stderr: 'Killed: 9',
          },
        },
      });
      await expect(
        signMultiComponentAppBundle({
          bundlePath,
          expectedBundleId: 'com.example.app',
          identity: VALID_DEV_ID,
          components: [
            {
              relativePath: 'Contents/Helpers/example-server',
              entitlementsPath: bunEntitlementsPath,
              smoke: { args: ['--version'] },
            },
          ],
          runner: badSmokeState.runner,
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });

      // Component verify failure (e.g. forged chain) fails closed.
      const forgedCompState = createStatefulCodesignRunner({
        bundlePath,
        bundleId: 'com.example.app',
        verifyFailTargets: new Set([launcherFullPath]),
      });
      await expect(
        signMultiComponentAppBundle({
          bundlePath,
          expectedBundleId: 'com.example.app',
          identity: VALID_DEV_ID,
          components: [{ relativePath: 'Contents/Helpers/example-launcher' }],
          runner: forgedCompState.runner,
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });

      // Path safety: traversal, duplicates (case-folded and canonical symlink alias), symlink escape, smoke on directory, bad bundleId.
      const outsideFile = join(root, 'outside-bin');
      await writeFile(outsideFile, 'outside', 'utf8');
      await symlink(outsideFile, join(bundlePath, 'Contents', 'Helpers', 'symlink-bin'));
      await symlink(
        'A',
        join(
          bundlePath,
          'Contents',
          'Frameworks',
          'Inner.framework',
          'Versions',
          'Current',
        ),
      );

      for (const badComponents of [
        [{ relativePath: '../outside-bin' }],
        [{ relativePath: '/etc/passwd' }],
        [{ relativePath: 'Contents/Helpers/symlink-bin' }],
        [
          { relativePath: 'Contents/Helpers/example-launcher' },
          { relativePath: 'contents/helpers/EXAMPLE-LAUNCHER' },
        ],
        [
          { relativePath: 'Contents/Frameworks/Inner.framework/Versions/A/Inner' },
          { relativePath: 'Contents/Frameworks/Inner.framework/Versions/Current/Inner' },
        ],
        [
          {
            relativePath: 'Contents/Frameworks/Inner.framework',
            smoke: { args: ['--version'] },
          },
        ],
      ]) {
        await expect(
          signMultiComponentAppBundle({
            bundlePath,
            expectedBundleId: 'com.example.app',
            identity: VALID_DEV_ID,
            components: badComponents,
            runner: neverSignState.runner,
          }),
        ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
      }

      const preSignCheckState = createStatefulCodesignRunner({
        bundlePath,
        bundleId: 'com.example.app',
      });
      await expect(
        signMultiComponentAppBundle({
          bundlePath,
          expectedBundleId: 'com.example." or true',
          identity: VALID_DEV_ID,
          components: [{ relativePath: 'Contents/Helpers/example-launcher' }],
          runner: preSignCheckState.runner,
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });
      expect(preSignCheckState.signCalls).toHaveLength(0);

      // Throwing smoke runner wraps as MacosCodesignError('VERIFICATION_FAILED') preserving cause.
      const throwingSmokeBase = createStatefulCodesignRunner({
        bundlePath,
        bundleId: 'com.example.app',
      });
      const smokeBoom = new Error('smoke timed out');
      await expect(
        signMultiComponentAppBundle({
          bundlePath,
          expectedBundleId: 'com.example.app',
          identity: VALID_DEV_ID,
          components: [
            {
              relativePath: 'Contents/Helpers/example-server',
              entitlementsPath: bunEntitlementsPath,
              smoke: { args: ['--version'] },
            },
          ],
          runner: {
            async runCommand(exe, args, opts) {
              if (exe.endsWith('example-server')) throw smokeBoom;
              return throwingSmokeBase.runner.runCommand(exe, args, opts);
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED', cause: smokeBoom });

      // Ensure zero leaked staging directories remain in tmpdir.
      const leftovers = (await readdir(tmpdir())).filter((name) =>
        name.startsWith('stitchkit-codesign-'),
      );
      expect(leftovers).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
