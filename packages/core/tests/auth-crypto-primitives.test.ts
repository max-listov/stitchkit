import { describe, expect, test } from 'bun:test';
import { createCipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import {
  defineOpaqueToken,
  definePrefixedApiKey,
} from '../src/server/security/opaque-tokens';
import { createPasswordHasher } from '../src/server/security/password-hasher';
import {
  createSecretCipher,
  SecretCipherError,
} from '../src/server/security/secret-cipher';
import { instanceOf } from './support/narrow';

const SECRET_A = 'a'.repeat(32);
const SECRET_B = 'b'.repeat(32);

describe('opaque tokens and prefixed API keys', () => {
  test('generates 256-bit tokens, validates format before storage, and verifies domain-separated digests', () => {
    const tokenSpec = defineOpaqueToken({
      bytes: 32,
      digest: 'sha256',
      context: 'session-token',
      previewLength: 6,
    });
    const issued = tokenSpec.generate();
    expect(tokenSpec.isWellFormed(issued.raw)).toBe(true);
    expect(issued.hash).toHaveLength(64);
    expect(issued.preview).toHaveLength(6);
    expect(tokenSpec.preview(issued.raw)).toBe(issued.preview);
    expect(tokenSpec.verifyDigest(issued.raw, issued.hash)).toBe(true);
    expect(tokenSpec.verifyDigest(issued.raw, issued.hash, 'other-context')).toBe(false);
    expect(tokenSpec.verifyDigest(`${issued.raw}x`, issued.hash)).toBe(false);
    expect(tokenSpec.isWellFormed('too-short')).toBe(false);

    const sha384Spec = defineOpaqueToken({ bytes: 48, digest: 'sha384' });
    const issued384 = sha384Spec.generate();
    expect(issued384.hash).toHaveLength(96);
    expect(sha384Spec.verifyDigest(issued384.raw, issued384.hash)).toBe(true);
    expect(sha384Spec.verifyDigest(issued384.raw, '0'.repeat(96))).toBe(false);
  });

  test('a token accepted once may have 16 bytes, and no other token and no API key may', () => {
    const code = defineOpaqueToken({ use: 'once' });
    const issued = code.generate();
    expect(code.bytes).toBe(16);
    expect(issued.raw).toHaveLength(22);
    expect(code.verifyDigest(issued.raw, issued.hash)).toBe(true);
    expect(code.verifyDigest(code.generate().raw, issued.hash)).toBe(false);
    expect(defineOpaqueToken({ use: 'once', bytes: 24 }).generate().raw).toHaveLength(32);
    expect(() => defineOpaqueToken({ use: 'once', bytes: 15 })).toThrow('between 16 and');
    expect(() => defineOpaqueToken({ use: 'repeated', bytes: 16 })).toThrow(
      'between 32 and',
    );
    // @ts-expect-error -- not a use there is
    expect(() => defineOpaqueToken({ use: 'twice' })).toThrow(TypeError);
    // @ts-expect-error -- an API key is presented again and again
    expect(() => definePrefixedApiKey({ prefix: 'ak_', use: 'once', bytes: 16 })).toThrow(
      RangeError,
    );
  });

  test('definePrefixedApiKey enforces mandatory prefix, entropy floor >= 32 bytes, and bounded preview', () => {
    expect(() => defineOpaqueToken({ bytes: 16 })).toThrow(RangeError);
    expect(() => defineOpaqueToken({ bytes: 31 })).toThrow(RangeError);
    expect(() => defineOpaqueToken({ previewLength: 9 })).toThrow(RangeError);
    expect(() => definePrefixedApiKey({ prefix: 'x' })).toThrow(TypeError);
    expect(() => definePrefixedApiKey({ prefix: 'bad prefix!' })).toThrow(TypeError);

    const keySpec = definePrefixedApiKey({
      prefix: 'ak_',
      bytes: 32,
      previewLength: 8,
      context: 'api-key',
    });
    const issued = keySpec.generate();
    expect(issued.raw.startsWith('ak_')).toBe(true);
    expect(issued.prefix).toBe('ak_');
    expect(issued.preview).toBe(issued.raw.slice(0, 3 + 8));
    expect(keySpec.isWellFormed(issued.raw)).toBe(true);
    expect(keySpec.isWellFormed(issued.raw.replace('ak_', 'bk_'))).toBe(false);
    expect(keySpec.verifyDigest(issued.raw, issued.hash)).toBe(true);
  });
});

describe('createPasswordHasher', () => {
  test('hashes and verifies with Argon2id on Bun, enforces maxLength, and flags needsRehash on parameter upgrade', async () => {
    const hasher = createPasswordHasher({
      algorithm: 'auto',
      maxLength: 64,
      argon2: { memoryCost: 4_096, timeCost: 1 },
    });
    expect(hasher.algorithm).toBe('argon2id');
    const hashed = await hasher.hash('correct-horse-battery');
    expect(hashed.startsWith('$argon2id$')).toBe(true);
    expect(await hasher.verify('correct-horse-battery', hashed)).toBe(true);
    expect(await hasher.verify('wrong-password', hashed)).toBe(false);
    expect(hasher.needsRehash(hashed)).toBe(false);

    const oversized = 'x'.repeat(65);
    await expect(hasher.hash(oversized)).rejects.toThrow(RangeError);
    expect(await hasher.verify(oversized, hashed)).toBe(false);

    const stronger = createPasswordHasher({
      algorithm: 'argon2id',
      argon2: { memoryCost: 19_456, timeCost: 2 },
    });
    expect(stronger.needsRehash(hashed)).toBe(true);
    expect(await stronger.verify('correct-horse-battery', hashed)).toBe(true);

    // Stronger hashes (e.g. Bun default m=65536) must NOT be downgraded by needsRehash().
    const highMemHasher = createPasswordHasher({
      algorithm: 'argon2id',
      argon2: { memoryCost: 65_536, timeCost: 2 },
    });
    const highMemHash = await highMemHasher.hash('stronger-secret');
    expect(stronger.needsRehash(highMemHash)).toBe(false);
    expect(await stronger.verify('stronger-secret', highMemHash)).toBe(true);
  });

  test('supports self-describing async scrypt including N=32768 without Node maxmem failure and bounds untrusted hashes', async () => {
    const scryptHasher = createPasswordHasher({
      algorithm: 'scrypt',
      scrypt: { N: 32_768, r: 8, p: 1, keyLen: 32, saltBytes: 16 },
    });
    expect(scryptHasher.algorithm).toBe('scrypt');
    const hashed = await scryptHasher.hash('node-safe-secret');
    expect(hashed.startsWith('$scrypt$N=32768,r=8,p=1$')).toBe(true);
    expect(await scryptHasher.verify('node-safe-secret', hashed)).toBe(true);
    expect(await scryptHasher.verify('other', hashed)).toBe(false);
    expect(scryptHasher.needsRehash(hashed)).toBe(false);

    // Reject forged DoS scrypt and argon2id parameters on verify without crashing or stalling.
    const maliciousScrypt =
      '$scrypt$N=16777216,r=8,p=99$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    expect(await scryptHasher.verify('node-safe-secret', maliciousScrypt)).toBe(false);
    const maliciousArgon =
      '$argon2id$v=19$m=999999999,t=99,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    expect(await scryptHasher.verify('node-safe-secret', maliciousArgon)).toBe(false);

    // Cross-runtime: Argon2id hasher on Bun still verifies $scrypt$ hashes and flags needsRehash.
    const autoHasher = createPasswordHasher({
      algorithm: 'auto',
      argon2: { memoryCost: 4_096, timeCost: 1 },
    });
    expect(await autoHasher.verify('node-safe-secret', hashed)).toBe(true);
    expect(autoHasher.needsRehash(hashed)).toBe(true);
    expect(await autoHasher.verify('node-safe-secret', maliciousArgon)).toBe(false);
  });

  test('verifyOrDummy runs real KDF work on missing hash and always returns false; legacyVerifiers support lazy upgrade', async () => {
    const legacyTag = 'legacy:';
    const hasher = createPasswordHasher({
      algorithm: 'scrypt',
      scrypt: { N: 16_384, r: 8, p: 1 },
      legacyVerifiers: [
        {
          name: 'legacy-hmac',
          matches: (stored) => stored.startsWith(legacyTag),
          verify: (plain, stored) =>
            stored ===
            `${legacyTag}${createHmac('sha256', SECRET_A).update(plain).digest('hex')}`,
        },
      ],
    });

    // Warm up dummy hash cache, then prove subsequent verifyOrDummy executes a real scrypt KDF
    // for missing, empty, AND malformed/unrecognized stored hashes (no timing oracle).
    expect(await hasher.verifyOrDummy('warmup', null)).toBe(false);
    const t0 = performance.now();
    expect(await hasher.verifyOrDummy('any-password', null)).toBe(false);
    expect(await hasher.verifyOrDummy('any-password', undefined)).toBe(false);
    expect(await hasher.verifyOrDummy('any-password', '')).toBe(false);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeGreaterThanOrEqual(5);

    const tCorrupt = performance.now();
    expect(await hasher.verifyOrDummy('any-password', 'unrecognized-corrupt-hash')).toBe(
      false,
    );
    expect(
      await hasher.verifyOrDummy(
        'any-password',
        '$scrypt$N=16777216,r=8,p=99$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      ),
    ).toBe(false);
    expect(performance.now() - tCorrupt).toBeGreaterThanOrEqual(5);

    // Stronger scrypt hashes are never downgraded by needsRehash().
    const strongScrypt = createPasswordHasher({
      algorithm: 'scrypt',
      scrypt: { N: 32_768, r: 8, p: 1 },
    });
    const strongScryptHash = await strongScrypt.hash('strong-scrypt');
    expect(hasher.needsRehash(strongScryptHash)).toBe(false);

    const legacyHash = `${legacyTag}${createHmac('sha256', SECRET_A).update('old-pass').digest('hex')}`;
    expect(await hasher.verifyOrDummy('old-pass', legacyHash)).toBe(true);
    expect(await hasher.verifyOrDummy('wrong-pass', legacyHash)).toBe(false);
    expect(hasher.needsRehash(legacyHash)).toBe(true);
  });
});

describe('createSecretCipher', () => {
  test('seals and opens UTF-8 and empty plaintext, binds version/kid/context in AAD, and supports key rotation', () => {
    const v1Cipher = createSecretCipher({
      secret: SECRET_A,
      keyId: 'k1',
      context: 'peer-credentials',
    });

    const sealed = v1Cipher.seal('top-secret-token-🚀');
    expect(sealed.startsWith('v1:k1:')).toBe(true);
    expect(v1Cipher.open(sealed)).toBe('top-secret-token-🚀');
    expect(v1Cipher.needsReseal(sealed)).toBe(false);

    const emptySealed = v1Cipher.seal('');
    expect(v1Cipher.open(emptySealed)).toBe('');

    // Fresh IV on every seal.
    expect(v1Cipher.seal('same')).not.toBe(v1Cipher.seal('same'));

    // Tamper version, kid, tag, ciphertext, or wrong context must fail closed with exact codes.
    const expectCipherError = (fn: () => unknown, code: SecretCipherError['code']) => {
      try {
        fn();
        throw new Error(`expected SecretCipherError(${code})`);
      } catch (err) {
        expect(err).toBeInstanceOf(SecretCipherError);
        expect(instanceOf(err, SecretCipherError).code).toBe(code);
      }
    };
    const parts = sealed.split(':');
    expectCipherError(
      () => v1Cipher.open(['v2', ...parts.slice(1)].join(':')),
      'MALFORMED',
    );
    expectCipherError(
      () => v1Cipher.open([parts[0], 'k9', ...parts.slice(2)].join(':')),
      'UNKNOWN_KEY',
    );
    const flippedCt = `${parts[4]?.slice(0, -1)}${parts[4]?.endsWith('A') ? 'B' : 'A'}`;
    expectCipherError(
      () => v1Cipher.open([...parts.slice(0, 4), flippedCt].join(':')),
      'DECRYPTION_FAILED',
    );

    // Direct AAD proof: craft a valid AES-256-GCM envelope with the exact derived key
    // and NO AAD (or wrong AAD); open() MUST fail with DECRYPT_FAILED (fails if setAAD is deleted).
    const derivedKey = new Uint8Array(
      hkdfSync(
        'sha256',
        new TextEncoder().encode(SECRET_A),
        new Uint8Array(0),
        new TextEncoder().encode('stitchkit/secret-cipher/v1\0peer-credentials\0k1'),
        32,
      ),
    );
    const iv = randomBytes(12);
    const rawCipher = createCipheriv('aes-256-gcm', derivedKey, iv, {
      authTagLength: 16,
    });
    const rawCt = Buffer.concat([
      rawCipher.update('forged-no-aad', 'utf8'),
      rawCipher.final(),
    ]);
    const rawTag = rawCipher.getAuthTag();
    const noAadEnvelope = `v1:k1:${iv.toString('base64url')}:${rawTag.toString('base64url')}:${rawCt.toString('base64url')}`;
    expectCipherError(() => v1Cipher.open(noAadEnvelope), 'DECRYPTION_FAILED');

    const wrongContextCipher = createSecretCipher({
      secret: SECRET_A,
      keyId: 'k1',
      context: 'other-context',
    });
    expectCipherError(() => wrongContextCipher.open(sealed), 'DECRYPTION_FAILED');

    // Truncated IV (8 bytes) and truncated tag (8 bytes) must fail with MALFORMED.
    const shortIv = randomBytes(8).toString('base64url');
    const shortTag = randomBytes(8).toString('base64url');
    expectCipherError(
      () => v1Cipher.open(`v1:k1:${shortIv}:${parts[3]}:${parts[4]}`),
      'MALFORMED',
    );
    expectCipherError(
      () => v1Cipher.open(`v1:k1:${parts[2]}:${shortTag}:${parts[4]}`),
      'MALFORMED',
    );

    // Zero-downtime rotation: k2 opens k1 envelopes and marks needsReseal(true).
    const rotatedCipher = createSecretCipher({
      secret: SECRET_B,
      keyId: 'k2',
      context: 'peer-credentials',
      previousKeys: [{ keyId: 'k1', secret: SECRET_A }],
    });
    expect(rotatedCipher.open(sealed)).toBe('top-secret-token-🚀');
    expect(rotatedCipher.needsReseal(sealed)).toBe(true);

    const resealed = rotatedCipher.seal(rotatedCipher.open(sealed));
    expect(resealed.startsWith('v1:k2:')).toBe(true);
    expect(rotatedCipher.needsReseal(resealed)).toBe(false);
    expect(rotatedCipher.open(resealed)).toBe('top-secret-token-🚀');

    // Per-call AAD binds row/record metadata without constructing a cipher per row,
    // works across key rotation, supports string and Uint8Array, and separates undefined from ''.
    const rowSealed = v1Cipher.seal('row-secret', { aad: 'tenant:t1:row:42' });
    expect(v1Cipher.open(rowSealed, { aad: 'tenant:t1:row:42' })).toBe('row-secret');
    expect(rotatedCipher.open(rowSealed, { aad: 'tenant:t1:row:42' })).toBe('row-secret');
    expectCipherError(() => v1Cipher.open(rowSealed), 'DECRYPTION_FAILED');
    expectCipherError(
      () => v1Cipher.open(rowSealed, { aad: 'tenant:t1:row:43' }),
      'DECRYPTION_FAILED',
    );
    expectCipherError(() => v1Cipher.open(rowSealed, { aad: '' }), 'DECRYPTION_FAILED');

    // No ambiguity between omitted AAD and empty-string AAD.
    expectCipherError(() => v1Cipher.open(sealed, { aad: '' }), 'DECRYPTION_FAILED');
    const emptyAadSealed = v1Cipher.seal('empty-aad', { aad: '' });
    expect(v1Cipher.open(emptyAadSealed, { aad: '' })).toBe('empty-aad');
    expectCipherError(() => v1Cipher.open(emptyAadSealed), 'DECRYPTION_FAILED');

    const binaryAad = new Uint8Array([1, 2, 3, 4]);
    const binSealed = v1Cipher.seal('bin-aad', { aad: binaryAad });
    expect(v1Cipher.open(binSealed, { aad: new Uint8Array([1, 2, 3, 4]) })).toBe(
      'bin-aad',
    );
    expectCipherError(
      () => v1Cipher.open(binSealed, { aad: new Uint8Array([1, 2, 3, 5]) }),
      'DECRYPTION_FAILED',
    );
  });

  test('rejects weak master secrets, bad keyIds, duplicate keyIds, and truncated tags', () => {
    expect(() => createSecretCipher({ secret: 'too-short', context: 'c' })).toThrow(
      RangeError,
    );
    expect(() => createSecretCipher({ secret: ' '.repeat(40), context: 'c' })).toThrow(
      TypeError,
    );
    expect(() =>
      createSecretCipher({ secret: SECRET_A, keyId: 'bad:kid', context: 'c' }),
    ).toThrow(TypeError);
    expect(() =>
      createSecretCipher({
        secret: SECRET_A,
        keyId: 'k1',
        context: 'c',
        previousKeys: [{ keyId: 'k1', secret: SECRET_B }],
      }),
    ).toThrow();
  });
});
