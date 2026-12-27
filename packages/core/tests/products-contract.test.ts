/** The release contract of the products, as a release script writes it and a reader takes it. */
import { describe, expect, test } from 'bun:test';
import {
  PRODUCT_RELEASE_SCHEMA,
  ProductBriefStatusSchema,
  ProductDescriptionSchema,
  ProductInstallReportSchema,
  ProductReleaseManifestSchema,
  ProductVersionSchema,
  parseProductReleaseSums,
  productCommand,
  splitProductReleaseSignatures,
} from '../src/entrypoints/products';

const SHA = 'a'.repeat(64);
const asset = (name: string, extra: object = {}) => ({
  name,
  platform: 'any',
  arch: 'any',
  kind: 'package',
  sha256: SHA,
  bytes: 1,
  ...extra,
});
const manifest = (extra: object = {}) => ({
  schema: PRODUCT_RELEASE_SCHEMA,
  tool: 'demo',
  version: '1.2.0',
  builtAt: '2026-12-22T16:00:00Z',
  requires: [{ tool: 'bun', version: '1.4.0' }],
  assets: [asset('demo.tgz'), asset('install.sh', { kind: 'installer' })],
  ...extra,
});
const status = (extra: object = {}) => ({
  tool: 'demo',
  version: '1.2.0',
  configured: true,
  daemonState: 'running',
  update: null,
  ...extra,
});

describe('release manifest', () => {
  test('keeps the fields a product adds, at every level', () => {
    const read = ProductReleaseManifestSchema.parse(
      manifest({
        notes: 'x',
        assets: [asset('install.sh', { role: 'installer' })],
        requires: [{ tool: 'bun', version: '1.4.0', why: 'runtime' }],
      }),
    );
    expect(read).toMatchObject({
      notes: 'x',
      assets: [{ role: 'installer' }],
      requires: [{ why: 'runtime' }],
    });
  });

  test('a platform nobody knows yet does not make the release unreadable', () => {
    const read = ProductReleaseManifestSchema.safeParse(
      manifest({
        assets: [asset('install.sh'), asset('demo.exe', { platform: 'win32' })],
      }),
    );
    expect(read.success).toBe(true);
  });

  test.each([
    ['another edition', { schema: 'stitch-release/2' }, 'schema'],
    ['a version with a "v"', { version: 'v1.2.0' }, 'version'],
    ['a version with a leading zero', { version: '1.02.0' }, 'version'],
    ['no installer', { assets: [asset('demo.tgz')] }, 'assets'],
    [
      'a file listed twice',
      { assets: [asset('install.sh'), asset('install.sh')] },
      'assets',
    ],
    [
      'a manifest listing itself',
      { assets: [asset('install.sh'), asset('manifest.json')] },
      'assets',
    ],
    [
      'a name that leaves the folder',
      { assets: [asset('install.sh'), asset('../x')] },
      'assets',
    ],
    [
      'a product requiring itself',
      { requires: [{ tool: 'demo', version: '1.0.0' }] },
      'requires',
    ],
    [
      'a requirement repeated',
      {
        requires: [
          { tool: 'bun', version: '1.0.0' },
          { tool: 'bun', version: '1.1.0' },
        ],
      },
      'requires',
    ],
    ['no list of requirements', { requires: undefined }, 'requires'],
  ])('refuses %s', (_, extra, path) => {
    const read = ProductReleaseManifestSchema.safeParse(manifest(extra));
    expect(read.success).toBe(false);
    expect(read.error?.issues[0]?.path[0]).toBe(path);
  });

  test('takes a prerelease and build metadata', () => {
    expect(ProductVersionSchema.parse('1.2.0-rc.1')).toBe('1.2.0-rc.1');
    expect(ProductVersionSchema.parse('1.2.0+build.7')).toBe('1.2.0+build.7');
  });
});

describe('checksums', () => {
  test('reads what sha256sum writes', () => {
    const sums = parseProductReleaseSums(`${SHA}  install.sh\n${SHA} *demo.tgz\n`);
    expect([...sums.keys()]).toEqual(['install.sh', 'demo.tgz']);
  });

  test.each([
    ['a line of another form', 'nothing here\n'],
    ['a path', `${SHA}  dist/install.sh\n`],
    ['a name listed twice', `${SHA}  install.sh\n${SHA}  install.sh\n`],
  ])('refuses %s instead of skipping it', (_, text) => {
    expect(() => parseProductReleaseSums(text)).toThrow('SHA256SUMS');
  });
});

describe('installer report', () => {
  const report = (action: string, fromVersion: string | null, toVersion = '1.2.0') =>
    ProductInstallReportSchema.safeParse({ tool: 'demo', action, fromVersion, toVersion })
      .success;

  test('the action and the two versions agree', () => {
    expect(report('installed', null)).toBe(true);
    expect(report('updated', '1.1.0')).toBe(true);
    expect(report('noop', '1.2.0')).toBe(true);
    expect(report('installed', '1.1.0')).toBe(false);
    expect(report('updated', '1.2.0')).toBe(false);
    expect(report('updated', null)).toBe(false);
    expect(report('noop', '1.1.0')).toBe(false);
    expect(report('returned', '1.3.0')).toBe(true);
    expect(report('returned', '1.2.0')).toBe(false);
    expect(report('returned', null)).toBe(false);
  });
});

describe('brief status', () => {
  test('keeps the product own fields and takes a limit with its reason', () => {
    const read = ProductBriefStatusSchema.parse(
      status({
        prefix: 'x',
        daemonVersion: '1.1.0',
        update: { maxVersion: '1.2.0', reason: 'the broker runs 1.2.0' },
      }),
    );
    expect(read).toMatchObject({ prefix: 'x', update: { maxVersion: '1.2.0' } });
  });

  test('a missing limit is not "no limit"', () => {
    expect(
      ProductBriefStatusSchema.safeParse(status({ update: undefined })).success,
    ).toBe(false);
  });
});

describe('signatures', () => {
  test('one, or two while the key changes', () => {
    expect(splitProductReleaseSignatures(new Uint8Array(64))).toHaveLength(1);
    const two = splitProductReleaseSignatures(
      Uint8Array.from({ length: 128 }, (_, index) => (index < 64 ? 1 : 2)),
    );
    expect(two.map((signature) => [signature.byteLength, signature[0]])).toEqual([
      [64, 1],
      [64, 2],
    ]);
  });

  test.each([0, 63, 65, 192])('refuses %d bytes', (length) => {
    expect(() => splitProductReleaseSignatures(new Uint8Array(length))).toThrow(
      `${length} bytes`,
    );
  });
});

describe('product description', () => {
  const description = {
    id: 'demo',
    label: 'Demo',
    repository: 'example/demo',
    command: 'demo',
    publicKeys: { 'demo-2026': 'PEM' },
  };

  test('takes a command by name and by path, and a field from a newer edition', () => {
    for (const command of [
      'demo',
      '~/.local/bin/demo',
      '/Applications/Demo App.app/demo',
    ])
      expect(
        ProductDescriptionSchema.safeParse({ ...description, command }).success,
      ).toBe(true);
    expect(ProductDescriptionSchema.safeParse({ ...description, later: 1 }).success).toBe(
      true,
    );
  });

  test('has one command for every system, or one for each', () => {
    const command = { darwin: 'democtl', linux: '~/.local/bin/demo-agent' };
    const product = ProductDescriptionSchema.parse({ ...description, command });
    expect(productCommand(product, 'darwin')).toBe('democtl');
    expect(productCommand(product, 'linux')).toBe('~/.local/bin/demo-agent');
    expect(productCommand({ command: 'demo' }, 'linux')).toBe('demo');
  });

  test.each([
    ['a command for one system alone', { command: { darwin: 'democtl' } }],
    ['a system nobody installs on', { command: { darwin: 'a', linux: 'b', win32: 'c' } }],
    ['a script for one system', { command: { darwin: 'democtl', linux: '$(id)' } }],
    ['a command with an argument', { command: 'demo status' }],
    ['a command that is a script', { command: '$(id)' }],
    ['a relative path', { command: './demo' }],
    ['a repository that leaves its owner', { repository: 'example/../other' }],
    ['no key', { publicKeys: {} }],
  ])('refuses %s', (_, extra) => {
    expect(ProductDescriptionSchema.safeParse({ ...description, ...extra }).success).toBe(
      false,
    );
  });
});
