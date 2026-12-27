/**
 * Whether a Darwin module is signed the way Apple asks of a program that it notarizes, read from its bytes, so
 * that the check runs on Linux too. It does not prove the signature: `codesign --verify` on a Mac does.
 */
const MACH_O_64 = 0xfeedfacf;
const LC_CODE_SIGNATURE = 0x1d;
const EMBEDDED_SIGNATURE = 0xfade0cc0;
const SIGNED_MESSAGE = 0xfade0b01;
/** `id-aa-timeStampToken`, 1.2.840.113549.1.9.16.2.14: the time that Apple's service confirmed. */
const TIMESTAMP = Buffer.from('060b2a864886f70d010910020e', 'hex');

/** The signature as it stands in the file; undefined: there is none. */
function signatureOf(module: Buffer): Buffer | undefined {
  if (module.length < 32 || module.readUInt32LE(0) !== MACH_O_64) return undefined;
  const commands = module.readUInt32LE(16);
  let at = 32;
  for (let n = 0; n < commands && at + 16 <= module.length; n += 1) {
    if (module.readUInt32LE(at) === LC_CODE_SIGNATURE) {
      const offset = module.readUInt32LE(at + 8);
      return module.subarray(offset, offset + module.readUInt32LE(at + 12));
    }
    at += Math.max(module.readUInt32LE(at + 4), 8);
  }
  return undefined;
}

/** The certificates and the timestamp; empty when the module is signed without an identity. */
function signedMessageOf(signature: Buffer): Buffer {
  const none = Buffer.alloc(0);
  if (signature.length < 12 || signature.readUInt32BE(0) !== EMBEDDED_SIGNATURE)
    return none;
  const count = signature.readUInt32BE(8);
  for (let n = 0; n < count && 20 + n * 8 <= signature.length; n += 1) {
    const at = signature.readUInt32BE(16 + n * 8);
    if (at + 8 > signature.length) continue;
    if (signature.readUInt32BE(at) === SIGNED_MESSAGE)
      return signature.subarray(at, at + signature.readUInt32BE(at + 4));
  }
  return none;
}

/** What is missing, in words; empty: nothing. */
export function missingInDarwinSignature(bytes: Uint8Array): string[] {
  const signature = signatureOf(Buffer.from(bytes));
  if (signature === undefined) return ['a signature'];
  const message = signedMessageOf(signature);
  return [
    ...(message.includes('Developer ID Application: ')
      ? []
      : ['the certificate of a Developer ID Application']),
    ...(message.includes(TIMESTAMP) ? [] : ['a secure timestamp']),
  ];
}
