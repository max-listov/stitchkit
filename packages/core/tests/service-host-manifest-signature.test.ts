/**
 * Generic Ed25519 canonical-JSON release manifest signing by `keyId` (ADR 0357):
 * - Arbitrary multi-part release manifests (package + modules + platform + codeSignature)
 * - Key-order / whitespace invariance, PKCS#8 PEM & DER private keys, 2-key rotation
 * - Every named refusal verdict without throwing (`empty-trust-root`, `missing-signature`,
 *   `malformed-signature`, `unknown-key`, `invalid-trust-key`, `non-canonical-json`,
 *   `invalid-signature`)
 * - Strict fail-closed boundaries (`freezeManifestTrustRoot`, hostile getters, revoked Proxy,
 *   non-Ed25519 keys, surrounding PEM junk, trailing base64 bits, own `__proto__`)
 * - Byte-for-byte wire parity and fail-closed alignment with `signCliManifest` / `verifyCliManifest`
 */
import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
  type CliBuildManifest,
  cliManifestSigningPayload,
  signCliManifest,
  verifyCliManifest,
} from '../src/entrypoints/cli';
import { CanonicalJsonError } from '../src/entrypoints/primitives';
import {
  freezeManifestTrustRoot,
  type ManifestSignature,
  ManifestSignatureSchema,
  type ManifestSignatureVerdict,
  type ManifestTrustRoot,
  ManifestTrustRootSchema,
  manifestSigningPayload,
  signManifest,
  verifyManifestSignature,
} from '../src/entrypoints/service-host';

const keyA = generateKeyPairSync('ed25519');
const keyB = generateKeyPairSync('ed25519');
const keyWrong = generateKeyPairSync('ed25519');

function privatePem(key: typeof keyA.privateKey): string {
  return key.export({ format: 'pem', type: 'pkcs8' }).toString();
}

function privateDer(key: typeof keyA.privateKey): Uint8Array {
  return new Uint8Array(key.export({ format: 'der', type: 'pkcs8' }));
}

function publicPem(key: typeof keyA.publicKey): string {
  return key.export({ format: 'pem', type: 'spki' }).toString();
}

function publicRawBase64(key: typeof keyA.publicKey): string {
  return key.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
}

function multiPartManifest() {
  return {
    name: 'speech-engine',
    version: '2.4.0',
    commit: 'b'.repeat(40),
    builtAt: '2026-12-08T12:00:00.000Z',
    platform: { os: 'darwin', arch: 'arm64' },
    codeSignature: { teamId: 'TEAM123456', hardenedRuntime: true },
    package: {
      sha256: '1'.repeat(64),
      size: 42_000_000,
      format: 'tar.zst',
      unpackedSize: 128_000_000,
      files: ['bin/engine', 'lib/libcore.dylib'],
    },
    modules: {
      acoustic: [
        {
          repository: 'org/models-acoustic',
          revision: 'c'.repeat(40),
          path: 'weights/acoustic.bin',
          sha256: '2'.repeat(64),
          size: 80_000_000,
        },
      ],
      vad: [
        {
          repository: 'org/models-vad',
          revision: 'd'.repeat(40),
          path: 'weights/vad.onnx',
          sha256: '3'.repeat(64),
          size: 2_000_000,
        },
      ],
    },
  };
}

describe('stitchkit/service-host — generic Ed25519 manifest signing', () => {
  test('signs and verifies multi-part release manifests across key order, PEM and DER private keys, and 2-key rotation', () => {
    const manifest = multiPartManifest();
    const reordered = {
      modules: { vad: manifest.modules.vad, acoustic: manifest.modules.acoustic },
      package: {
        files: manifest.package.files,
        unpackedSize: manifest.package.unpackedSize,
        format: manifest.package.format,
        size: manifest.package.size,
        sha256: manifest.package.sha256,
      },
      codeSignature: { hardenedRuntime: true, teamId: 'TEAM123456' },
      platform: { arch: 'arm64', os: 'darwin' },
      builtAt: manifest.builtAt,
      commit: manifest.commit,
      version: manifest.version,
      name: manifest.name,
      optionalAbsent: undefined,
    };

    expect(manifestSigningPayload(manifest)).toBe(manifestSigningPayload(reordered));

    const sigPem = signManifest(manifest, {
      keyId: 'release-2026-a',
      privateKey: privatePem(keyA.privateKey),
    });
    const derFull = privateDer(keyA.privateKey);
    // Subarray view with non-zero byteOffset tests Buffer.from(material) slice safety.
    const paddedDer = new Uint8Array(derFull.byteLength + 8);
    paddedDer.set(derFull, 4);
    const derSubarray = paddedDer.subarray(4, 4 + derFull.byteLength);
    const sigDer = signManifest(reordered, {
      keyId: 'release-2026-a',
      privateKey: derSubarray,
    });
    expect(sigDer).toEqual(sigPem);
    expect(ManifestSignatureSchema.parse(sigPem)).toEqual(sigPem);

    // 2-key rotation root: both PEM and raw 32-byte base64 public keys in one trust root.
    const rotationTrust: ManifestTrustRoot = freezeManifestTrustRoot({
      keys: {
        'release-2026-a': publicPem(keyA.publicKey),
        'release-2026-b': publicRawBase64(keyB.publicKey),
      },
    });
    const sigB = signManifest(manifest, {
      keyId: 'release-2026-b',
      privateKey: privatePem(keyB.privateKey),
    });

    expect(
      verifyManifestSignature({
        manifest: reordered,
        signature: sigPem,
        trust: rotationTrust,
      }),
    ).toBe('valid');
    expect(
      verifyManifestSignature({ manifest, signature: sigB, trust: rotationTrust }),
    ).toBe('valid');

    // Unpadded 86-char canonical base64 signature is also accepted.
    const unpaddedSig: ManifestSignature = {
      ...sigB,
      signature: sigB.signature.replace(/=+$/, ''),
    };
    expect(ManifestSignatureSchema.safeParse(unpaddedSig).success).toBe(true);
    expect(
      verifyManifestSignature({ manifest, signature: unpaddedSig, trust: rotationTrust }),
    ).toBe('valid');

    // After rotating key A out, key B still verifies and key A is reported as unknown-key.
    const afterRotation = freezeManifestTrustRoot({
      keys: { 'release-2026-b': publicRawBase64(keyB.publicKey) },
    });
    expect(
      verifyManifestSignature({ manifest, signature: sigB, trust: afterRotation }),
    ).toBe('valid');
    expect(
      verifyManifestSignature({ manifest, signature: sigPem, trust: afterRotation }),
    ).toBe('unknown-key');
  });

  test('returns named verdicts for every refusal mode without throwing', () => {
    const manifest = multiPartManifest();
    const trust: ManifestTrustRoot = {
      keys: { 'release-2026': publicRawBase64(keyA.publicKey) },
    };
    const signature = signManifest(manifest, {
      keyId: 'release-2026',
      privateKey: privatePem(keyA.privateKey),
    });

    const expectVerdict = (
      opts: Parameters<typeof verifyManifestSignature>[0],
      expected: ManifestSignatureVerdict,
    ) => {
      expect(verifyManifestSignature(opts)).toBe(expected);
    };

    // 1. Empty trust root (undefined or strict { keys: {} }) — always fails closed.
    expectVerdict({ manifest, signature, trust: undefined }, 'empty-trust-root');
    expectVerdict({ manifest, signature, trust: { keys: {} } }, 'empty-trust-root');
    expectVerdict(
      { manifest, signature, trust: { keys: Object.create(null) } },
      'empty-trust-root',
    );

    // 2. Invalid trust root / invalid trust key (malformed root, extra key, mixed corrupt key, non-Ed25519, __proto__).
    const ecPem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .publicKey.export({ format: 'pem', type: 'spki' })
      .toString();
    const rsaPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .publicKey.export({ format: 'pem', type: 'spki' })
      .toString();
    const mixedProtoKeys: Record<string, string> = JSON.parse(
      `{"__proto__":${JSON.stringify(publicPem(keyA.publicKey))},"release-2026":${JSON.stringify(publicPem(keyA.publicKey))}}`,
    );
    const badTrusts: unknown[] = [
      null,
      'not-a-root',
      { keys: 'raw-string' },
      { keys: [] },
      { keys: {}, extra: true },
      { keys: { 'release-2026': publicPem(keyA.publicKey) }, extra: true },
      { keys: { 'release-2026': ecPem } },
      { keys: { 'release-2026': rsaPem } },
      { keys: { 'release-2026': publicRawBase64(keyA.publicKey), broken: 'not-a-key' } },
      { keys: { ' release-2026 ': publicPem(keyA.publicKey) } },
      { keys: mixedProtoKeys },
    ];
    for (const badTrust of badTrusts) {
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      expectVerdict({ manifest, signature, trust: badTrust }, 'invalid-trust-key');
    }

    // 3. Missing signature.
    expectVerdict({ manifest, signature: undefined, trust }, 'missing-signature');
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    expectVerdict({ manifest, signature: null, trust }, 'missing-signature');

    // 4. Malformed signature envelope / wrong algorithm / extra fields / unsafe keyId / non-canonical base64.
    const nonCanonicalTrailingBitSig = `${'A'.repeat(85)}B==`;
    const badSignatures: unknown[] = [
      'not-an-object',
      [],
      { algorithm: 'rsa', keyId: 'release-2026', signature: signature.signature },
      { ...signature, extra: true },
      { algorithm: 'ed25519', keyId: '', signature: signature.signature },
      { algorithm: 'ed25519', keyId: ' release-2026 ', signature: signature.signature },
      { algorithm: 'ed25519', keyId: '__proto__', signature: signature.signature },
      { algorithm: 'ed25519', keyId: 'release-2026', signature: 'not-base64!!!' },
      { algorithm: 'ed25519', keyId: 'release-2026', signature: `${'A'.repeat(84)}==` },
      { algorithm: 'ed25519', keyId: 'release-2026', signature: `${'A'.repeat(86)}=` },
      {
        algorithm: 'ed25519',
        keyId: 'release-2026',
        signature: nonCanonicalTrailingBitSig,
      },
    ];
    for (const badSig of badSignatures) {
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      expectVerdict({ manifest, signature: badSig, trust }, 'malformed-signature');
      expect(ManifestSignatureSchema.safeParse(badSig).success).toBe(false);
    }

    // 5. Unknown key id.
    const otherKeyIdSig = signManifest(manifest, {
      keyId: 'other-key',
      privateKey: privatePem(keyB.privateKey),
    });
    expectVerdict({ manifest, signature: otherKeyIdSig, trust }, 'unknown-key');

    // 6. Non-canonical / non-JSON manifest values.
    const cyclic: Record<string, unknown> = { name: 'cycle' };
    cyclic.self = cyclic;
    const withGetter = Object.defineProperty({}, 'name', {
      enumerable: true,
      get() {
        throw new Error('getter must not run');
      },
    });
    const withOwnProto = JSON.parse('{"name":"x","__proto__":{"polluted":true}}');
    const withOwnProtoUndefined = Object.defineProperty({ name: 'x' }, '__proto__', {
      value: undefined,
      enumerable: true,
      configurable: true,
    });
    const sparse = [1];
    sparse[3] = 2;
    const nonCanonicalManifests: unknown[] = [
      null,
      undefined,
      '{"a":1}',
      42,
      ['array-root'],
      { n: Number.NaN },
      { n: Number.POSITIVE_INFINITY },
      { n: -0 },
      { d: new Date('2026-12-08T00:00:00.000Z') },
      { b: BigInt(1) },
      { fn: () => 1 },
      { [Symbol('s')]: 1 },
      { arr: [undefined] },
      { arr: sparse },
      cyclic,
      withGetter,
      withOwnProto,
      withOwnProtoUndefined,
    ];
    for (const badManifest of nonCanonicalManifests) {
      expectVerdict({ manifest: badManifest, signature, trust }, 'non-canonical-json');
      expect(() => manifestSigningPayload(badManifest)).toThrow(CanonicalJsonError);
    }

    // 7. Invalid signature: tampered field, wrong private key under same keyId, or flipped signature bit.
    const tampered = {
      ...manifest,
      package: { ...manifest.package, sha256: 'f'.repeat(64) },
    };
    expectVerdict({ manifest: tampered, signature, trust }, 'invalid-signature');

    const wrongKeySameIdSig = signManifest(manifest, {
      keyId: 'release-2026',
      privateKey: privatePem(keyWrong.privateKey),
    });
    expectVerdict({ manifest, signature: wrongKeySameIdSig, trust }, 'invalid-signature');

    const rawBytes = Buffer.from(signature.signature, 'base64');
    rawBytes[0] = (rawBytes[0] ?? 0) ^ 0x01;
    const flippedSig: ManifestSignature = {
      ...signature,
      signature: rawBytes.toString('base64'),
    };
    expectVerdict({ manifest, signature: flippedSig, trust }, 'invalid-signature');
  });

  test('guards hostile getters and revoked Proxies without throwing and isolates frozen trust roots', () => {
    const manifest = multiPartManifest();
    const signature = signManifest(manifest, {
      keyId: 'k1',
      privateKey: privatePem(keyA.privateKey),
    });

    // Mutating the caller object after freezeManifestTrustRoot cannot alter verification.
    const mutableTrust = { keys: { k1: publicRawBase64(keyA.publicKey) } };
    const frozen = freezeManifestTrustRoot(mutableTrust);
    mutableTrust.keys.k1 = publicRawBase64(keyWrong.publicKey);
    expect(verifyManifestSignature({ manifest, signature, trust: frozen })).toBe('valid');
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.keys)).toBe(true);
    expect(Object.getPrototypeOf(frozen.keys)).toBeNull();

    // Accessor properties on options/trust/signature are rejected without invoking getters.
    let getterCalls = 0;
    const throwingOptionsTrust = Object.defineProperties(
      {},
      {
        trust: {
          enumerable: true,
          get() {
            getterCalls += 1;
            throw new Error('boom');
          },
        },
        signature: { enumerable: true, value: signature },
        manifest: { enumerable: true, value: manifest },
      },
    );
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    expect(verifyManifestSignature(throwingOptionsTrust)).toBe('invalid-trust-key');

    const throwingOptionsSig = Object.defineProperties(
      {},
      {
        trust: { enumerable: true, value: frozen },
        signature: {
          enumerable: true,
          get() {
            getterCalls += 1;
            throw new Error('boom');
          },
        },
        manifest: { enumerable: true, value: manifest },
      },
    );
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    expect(verifyManifestSignature(throwingOptionsSig)).toBe('malformed-signature');

    const throwingOptionsManifest = Object.defineProperties(
      {},
      {
        trust: { enumerable: true, value: frozen },
        signature: { enumerable: true, value: signature },
        manifest: {
          enumerable: true,
          get() {
            getterCalls += 1;
            throw new Error('boom');
          },
        },
      },
    );
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    expect(verifyManifestSignature(throwingOptionsManifest)).toBe('non-canonical-json');
    expect(getterCalls).toBe(0);

    // Revoked Proxy in any slot never throws.
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(
      verifyManifestSignature({
        manifest,
        signature,
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        trust: revoked.proxy,
      }),
    ).toBe('invalid-trust-key');
    expect(
      verifyManifestSignature({
        manifest,
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        signature: revoked.proxy,
        trust: frozen,
      }),
    ).toBe('malformed-signature');
    expect(
      verifyManifestSignature({ manifest: revoked.proxy, signature, trust: frozen }),
    ).toBe('non-canonical-json');
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    expect(verifyManifestSignature(revoked.proxy)).toBe('invalid-trust-key');
  });

  test('signManifest refuses non-Ed25519 keys, surrounding PEM junk, invalid keyIds, and non-canonical documents fail-closed', () => {
    const manifest = multiPartManifest();
    const rsaPriv = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ format: 'pem', type: 'pkcs8' })
      .toString();
    const ecPriv = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .privateKey.export({ format: 'pem', type: 'pkcs8' })
      .toString();
    const validPriv = privatePem(keyA.privateKey);

    expect(() => signManifest(manifest, { keyId: '', privateKey: validPriv })).toThrow(
      TypeError,
    );
    expect(() =>
      signManifest(manifest, { keyId: ' k1 ', privateKey: validPriv }),
    ).toThrow(TypeError);
    expect(() =>
      signManifest(manifest, { keyId: '__proto__', privateKey: validPriv }),
    ).toThrow(TypeError);
    expect(() => signManifest(manifest, { keyId: 'k1', privateKey: '' })).toThrow(
      TypeError,
    );
    expect(() =>
      signManifest(manifest, { keyId: 'k1', privateKey: new Uint8Array(0) }),
    ).toThrow(TypeError);
    expect(() => signManifest(manifest, { keyId: 'k1', privateKey: rsaPriv })).toThrow(
      TypeError,
    );
    expect(() => signManifest(manifest, { keyId: 'k1', privateKey: ecPriv })).toThrow(
      TypeError,
    );
    expect(() =>
      signManifest(manifest, { keyId: 'k1', privateKey: publicPem(keyA.publicKey) }),
    ).toThrow(TypeError);
    expect(() =>
      signManifest(manifest, { keyId: 'k1', privateKey: `junk\n${validPriv}\njunk` }),
    ).toThrow(TypeError);
    expect(() =>
      signManifest({ bad: -0 }, { keyId: 'k1', privateKey: validPriv }),
    ).toThrow(CanonicalJsonError);
    expect(ManifestTrustRootSchema.safeParse({ keys: {} }).success).toBe(false);
  });

  test('unifies stitchkit/cli signing byte-for-byte without changing existing CLI verdicts or throwing on malformed manifests', () => {
    const cliManifest: CliBuildManifest = {
      name: 'demo-cli',
      version: '1.2.3',
      commit: 'a'.repeat(40),
      builtAt: '2026-12-08T00:00:00.000Z',
      assets: [
        {
          platform: 'darwin',
          arch: 'arm64',
          url: 'https://releases.example.invalid/demo-cli-darwin-arm64.gz',
          compression: 'gzip',
          size: 12345,
          sha256: '4'.repeat(64),
        },
      ],
    };
    const projected = {
      name: cliManifest.name,
      version: cliManifest.version,
      commit: cliManifest.commit,
      builtAt: cliManifest.builtAt,
      assets: [
        {
          platform: 'darwin',
          arch: 'arm64',
          compression: 'gzip',
          size: 12345,
          sha256: '4'.repeat(64),
        },
      ],
    };

    expect(cliManifestSigningPayload(cliManifest)).toBe(
      manifestSigningPayload(projected),
    );

    const cliSig = signCliManifest(cliManifest, {
      keyId: 'cli-2026',
      privateKey: privatePem(keyA.privateKey),
    });
    const genericSig = signManifest(projected, {
      keyId: 'cli-2026',
      privateKey: privatePem(keyA.privateKey),
    });
    expect(cliSig).toEqual(genericSig);

    const trust: ManifestTrustRoot = {
      keys: { 'cli-2026': publicRawBase64(keyA.publicKey) },
    };
    expect(verifyCliManifest(cliManifest, cliSig, trust)).toBe('valid');
    expect(verifyCliManifest(cliManifest, cliSig, { keys: {} })).toBe('unenforced');
    expect(verifyCliManifest(cliManifest, cliSig, undefined)).toBe('unenforced');
    // Malformed trust root with extra field must fail closed ('invalid'), never 'unenforced'.
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    expect(verifyCliManifest(cliManifest, cliSig, { keys: {}, extra: true })).toBe(
      'invalid',
    );
    // Malformed runtime manifest must never throw.
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    expect(verifyCliManifest(null, cliSig, trust)).toBe('invalid');
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    expect(verifyCliManifest(null, undefined, trust)).toBe('missing');

    // Regression: verifyCliManifest does not touch manifest before Steps 1-4 (no fail-open getter TOCTOU)
    // and rejects getters / prototype-inherited fields without invoking them.
    let cliGetterCalls = 0;
    const mutableCliTrust = { keys: { 'cli-2026': publicRawBase64(keyA.publicKey) } };
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    const hostileCliManifest: CliBuildManifest = Object.defineProperties(
      {
        version: cliManifest.version,
        commit: cliManifest.commit,
        builtAt: cliManifest.builtAt,
        assets: cliManifest.assets,
      },
      {
        name: {
          enumerable: true,
          get() {
            cliGetterCalls += 1;
            Reflect.deleteProperty(mutableCliTrust.keys, 'cli-2026');
            return cliManifest.name;
          },
        },
      },
    );
    expect(verifyCliManifest(hostileCliManifest, cliSig, mutableCliTrust)).toBe(
      'invalid',
    );
    expect(verifyCliManifest(hostileCliManifest, undefined, mutableCliTrust)).toBe(
      'missing',
    );
    expect(
      verifyCliManifest(
        hostileCliManifest,
        { ...cliSig, keyId: 'other-key' },
        mutableCliTrust,
      ),
    ).toBe('unknown-key');
    expect(verifyCliManifest(hostileCliManifest, cliSig, { keys: {} })).toBe(
      'unenforced',
    );
    expect(cliGetterCalls).toBe(0);
    expect(mutableCliTrust.keys['cli-2026']).toBe(publicRawBase64(keyA.publicKey));

    const protoInheritedManifest: CliBuildManifest = Object.create(cliManifest);
    expect(verifyCliManifest(protoInheritedManifest, cliSig, trust)).toBe('invalid');
  });

  test('classifies per-step options Proxy throws, guards signManifest keyId TOCTOU, rejects getters inside trust/signature, and enforces bounds and DER key types', () => {
    const manifest = multiPartManifest();
    const frozen = freezeManifestTrustRoot({
      keys: { k1: publicRawBase64(keyA.publicKey) },
    });
    const sig = signManifest(manifest, {
      keyId: 'k1',
      privateKey: privatePem(keyA.privateKey),
    });

    // Regression: options Proxy throwing on signature or manifest reports that step's verdict (not invalid-trust-key).
    const throwingSigOptions = new Proxy(
      { trust: frozen, signature: sig, manifest },
      {
        getOwnPropertyDescriptor(target, prop) {
          if (prop === 'signature') throw new Error('sig trap');
          return Object.getOwnPropertyDescriptor(target, prop);
        },
      },
    );
    expect(verifyManifestSignature(throwingSigOptions)).toBe('malformed-signature');

    const throwingManifestOptions = new Proxy(
      { trust: frozen, signature: sig, manifest },
      {
        getOwnPropertyDescriptor(target, prop) {
          if (prop === 'manifest') throw new Error('manifest trap');
          return Object.getOwnPropertyDescriptor(target, prop);
        },
      },
    );
    expect(verifyManifestSignature(throwingManifestOptions)).toBe('non-canonical-json');

    // Regression: signManifest rejects getter on options.keyId (prevents TOCTOU returning '__proto__').
    let keyIdReads = 0;
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    const toctouOptions: Parameters<typeof signManifest>[1] = Object.defineProperties(
      { privateKey: privatePem(keyA.privateKey) },
      {
        keyId: {
          enumerable: true,
          get() {
            keyIdReads += 1;
            return keyIdReads < 3 ? 'k1' : '__proto__';
          },
        },
      },
    );
    expect(() => signManifest(manifest, toctouOptions)).toThrow(TypeError);
    expect(keyIdReads).toBe(0);

    // Getters inside trust, trust.keys, and signature are rejected without invocation.
    let nestedGetterCalls = 0;
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    const trustGetter: ManifestTrustRoot = Object.defineProperty({}, 'keys', {
      enumerable: true,
      get() {
        nestedGetterCalls += 1;
        return { k1: publicRawBase64(keyA.publicKey) };
      },
    });
    expect(
      verifyManifestSignature({ manifest, signature: sig, trust: trustGetter }),
    ).toBe('invalid-trust-key');
    const trustKeyGetter: ManifestTrustRoot = {
      keys: Object.defineProperty({}, 'k1', {
        enumerable: true,
        get() {
          nestedGetterCalls += 1;
          return publicRawBase64(keyA.publicKey);
        },
      }),
    };
    expect(
      verifyManifestSignature({ manifest, signature: sig, trust: trustKeyGetter }),
    ).toBe('invalid-trust-key');
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    const sigGetter: ManifestSignature = Object.defineProperties(
      { algorithm: 'ed25519', keyId: 'k1' },
      {
        signature: {
          enumerable: true,
          get() {
            nestedGetterCalls += 1;
            return sig.signature;
          },
        },
      },
    );
    expect(
      verifyManifestSignature({ manifest, signature: sigGetter, trust: frozen }),
    ).toBe('malformed-signature');
    expect(nestedGetterCalls).toBe(0);

    // Multi-failure precedence: Step 1 > Step 2 > Step 3 > Step 4 > Step 5.
    expect(
      verifyManifestSignature({
        manifest: { bad: Number.NaN },
        signature: undefined,
        trust: { keys: { k1: 'bad' } },
      }),
    ).toBe('invalid-trust-key');
    expect(
      verifyManifestSignature({
        manifest: { bad: Number.NaN },
        signature: { algorithm: 'ed25519', keyId: 'unknown', signature: 'not-base64' },
        trust: frozen,
      }),
    ).toBe('malformed-signature');
    expect(
      verifyManifestSignature({
        manifest: { bad: Number.NaN },
        signature: signManifest(manifest, {
          keyId: 'other',
          privateKey: privatePem(keyB.privateKey),
        }),
        trust: frozen,
      }),
    ).toBe('unknown-key');

    // Canonical depth limit (> 100) rejected with CanonicalJsonError('depth') / 'non-canonical-json'.
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 105; i += 1) deep = { child: deep };
    expect(
      verifyManifestSignature({ manifest: deep, signature: sig, trust: frozen }),
    ).toBe('non-canonical-json');
    let depthError: unknown;
    try {
      manifestSigningPayload(deep);
    } catch (err) {
      depthError = err;
    }
    expect(depthError).toBeInstanceOf(CanonicalJsonError);
    if (depthError instanceof CanonicalJsonError) {
      expect(depthError.reason).toBe('depth');
    }

    // Non-Ed25519 PKCS#8 DER private keys (X25519, EC, RSA) are rejected fail-closed.
    for (const badDer of [
      new Uint8Array(
        generateKeyPairSync('x25519').privateKey.export({ format: 'der', type: 'pkcs8' }),
      ),
      new Uint8Array(
        generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({
          format: 'der',
          type: 'pkcs8',
        }),
      ),
      new Uint8Array(
        generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
          format: 'der',
          type: 'pkcs8',
        }),
      ),
    ]) {
      expect(() => signManifest(manifest, { keyId: 'k1', privateKey: badDer })).toThrow(
        TypeError,
      );
    }
  });
});
