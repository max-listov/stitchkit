/**
 * `.DS_Store`: what Finder keeps about the look of a folder.
 *
 * Apple does not document the format. This writes the smallest file of it, one page of records in
 * a fixed place, as the open `ds_store` package for Python describes it; the tests read the bytes
 * back by the same description.
 */

/** One fact about the folder (`.`) or about a file in it. */
export interface FinderRecord {
  readonly file: string;
  /** Four letters that name the fact. */
  readonly code: string;
  readonly value:
    | { readonly blob: Uint8Array }
    | { readonly type: string }
    | { readonly long: number };
}

const PAGE = 4096;

function u32(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => {
    bytes.writeUInt32BE(value, index * 4);
  });
  return bytes;
}

const utf16 = (text: string) => Buffer.from(text, 'utf16le').swap16();

function bytesOf({ file, code, value }: FinderRecord): Buffer {
  const head = [u32(file.length), utf16(file), Buffer.from(code, 'latin1')];
  if ('blob' in value)
    return Buffer.concat([
      ...head,
      Buffer.from('blob', 'latin1'),
      u32(value.blob.length),
      value.blob,
    ]);
  if ('type' in value)
    return Buffer.concat([...head, Buffer.from(`type${value.type}`, 'latin1')]);
  return Buffer.concat([...head, Buffer.from('long', 'latin1'), u32(value.long)]);
}

/** The order in which Finder looks a record up. */
function byName(one: FinderRecord, other: FinderRecord): number {
  const [a, b] = [one.file.toLowerCase(), other.file.toLowerCase()];
  if (a !== b) return a < b ? -1 : 1;
  return one.code < other.code ? -1 : 1;
}

/** Block addresses: the offset, with the power of two of the size in the low five bits. */
const ROOT = { offset: 2048, width: 11 };
const TREE = { offset: 32, width: 5 };
const RECORDS = { offset: PAGE, width: 12 };
const BLOCKS = [ROOT, TREE, RECORDS];

/** The list of blocks, the name of the tree, and what is free in a space of two gigabytes. */
function rootBlock(): Buffer {
  const addresses = u32(...BLOCKS.map(({ offset, width }) => offset | width));
  const free = Array.from({ length: 32 }, (_, width) => {
    const taken = BLOCKS.some((block) => block.width === width);
    return width < 5 || width === 31 || taken ? u32(0) : u32(1, 2 ** width);
  });
  return Buffer.concat([
    u32(BLOCKS.length, 0),
    addresses,
    Buffer.alloc(256 * 4 - addresses.length),
    u32(1),
    Buffer.from('\x04DSDB', 'latin1'),
    u32(BLOCKS.indexOf(TREE)),
    ...free,
  ]);
}

/** The file with these records, or `undefined` when they do not fit in its one page. */
export function dsStore(records: readonly FinderRecord[]): Buffer | undefined {
  const page = Buffer.concat([
    u32(0, records.length),
    ...records.toSorted(byName).map(bytesOf),
  ]);
  if (page.length > PAGE) return undefined;
  const space = Buffer.alloc(PAGE * 2);
  const rootSize = 2 ** ROOT.width;
  Buffer.concat([
    Buffer.from('Bud1', 'latin1'),
    u32(ROOT.offset, rootSize, ROOT.offset),
    // Nobody knows what these say; every file has them.
    u32(0x100c, 0x87, 0x200b, 0),
  ]).copy(space, 0);
  u32(BLOCKS.indexOf(RECORDS), 0, records.length, 1, PAGE).copy(space, TREE.offset);
  rootBlock().copy(space, ROOT.offset);
  page.copy(space, RECORDS.offset);
  // Every offset counts from here: four bytes stand before the space.
  return Buffer.concat([u32(1), space]);
}
