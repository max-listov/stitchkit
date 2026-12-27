/** A property list in the binary form, for the values that Finder keeps about a window. */

export type PlistValue =
  | boolean
  | number
  | string
  | Uint8Array
  | { readonly [key: string]: PlistValue };

/** A number that Finder reads as a real one, also when it is whole. */
function realOf(value: number): Buffer {
  const bytes = Buffer.alloc(9);
  bytes[0] = 0x23;
  bytes.writeDoubleBE(value, 1);
  return bytes;
}

/** The kind of an object and how much of it follows; from 15 on the length is a number of its own. */
function marker(kind: number, length: number): Buffer {
  if (length < 15) return Buffer.from([kind | length]);
  const bytes = Buffer.from([kind | 15, 0x11, 0, 0]);
  bytes.writeUInt16BE(length, 2);
  return bytes;
}

function textOf(value: string): Buffer {
  const isAscii = [...value].every((letter) => letter.charCodeAt(0) < 128);
  return isAscii
    ? Buffer.concat([marker(0x50, value.length), Buffer.from(value, 'latin1')])
    : Buffer.concat([marker(0x60, value.length), Buffer.from(value, 'utf16le').swap16()]);
}

/** One dictionary, with dictionaries inside it, as `bplist00`. */
export function binaryPlist(root: { readonly [key: string]: PlistValue }): Buffer {
  const objects: Buffer[] = [];

  function add(value: PlistValue): number {
    const index = objects.length;
    objects.push(Buffer.alloc(0));
    if (typeof value === 'boolean') objects[index] = Buffer.from([value ? 0x09 : 0x08]);
    else if (typeof value === 'number') objects[index] = realOf(value);
    else if (typeof value === 'string') objects[index] = textOf(value);
    else if (value instanceof Uint8Array)
      objects[index] = Buffer.concat([marker(0x40, value.length), value]);
    else {
      const entries = Object.entries(value);
      const references = [
        ...entries.map(([key]) => add(key)),
        ...entries.map(([, entry]) => add(entry)),
      ];
      const bytes = Buffer.alloc(references.length * 2);
      references.forEach((reference, at) => {
        bytes.writeUInt16BE(reference, at * 2);
      });
      objects[index] = Buffer.concat([marker(0xd0, entries.length), bytes]);
    }
    return index;
  }
  add(root);

  const header = Buffer.from('bplist00', 'latin1');
  const offsets = Buffer.alloc(objects.length * 4);
  let offset = header.length;
  objects.forEach((bytes, index) => {
    offsets.writeUInt32BE(offset, index * 4);
    offset += bytes.length;
  });
  const trailer = Buffer.alloc(32);
  trailer[6] = 4; // the bytes of an offset
  trailer[7] = 2; // the bytes of a reference
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(BigInt(offset), 24);
  return Buffer.concat([header, ...objects, offsets, trailer]);
}
